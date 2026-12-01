import "dotenv/config";
import fs from "node:fs";
import os from "node:os";

function requireEnv(name: string): string {
  const val = process.env[name]?.trim();
  if (!val) {
    console.error(`[配置错误] 缺少环境变量 ${name}，请检查 .env 文件`);
    process.exit(1);
  }
  return val;
}

const NODE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

const SERVER_URL = requireEnv("PROBE_SERVER_URL");
const AUTH_TOKEN = requireEnv("PROBE_AUTH_TOKEN");
const NODE_ID = requireEnv("PROBE_NODE_ID");

if (!NODE_ID_RE.test(NODE_ID)) {
  console.error(
    "[配置错误] PROBE_NODE_ID 仅允许 1~64 位字母、数字、点(.)、下划线(_)和连字符(-)"
  );
  process.exit(1);
}

const NODE_NAME = (process.env.PROBE_NODE_NAME ?? "").trim() || NODE_ID;
const REPORT_INTERVAL_SEC = Math.max(
  Number.parseInt(process.env.PROBE_REPORT_INTERVAL_SEC ?? "5", 10) || 5,
  1
);
const REFRESH_CHECK_INTERVAL_SEC = Math.max(
  Number.parseInt(process.env.PROBE_REFRESH_CHECK_INTERVAL_SEC ?? "3", 10) || 3,
  1
);

const ALLOW_HTTP = ["1", "true", "yes"].includes(
  (process.env.PROBE_ALLOW_HTTP ?? "").trim().toLowerCase()
);

let parsedServerUrl: URL;
try {
  parsedServerUrl = new URL(SERVER_URL);
} catch {
  console.error("[配置错误] PROBE_SERVER_URL 不是有效的 URL");
  process.exit(1);
}

if (parsedServerUrl.protocol !== "https:" && parsedServerUrl.protocol !== "http:") {
  console.error("[配置错误] PROBE_SERVER_URL 仅支持 https:// 或 http:// 协议");
  process.exit(1);
}

if (parsedServerUrl.protocol !== "https:" && !ALLOW_HTTP) {
  console.error(
    "[安全警告] SERVER_URL 不是 https:// 开头。\n" +
      "明文 HTTP 会导致 AUTH_TOKEN 和系统数据被中间人窃听/篡改。\n" +
      "请给服务端配置 Nginx+HTTPS，或改用 Tailscale/WireGuard 内网地址(见 README)。\n" +
      "如果你清楚风险、确实只在私有内网使用，可设置环境变量 PROBE_ALLOW_HTTP=1 跳过此检查。"
  );
  process.exit(1);
}

const refreshUrl = new URL(parsedServerUrl.toString());
refreshUrl.pathname =
  parsedServerUrl.pathname.replace(/\/[^/]*$/, "") +
  `/refresh_check/${encodeURIComponent(NODE_ID)}`;
refreshUrl.search = "";
refreshUrl.hash = "";
const REFRESH_CHECK_URL = refreshUrl.toString();

interface NetCounters {
  bytesSent: number;
  bytesRecv: number;
}

function readNetCounters(): NetCounters {
  try {
    const content = fs.readFileSync("/proc/net/dev", "utf8");
    const lines = content.split("\n").slice(2);
    let bytesRecv = 0;
    let bytesSent = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.includes(":")) continue;
      const [iface, rest] = trimmed.split(":", 2);
      if (iface.trim() === "lo") continue;
      const cols = rest.trim().split(/\s+/);
      if (cols.length >= 9) {
        bytesRecv += Number(cols[0]) || 0;
        bytesSent += Number(cols[8]) || 0;
      }
    }
    return { bytesSent, bytesRecv };
  } catch {
    return { bytesSent: 0, bytesRecv: 0 };
  }
}

function readDiskPercent(): number {
  try {
    const stats = fs.statfsSync("/");
    const total = stats.blocks * stats.bsize;
    const free = stats.bfree * stats.bsize;
    if (total <= 0) return 0;
    return ((total - free) / total) * 100;
  } catch {
    return 0;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sampleCpuPerCore(intervalMs = 1000): Promise<number[]> {
  const start = os.cpus();
  await sleep(intervalMs);
  const end = os.cpus();
  return end.map((cpu, idx) => {
    const prev = start[idx]?.times;
    const curr = cpu.times;
    if (!prev) return 0;
    const prevTotal =
      prev.user + prev.nice + prev.sys + prev.idle + prev.irq;
    const currTotal =
      curr.user + curr.nice + curr.sys + curr.idle + curr.irq;
    const totalDiff = currTotal - prevTotal;
    const idleDiff = curr.idle - prev.idle;
    if (totalDiff <= 0) return 0;
    return Math.max(0, Math.min(100, ((totalDiff - idleDiff) / totalDiff) * 100));
  });
}

async function collect() {
  const cpuPerCore = await sampleCpuPerCore(1000);
  const cpu =
    cpuPerCore.length > 0
      ? cpuPerCore.reduce((a, b) => a + b, 0) / cpuPerCore.length
      : 0;
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const mem = totalMem > 0 ? ((totalMem - freeMem) / totalMem) * 100 : 0;
  const disk = readDiskPercent();
  const uptime = os.uptime();
  const net = readNetCounters();
  const [load1, load5, load15] = os.loadavg();
  return {
    cpu,
    cpuPerCore,
    mem,
    disk,
    uptime,
    net,
    load1,
    load5,
    load15,
  };
}

async function checkForceRefresh(): Promise<boolean> {
  try {
    const resp = await fetch(REFRESH_CHECK_URL, {
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
      signal: AbortSignal.timeout(3000),
    });
    if (resp.status === 200) {
      const data = (await resp.json()) as { refresh?: boolean };
      return Boolean(data.refresh);
    }
  } catch {
    // Ignore transient network errors
  }
  return false;
}

async function reportOnce(
  prevNet: NetCounters,
  prevTime: number
): Promise<{ net: NetCounters; now: number }> {
  const metrics = await collect();
  const now = Date.now() / 1000;
  const elapsed = Math.max(now - prevTime, 1e-6);
  const netUp = (metrics.net.bytesSent - prevNet.bytesSent) / elapsed;
  const netDown = (metrics.net.bytesRecv - prevNet.bytesRecv) / elapsed;

  const payload = {
    node_id: NODE_ID,
    name: NODE_NAME,
    cpu: metrics.cpu,
    cpu_per_core: metrics.cpuPerCore,
    mem: metrics.mem,
    disk: metrics.disk,
    net_up: Math.max(netUp, 0),
    net_down: Math.max(netDown, 0),
    net_sent_total: metrics.net.bytesSent,
    net_recv_total: metrics.net.bytesRecv,
    uptime: metrics.uptime,
    load1: metrics.load1,
    load5: metrics.load5,
    load15: metrics.load15,
  };

  try {
    const resp = await fetch(parsedServerUrl.toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${AUTH_TOKEN}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    if (resp.status === 401) {
      console.error("[error] 上报被拒绝(401): AUTH_TOKEN 和服务端不一致，请检查 .env");
    } else if (resp.status >= 400) {
      const text = await resp.text();
      console.warn(
        `[warn] 服务端返回异常状态码 ${resp.status}: ${text.slice(0, 200)}`
      );
    }
  } catch (err) {
    console.warn(`[warn] 上报失败(网络/连接问题): ${String(err)}`);
  }

  return { net: metrics.net, now };
}

async function main(): Promise<void> {
  let prevNet = readNetCounters();
  let prevTime = Date.now() / 1000;
  let nextReportTime = prevTime;

  while (true) {
    const now = Date.now() / 1000;
    const dueScheduled = now >= nextReportTime;
    const dueForced = dueScheduled ? false : await checkForceRefresh();

    if (dueScheduled || dueForced) {
      const res = await reportOnce(prevNet, prevTime);
      prevNet = res.net;
      prevTime = res.now;
      nextReportTime = Date.now() / 1000 + REPORT_INTERVAL_SEC;
    }

    await sleep(REFRESH_CHECK_INTERVAL_SEC * 1000);
  }
}

void main();
