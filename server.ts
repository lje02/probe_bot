import crypto from "node:crypto";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import * as config from "./config.ts";

// ---------------------------------------------------------------------------
// In-memory state stores
// ---------------------------------------------------------------------------
interface NodeRecord {
  name: string;
  cpu: number;
  cpu_per_core: number[];
  mem: number;
  disk: number;
  net_up: number;
  net_down: number;
  net_sent_total: number;
  net_recv_total: number;
  uptime: number;
  load1: number;
  load5: number;
  load15: number;
  last_seen: number;
}

interface AlertState {
  offline: boolean;
  high_load: boolean;
}

interface InlineButton {
  text: string;
  callback_data: string;
}

interface InlineKeyboardMarkup {
  inline_keyboard: InlineButton[][];
}

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    chat: { id: number | string };
    text?: string;
  };
  callback_query?: {
    id: string;
    data?: string;
    message?: {
      message_id: number;
      chat: { id: number | string };
    };
  };
}

const NODES = new Map<string, NodeRecord>();
const ALERT_STATE = new Map<string, AlertState>();
const PENDING_REFRESH = new Set<string>();

const NODE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_NODES = 1000;
const MAX_CPU_CORES = 512;

function nowSec(): number {
  return Date.now() / 1000;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");
}

function redactSecret(text: string): string {
  if (!config.BOT_TOKEN) return text;
  return text.replaceAll(config.BOT_TOKEN, "[REDACTED]");
}

function requestRefresh(nodeId: string): void {
  PENDING_REFRESH.add(nodeId);
}

function fmtBytesPerSec(v: number): string {
  if (v > 1024 * 1024) {
    return `${(v / 1024 / 1024).toFixed(1)}MB/s`;
  }
  if (v > 1024) {
    return `${(v / 1024).toFixed(1)}KB/s`;
  }
  return `${v.toFixed(0)}B/s`;
}

function sortedNodeIds(): string[] {
  return Array.from(NODES.keys()).sort((a, b) => {
    const nameA = NODES.get(a)?.name ?? a;
    const nameB = NODES.get(b)?.name ?? b;
    return nameA.localeCompare(nameB);
  });
}

function nodeLine(nodeId: string): string {
  const n = NODES.get(nodeId)!;
  const name = escapeHtml(n.name);
  const elapsed = nowSec() - n.last_seen;
  const online = elapsed < config.OFFLINE_THRESHOLD_SEC;
  const icon = online ? "🟢" : "🔴";
  if (!online) {
    return `${icon} ${name}  (失联 ${Math.floor(elapsed)}s)`;
  }
  return (
    `${icon} ${name}  CPU ${n.cpu.toFixed(0)}%  MEM ${n.mem.toFixed(0)}%  ` +
    `DISK ${n.disk.toFixed(0)}%  ⬆${fmtBytesPerSec(n.net_up)} ` +
    `⬇${fmtBytesPerSec(n.net_down)}`
  );
}

// ---------------------------------------------------------------------------
// Message builders
// ---------------------------------------------------------------------------
function buildStatusText(): string {
  if (NODES.size === 0) {
    return "暂无节点上报数据。";
  }
  const now = nowSec();
  let onlineCnt = 0;
  for (const n of NODES.values()) {
    if (now - n.last_seen < config.OFFLINE_THRESHOLD_SEC) {
      onlineCnt++;
    }
  }
  const lines = [`<b>📊 节点状态</b>  (${onlineCnt}/${NODES.size} 在线)\n`];
  for (const nodeId of sortedNodeIds()) {
    lines.push(nodeLine(nodeId));
  }
  return lines.join("\n");
}

function buildTrafficText(): string {
  if (NODES.size === 0) {
    return "暂无数据。";
  }
  const lines = ["<b>📈 流量统计</b>  <i>(累计, 自 Agent 启动)</i>\n"];
  for (const nodeId of sortedNodeIds()) {
    const n = NODES.get(nodeId)!;
    lines.push(
      `• ${escapeHtml(n.name)}：⬆ ${(n.net_sent_total / 1024 ** 3).toFixed(2)}GB` +
        `　⬇ ${(n.net_recv_total / 1024 ** 3).toFixed(2)}GB`
    );
  }
  return lines.join("\n");
}

function buildNodeText(nodeId: string): string {
  const n = NODES.get(nodeId)!;
  const elapsed = nowSec() - n.last_seen;
  const online = elapsed < config.OFFLINE_THRESHOLD_SEC;

  const perCore = n.cpu_per_core ?? [];
  let coreBlock = "";
  if (perCore.length > 0) {
    const coreStrs = perCore.map((v, i) => `核${i + 1} ${v.toFixed(0)}%`);
    const rows: string[] = [];
    for (let i = 0; i < coreStrs.length; i += 4) {
      rows.push(coreStrs.slice(i, i + 4).join("　"));
    }
    coreBlock = "\n" + rows.join("\n");
  }

  const loadLine =
    perCore.length > 0
      ? `负载　　${n.load1.toFixed(2)} / ${n.load5.toFixed(2)} / ${n.load15.toFixed(2)}　(1/5/15分钟)\n`
      : "";

  return (
    `<b>🖥 ${escapeHtml(n.name)}</b>\n\n` +
    `状态　　${online ? "🟢 在线" : "🔴 离线"}\n` +
    `CPU　　 ${n.cpu.toFixed(1)}%${coreBlock}\n` +
    `${loadLine}` +
    `内存　　${n.mem.toFixed(1)}%\n` +
    `磁盘　　${n.disk.toFixed(1)}%\n` +
    `上行　　${fmtBytesPerSec(n.net_up)}\n` +
    `下行　　${fmtBytesPerSec(n.net_down)}\n` +
    `运行时长 ${(n.uptime / 3600).toFixed(1)} 小时\n` +
    `最后上报 ${Math.floor(elapsed)} 秒前`
  );
}

function buildHelpText(): string {
  return (
    "<b>ℹ️ 使用说明</b>\n\n" +
    "点击下方按钮查看节点状态、流量统计，或用命令：\n" +
    "/status — 所有节点一览\n" +
    "/traffic — 累计流量\n" +
    "/node &lt;节点名或节点ID&gt; — 单节点详情\n" +
    "/remove &lt;节点名或节点ID&gt; — 摘除节点\n\n" +
    "节点名如果重复，请改用节点 ID（唯一）精确指定。\n" +
    "节点详情页有「🗑 摘除节点」按钮，需二次确认才会真正删除。\n" +
    "长期离线（默认 7 天）的节点会自动清理，无需手动处理。\n" +
    "摘除/清理后如果该节点重新上报，会自动再次出现在列表里。\n\n" +
    "节点异常（离线 / 资源占用过高）时会自动推送提醒，无需手动查询。"
  );
}

// ---------------------------------------------------------------------------
// Inline keyboards
// ---------------------------------------------------------------------------
function mainMenuKb(): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "📊 节点状态", callback_data: "menu:status" },
        { text: "📈 流量统计", callback_data: "menu:traffic" },
      ],
      [
        { text: "🗂 节点列表", callback_data: "menu:nodes" },
        { text: "ℹ️ 帮助", callback_data: "menu:help" },
      ],
    ],
  };
}

function statusViewKb(): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "🔄 刷新", callback_data: "force:status" },
        { text: "⬅️ 返回", callback_data: "menu:main" },
      ],
    ],
  };
}

function trafficViewKb(): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "🔄 刷新", callback_data: "force:traffic" },
        { text: "⬅️ 返回", callback_data: "menu:main" },
      ],
    ],
  };
}

function nodesListKb(): InlineKeyboardMarkup {
  const rows: InlineButton[][] = [];
  const sortedIds = sortedNodeIds();
  const now = nowSec();
  for (let i = 0; i < sortedIds.length; i += 2) {
    const row: InlineButton[] = [];
    for (const nid of sortedIds.slice(i, i + 2)) {
      const n = NODES.get(nid)!;
      const online = now - n.last_seen < config.OFFLINE_THRESHOLD_SEC;
      const icon = online ? "🟢" : "🔴";
      row.push({ text: `${icon} ${n.name}`, callback_data: `node:${nid}` });
    }
    rows.push(row);
  }
  rows.push([{ text: "⬅️ 返回", callback_data: "menu:main" }]);
  return { inline_keyboard: rows };
}

function nodeDetailKb(nodeId: string): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "🔄 刷新", callback_data: `force:node:${nodeId}` },
        { text: "⬅️ 返回列表", callback_data: "menu:nodes" },
      ],
      [{ text: "🗑 摘除节点", callback_data: `remove_ask:${nodeId}` }],
    ],
  };
}

function removeConfirmKb(nodeId: string): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "✅ 确认摘除", callback_data: `remove_do:${nodeId}` },
        { text: "❌ 取消", callback_data: `node:${nodeId}` },
      ],
    ],
  };
}

function removeNode(nodeId: string): void {
  NODES.delete(nodeId);
  ALERT_STATE.delete(nodeId);
  PENDING_REFRESH.delete(nodeId);
}

function resolveNode(identifier: string): [string | null, string | null] {
  if (NODES.has(identifier)) {
    return [identifier, null];
  }
  const matched: string[] = [];
  for (const [nid, n] of NODES.entries()) {
    if (n.name === identifier) {
      matched.push(nid);
    }
  }
  if (matched.length === 0) {
    return [null, `未找到节点: ${escapeHtml(identifier)}`];
  }
  if (matched.length > 1) {
    const ids = matched.map((nid) => escapeHtml(nid)).join("、");
    return [
      null,
      `节点名 <b>${escapeHtml(identifier)}</b> 对应多个节点，请改用节点 ID 精确指定，例如: ${ids}`,
    ];
  }
  return [matched[0], null];
}

function isAuthorizedChat(chatId: number | string): boolean {
  if (!config.CHAT_ID) return false;
  return String(chatId) === config.CHAT_ID;
}

// ---------------------------------------------------------------------------
// Telegram Bot HTTP API client (active when PROBE_BOT_TOKEN is configured)
// ---------------------------------------------------------------------------
async function tgCall(
  method: string,
  payload: Record<string, unknown>
): Promise<unknown> {
  if (!config.BOT_TOKEN) return null;
  const url = `https://api.telegram.org/bot${config.BOT_TOKEN}/${method}`;
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(35_000),
  });
  const data = (await resp.json()) as {
    ok: boolean;
    result?: unknown;
    description?: string;
  };
  if (!data.ok) {
    throw new Error(
      `Telegram API ${method} failed: ${data.description ?? resp.status}`
    );
  }
  return data.result;
}

async function replyMessage(
  chatId: number | string,
  text: string,
  options?: { parseMode?: "HTML"; replyMarkup?: InlineKeyboardMarkup }
): Promise<void> {
  await tgCall("sendMessage", {
    chat_id: chatId,
    text,
    ...(options?.parseMode ? { parse_mode: options.parseMode } : {}),
    ...(options?.replyMarkup ? { reply_markup: options.replyMarkup } : {}),
  });
}

async function editMessage(
  chatId: number | string,
  messageId: number,
  text: string,
  options?: { parseMode?: "HTML"; replyMarkup?: InlineKeyboardMarkup }
): Promise<void> {
  await tgCall("editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text,
    ...(options?.parseMode ? { parse_mode: options.parseMode } : {}),
    ...(options?.replyMarkup ? { reply_markup: options.replyMarkup } : {}),
  });
}

async function sendAlert(text: string): Promise<void> {
  console.log(`[alert] ${text.replace(/<[^>]+>/g, "")}`);
  if (!config.BOT_TOKEN || !config.CHAT_ID) return;
  try {
    await replyMessage(config.CHAT_ID, text, {
      parseMode: "HTML",
      replyMarkup: {
        inline_keyboard: [[{ text: "📊 查看状态", callback_data: "menu:status" }]],
      },
    });
  } catch (err) {
    console.error(
      "[probe_server] Failed to send Telegram alert:",
      redactSecret(String(err))
    );
  }
}

async function handleTelegramUpdate(update: TelegramUpdate): Promise<void> {
  if (update.message?.text) {
    const chatId = update.message.chat.id;
    if (!isAuthorizedChat(chatId)) {
      return;
    }

    const raw = update.message.text.trim();
    const parts = raw.split(/\s+/);
    const cmd = parts[0].split("@")[0].toLowerCase();
    const args = parts.slice(1);

    try {
      if (cmd === "/start" || cmd === "/menu") {
        await replyMessage(chatId, "<b>🛰 探针机器人控制台</b>\n请选择要查看的内容：", {
          parseMode: "HTML",
          replyMarkup: mainMenuKb(),
        });
      } else if (cmd === "/status") {
        await replyMessage(chatId, buildStatusText(), {
          parseMode: "HTML",
          replyMarkup: statusViewKb(),
        });
      } else if (cmd === "/traffic") {
        await replyMessage(chatId, buildTrafficText(), {
          parseMode: "HTML",
          replyMarkup: trafficViewKb(),
        });
      } else if (cmd === "/help") {
        await replyMessage(chatId, buildHelpText(), {
          parseMode: "HTML",
          replyMarkup: mainMenuKb(),
        });
      } else if (cmd === "/node") {
        if (args.length === 0) {
          await replyMessage(chatId, "请选择要查看的节点：", {
            replyMarkup: nodesListKb(),
          });
          return;
        }
        const [nid, err] = resolveNode(args.join(" "));
        if (err || !nid) {
          await replyMessage(chatId, err ?? "未找到节点", { parseMode: "HTML" });
          return;
        }
        await replyMessage(chatId, buildNodeText(nid), {
          parseMode: "HTML",
          replyMarkup: nodeDetailKb(nid),
        });
      } else if (cmd === "/remove") {
        if (args.length === 0) {
          await replyMessage(chatId, "用法: /remove <节点名称>");
          return;
        }
        const [nid, err] = resolveNode(args.join(" "));
        if (err || !nid) {
          await replyMessage(chatId, err ?? "未找到节点", { parseMode: "HTML" });
          return;
        }
        const name = NODES.get(nid)!.name;
        await replyMessage(
          chatId,
          `确定要摘除节点 <b>${escapeHtml(name)}</b> 吗？\n（摘除后如果该节点重新上报会自动再次出现）`,
          {
            parseMode: "HTML",
            replyMarkup: removeConfirmKb(nid),
          }
        );
      }
    } catch (err) {
      console.error(
        "[probe_server] Error handling command:",
        redactSecret(String(err))
      );
      await replyMessage(chatId, "⚠️ 处理请求时出错，请稍后再试。").catch(
        () => {}
      );
    }
    return;
  }

  if (update.callback_query) {
    const query = update.callback_query;
    const msg = query.message;
    await tgCall("answerCallbackQuery", { callback_query_id: query.id }).catch(
      () => {}
    );
    if (!msg || !isAuthorizedChat(msg.chat.id)) {
      return;
    }

    const data = query.data ?? "";
    const chatId = msg.chat.id;
    const msgId = msg.message_id;

    try {
      if (data === "menu:main") {
        await editMessage(
          chatId,
          msgId,
          "<b>🛰 探针机器人控制台</b>\n请选择要查看的内容：",
          { parseMode: "HTML", replyMarkup: mainMenuKb() }
        );
      } else if (data === "menu:status") {
        await editMessage(chatId, msgId, buildStatusText(), {
          parseMode: "HTML",
          replyMarkup: statusViewKb(),
        });
      } else if (data === "menu:traffic") {
        await editMessage(chatId, msgId, buildTrafficText(), {
          parseMode: "HTML",
          replyMarkup: trafficViewKb(),
        });
      } else if (data === "menu:nodes") {
        if (NODES.size === 0) {
          await editMessage(chatId, msgId, "暂无节点上报数据。", {
            replyMarkup: mainMenuKb(),
          });
        } else {
          await editMessage(chatId, msgId, "<b>🗂 节点列表</b>\n点击查看详情：", {
            parseMode: "HTML",
            replyMarkup: nodesListKb(),
          });
        }
      } else if (data === "menu:help") {
        await editMessage(chatId, msgId, buildHelpText(), {
          parseMode: "HTML",
          replyMarkup: statusViewKb(),
        });
      } else if (data.startsWith("node:")) {
        const nid = data.slice("node:".length);
        if (!NODES.has(nid)) {
          await editMessage(chatId, msgId, "该节点数据已不存在。", {
            replyMarkup: nodesListKb(),
          });
        } else {
          await editMessage(chatId, msgId, buildNodeText(nid), {
            parseMode: "HTML",
            replyMarkup: nodeDetailKb(nid),
          });
        }
      } else if (data.startsWith("remove_ask:")) {
        const nid = data.slice("remove_ask:".length);
        if (!NODES.has(nid)) {
          await editMessage(chatId, msgId, "该节点数据已不存在。", {
            replyMarkup: nodesListKb(),
          });
        } else {
          const name = escapeHtml(NODES.get(nid)!.name);
          await editMessage(
            chatId,
            msgId,
            `确定要摘除节点 <b>${name}</b> 吗？\n（摘除后如果该节点重新上报会自动再次出现）`,
            { parseMode: "HTML", replyMarkup: removeConfirmKb(nid) }
          );
        }
      } else if (data.startsWith("remove_do:")) {
        const nid = data.slice("remove_do:".length);
        const name = NODES.has(nid) ? escapeHtml(NODES.get(nid)!.name) : nid;
        removeNode(nid);
        await editMessage(chatId, msgId, `🗑 已摘除节点 <b>${name}</b>`, {
          parseMode: "HTML",
          replyMarkup: nodesListKb(),
        });
      } else if (data === "force:status") {
        if (NODES.size > 0) {
          await editMessage(chatId, msgId, "⏳ 正在请求节点立即上报，请稍候…");
          for (const nid of NODES.keys()) {
            requestRefresh(nid);
          }
          await sleep(config.FORCE_REFRESH_WAIT_SEC * 1000);
        }
        await editMessage(chatId, msgId, buildStatusText(), {
          parseMode: "HTML",
          replyMarkup: statusViewKb(),
        });
      } else if (data === "force:traffic") {
        if (NODES.size > 0) {
          await editMessage(chatId, msgId, "⏳ 正在请求节点立即上报，请稍候…");
          for (const nid of NODES.keys()) {
            requestRefresh(nid);
          }
          await sleep(config.FORCE_REFRESH_WAIT_SEC * 1000);
        }
        await editMessage(chatId, msgId, buildTrafficText(), {
          parseMode: "HTML",
          replyMarkup: trafficViewKb(),
        });
      } else if (data.startsWith("force:node:")) {
        const nid = data.slice("force:node:".length);
        if (!NODES.has(nid)) {
          await editMessage(chatId, msgId, "该节点数据已不存在。", {
            replyMarkup: nodesListKb(),
          });
        } else {
          const name = escapeHtml(NODES.get(nid)!.name);
          await editMessage(chatId, msgId, `⏳ 正在请求 ${name} 立即上报，请稍候…`);
          requestRefresh(nid);
          await sleep(config.FORCE_REFRESH_WAIT_SEC * 1000);
          if (NODES.has(nid)) {
            await editMessage(chatId, msgId, buildNodeText(nid), {
              parseMode: "HTML",
              replyMarkup: nodeDetailKb(nid),
            });
          } else {
            await editMessage(chatId, msgId, "节点已不存在或已被摘除。", {
              replyMarkup: nodesListKb(),
            });
          }
        }
      }
    } catch (err) {
      console.error(
        "[probe_server] Error handling callback query:",
        redactSecret(String(err))
      );
    }
  }
}

let pollingActive = false;

async function startTelegramPolling(): Promise<void> {
  if (!config.BOT_TOKEN) {
    console.log(
      "[probe_server] PROBE_BOT_TOKEN not configured — Telegram bot polling disabled; HTTP probe endpoints active."
    );
    return;
  }
  if (!config.CHAT_ID) {
    console.warn(
      "[probe_server] PROBE_CHAT_ID is empty — Telegram bot commands and alerts are disabled until PROBE_CHAT_ID is configured."
    );
    return;
  }

  try {
    await tgCall("setMyCommands", {
      commands: [
        { command: "start", description: "打开控制台菜单" },
        { command: "status", description: "查看所有节点状态" },
        { command: "node", description: "查看单个节点详情" },
        { command: "traffic", description: "查看流量统计" },
        { command: "remove", description: "摘除指定节点" },
        { command: "help", description: "查看使用说明" },
      ],
    });
    console.log(
      "[probe_server] Telegram bot commands registered; starting polling."
    );
  } catch (err) {
    console.error(
      "[probe_server] Failed to initialize Telegram bot:",
      redactSecret(String(err))
    );
    return;
  }

  pollingActive = true;
  let offset = 0;

  while (pollingActive) {
    try {
      const updates = (await tgCall("getUpdates", {
        offset,
        timeout: 25,
      })) as TelegramUpdate[] | null;

      if (Array.isArray(updates)) {
        for (const u of updates) {
          offset = Math.max(offset, u.update_id + 1);
          void handleTelegramUpdate(u);
        }
      }
    } catch (err) {
      console.error(
        "[probe_server] Telegram polling error:",
        redactSecret(String(err))
      );
      await sleep(3000);
    }
  }
}

// ---------------------------------------------------------------------------
// Background monitor loop
// ---------------------------------------------------------------------------
async function runMonitorCheck(): Promise<void> {
  const now = nowSec();
  for (const [nid, n] of Array.from(NODES.entries())) {
    const name = escapeHtml(n.name);

    if (now - n.last_seen > config.STALE_REMOVE_SEC) {
      removeNode(nid);
      await sendAlert(
        `🗑 <b>[自动清理]</b> ${name} 已离线超过 ${Math.floor(config.STALE_REMOVE_SEC / 86400)} 天，已自动从列表移除`
      );
      continue;
    }

    let state = ALERT_STATE.get(nid);
    if (!state) {
      state = { offline: false, high_load: false };
      ALERT_STATE.set(nid, state);
    }

    const isOffline = now - n.last_seen > config.OFFLINE_THRESHOLD_SEC;

    if (isOffline && !state.offline) {
      state.offline = true;
      await sendAlert(
        `🔴 <b>[宕机报警]</b> ${name} 已 ${config.OFFLINE_THRESHOLD_SEC}s 无上报，疑似离线`
      );
    } else if (!isOffline && state.offline) {
      state.offline = false;
      await sendAlert(`🟢 <b>[恢复]</b> ${name} 已恢复上报`);
    }

    if (!isOffline) {
      if (state.high_load) {
        const recovered =
          n.cpu < config.CPU_RECOVER_THRESHOLD &&
          n.mem < config.MEM_RECOVER_THRESHOLD;
        if (recovered) {
          state.high_load = false;
          await sendAlert(`✅ <b>[恢复]</b> ${name} 资源占用已恢复正常`);
        }
      } else {
        const high =
          n.cpu > config.CPU_THRESHOLD || n.mem > config.MEM_THRESHOLD;
        if (high) {
          state.high_load = true;
          await sendAlert(
            `🔥 <b>[资源占用过高]</b> ${name} CPU ${n.cpu.toFixed(0)}% MEM ${n.mem.toFixed(0)}%`
          );
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Auth & validation helpers
// ---------------------------------------------------------------------------
function sha256(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

function isAuthorized(authHeader: string | undefined): boolean {
  if (!config.AUTH_TOKEN || !authHeader) {
    return false;
  }
  const expected = `Bearer ${config.AUTH_TOKEN}`;
  return crypto.timingSafeEqual(sha256(authHeader), sha256(expected));
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isNonNegativeNumber(v: unknown): v is number {
  return isFiniteNumber(v) && v >= 0;
}

function validateReportPayload(
  body: unknown
):
  | { ok: true; data: Omit<NodeRecord, "last_seen"> & { node_id: string } }
  | { ok: false; detail: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, detail: "Request body must be a JSON object" };
  }
  const obj = body as Record<string, unknown>;
  if (typeof obj.node_id !== "string" || !NODE_ID_RE.test(obj.node_id)) {
    return { ok: false, detail: "Invalid or missing node_id" };
  }
  const rawName = typeof obj.name === "string" ? obj.name : "";
  const name = rawName.replace(/[\r\n\t\x00-\x1f\x7f]/g, " ").trim();
  if (name.length > 64) {
    return { ok: false, detail: "name exceeds max length 64" };
  }

  const requiredNonNeg = [
    "cpu",
    "mem",
    "disk",
    "net_up",
    "net_down",
    "net_sent_total",
    "net_recv_total",
    "uptime",
  ] as const;

  for (const field of requiredNonNeg) {
    if (!isNonNegativeNumber(obj[field])) {
      return {
        ok: false,
        detail: `Invalid or missing non-negative numeric field: ${field}`,
      };
    }
  }

  const cpuPerCoreRaw = obj.cpu_per_core ?? [];
  if (
    !Array.isArray(cpuPerCoreRaw) ||
    cpuPerCoreRaw.length > MAX_CPU_CORES ||
    !cpuPerCoreRaw.every((x) => isNonNegativeNumber(x))
  ) {
    return {
      ok: false,
      detail: `cpu_per_core must be an array of up to ${MAX_CPU_CORES} non-negative numbers`,
    };
  }

  const load1 = obj.load1 === undefined ? 0 : obj.load1;
  const load5 = obj.load5 === undefined ? 0 : obj.load5;
  const load15 = obj.load15 === undefined ? 0 : obj.load15;
  if (
    !isNonNegativeNumber(load1) ||
    !isNonNegativeNumber(load5) ||
    !isNonNegativeNumber(load15)
  ) {
    return {
      ok: false,
      detail: "load1, load5, load15 must be non-negative numbers",
    };
  }

  return {
    ok: true,
    data: {
      node_id: obj.node_id,
      name: name || obj.node_id,
      cpu: obj.cpu as number,
      cpu_per_core: cpuPerCoreRaw as number[],
      mem: obj.mem as number,
      disk: obj.disk as number,
      net_up: obj.net_up as number,
      net_down: obj.net_down as number,
      net_sent_total: obj.net_sent_total as number,
      net_recv_total: obj.net_recv_total as number,
      uptime: obj.uptime as number,
      load1,
      load5,
      load15,
    },
  };
}

// ---------------------------------------------------------------------------
// Express app
// ---------------------------------------------------------------------------
const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "64kb" }));

app.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
  next();
});

app.get("/health", (_req: Request, res: Response) => {
  res.json({ ok: true });
});

app.get("/", (req: Request, res: Response) => {
  const authorized = isAuthorized(req.header("authorization"));
  const wantsJson = req.accepts(["html", "json"]) === "json";

  if (wantsJson) {
    if (!authorized) {
      res.status(401).json({ detail: "invalid or unconfigured token" });
      return;
    }
    const now = nowSec();
    const nodesSummary = sortedNodeIds().map((id) => {
      const n = NODES.get(id)!;
      const online = now - n.last_seen < config.OFFLINE_THRESHOLD_SEC;
      return {
        node_id: id,
        ...n,
        online,
        last_seen_ago_sec: Math.floor(now - n.last_seen),
      };
    });
    res.json({
      service: "probe-bot",
      nodes_count: NODES.size,
      online_count: nodesSummary.filter((n) => n.online).length,
      nodes: nodesSummary,
    });
    return;
  }

  if (!config.AUTH_TOKEN) {
    res.type("html").send(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Probe Bot Server</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 720px; margin: 2rem auto; padding: 0 1rem; color: #1f2937; }
    code { background: #f3f4f6; padding: 0.15rem 0.35rem; border-radius: 4px; }
  </style>
</head>
<body>
  <h1>🛰 探针机器人服务端 (Probe Bot)</h1>
  <p>服务已启动，当前未配置 <code>PROBE_AUTH_TOKEN</code>。请在环境变量或 <code>.env</code> 中设置 <code>PROBE_AUTH_TOKEN</code> 后再接收 Agent 上报或查看节点数据。</p>
  <p>API 端点: <code>POST /report</code> · <code>GET /refresh_check/:node_id</code> · <code>GET /health</code></p>
</body>
</html>`);
    return;
  }

  // When PROBE_AUTH_TOKEN is configured, never expose node data without token verification.
  res.type("html").send(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Probe Bot Server</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 900px; margin: 2rem auto; padding: 0 1rem; color: #1f2937; }
    form { display: flex; gap: 0.5rem; margin: 1rem 0; flex-wrap: wrap; }
    input { padding: 0.45rem 0.65rem; border: 1px solid #d1d5db; border-radius: 4px; min-width: 240px; }
    button { padding: 0.45rem 0.9rem; border: 1px solid #1f2937; background: #1f2937; color: #fff; border-radius: 4px; cursor: pointer; }
    table { width: 100%; border-collapse: collapse; margin-top: 1rem; }
    th, td { border: 1px solid #d1d5db; padding: 0.5rem 0.75rem; text-align: left; font-size: 0.9rem; }
    th { background: #f3f4f6; }
    code { background: #f3f4f6; padding: 0.15rem 0.35rem; border-radius: 4px; }
    .hidden { display: none; }
    .err { color: #b91c1c; }
  </style>
</head>
<body>
  <h1>🛰 探针机器人服务端 (Probe Bot)</h1>
  <p>API 端点: <code>POST /report</code> · <code>GET /refresh_check/:node_id</code> · <code>GET /health</code></p>
  <form id="authForm">
    <input id="tokenInput" type="password" placeholder="输入 PROBE_AUTH_TOKEN 查看实时节点" required />
    <button type="submit">验证并查看</button>
  </form>
  <p id="statusMsg"></p>
  <table id="nodesTable" class="hidden">
    <thead>
      <tr><th>状态</th><th>节点</th><th>CPU</th><th>内存</th><th>磁盘</th><th>网络速率</th><th>最后上报</th></tr>
    </thead>
    <tbody id="nodesBody"></tbody>
  </table>
  <script>
    const form = document.getElementById("authForm");
    const tokenInput = document.getElementById("tokenInput");
    const statusMsg = document.getElementById("statusMsg");
    const table = document.getElementById("nodesTable");
    const tbody = document.getElementById("nodesBody");
    let memToken = "";

    function fmtRate(v) {
      if (v > 1048576) return (v / 1048576).toFixed(1) + "MB/s";
      if (v > 1024) return (v / 1024).toFixed(1) + "KB/s";
      return v.toFixed(0) + "B/s";
    }

    async function loadStatus() {
      const resp = await fetch("/", {
        headers: {
          "Accept": "application/json",
          "Authorization": "Bearer " + memToken
        }
      });
      if (!resp.ok) {
        statusMsg.className = "err";
        statusMsg.textContent = "鉴权失败 (HTTP " + resp.status + ")";
        table.classList.add("hidden");
        return;
      }
      const data = await resp.json();
      statusMsg.className = "";
      statusMsg.textContent = "在线节点: " + data.online_count + "/" + data.nodes_count;
      tbody.replaceChildren();
      if (!data.nodes || data.nodes.length === 0) {
        const tr = document.createElement("tr");
        const td = document.createElement("td");
        td.colSpan = 7;
        td.textContent = "暂无节点上报数据";
        tr.appendChild(td);
        tbody.appendChild(tr);
      } else {
        for (const n of data.nodes) {
          const tr = document.createElement("tr");
          const cells = [
            n.online ? "🟢 在线" : "🔴 离线",
            n.name + " (" + n.node_id + ")",
            n.cpu.toFixed(1) + "%",
            n.mem.toFixed(1) + "%",
            n.disk.toFixed(1) + "%",
            "⬆" + fmtRate(n.net_up) + " / ⬇" + fmtRate(n.net_down),
            n.last_seen_ago_sec + "s ago"
          ];
          for (const c of cells) {
            const td = document.createElement("td");
            td.textContent = c;
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
      }
      table.classList.remove("hidden");
    }

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      memToken = tokenInput.value;
      await loadStatus();
    });
  </script>
</body>
</html>`);
});

app.post("/report", (req: Request, res: Response) => {
  if (!isAuthorized(req.header("authorization"))) {
    res.status(401).json({ detail: "invalid token" });
    return;
  }

  const parsed = validateReportPayload(req.body);
  if (!parsed.ok) {
    res.status(422).json({ detail: parsed.detail });
    return;
  }

  const { node_id, ...rest } = parsed.data;
  if (!NODES.has(node_id) && NODES.size >= MAX_NODES) {
    res.status(507).json({ detail: "node limit reached" });
    return;
  }

  NODES.set(node_id, {
    ...rest,
    last_seen: nowSec(),
  });
  res.json({ ok: true });
});

app.get("/refresh_check/:node_id", (req: Request, res: Response) => {
  if (!isAuthorized(req.header("authorization"))) {
    res.status(401).json({ detail: "invalid token" });
    return;
  }
  const nodeId = String(req.params.node_id ?? "");
  if (!NODE_ID_RE.test(nodeId)) {
    res.status(400).json({ detail: "invalid node_id" });
    return;
  }
  if (PENDING_REFRESH.has(nodeId)) {
    PENDING_REFRESH.delete(nodeId);
    res.json({ refresh: true });
    return;
  }
  res.json({ refresh: false });
});

// ---------------------------------------------------------------------------
// Server startup & lifecycle
// ---------------------------------------------------------------------------
if (!config.AUTH_TOKEN) {
  console.warn(
    "[probe_server] WARNING: PROBE_AUTH_TOKEN is empty; /report and /refresh_check will reject all requests (401) until PROBE_AUTH_TOKEN is configured."
  );
}

const monitorTimer = setInterval(() => {
  void runMonitorCheck();
}, config.CHECK_INTERVAL_SEC * 1000);

const server = app.listen(config.SERVER_PORT, config.SERVER_HOST, () => {
  console.log(
    `[probe_server] Listening on http://${config.SERVER_HOST}:${config.SERVER_PORT}`
  );
  void startTelegramPolling();
});

function shutdown(): void {
  pollingActive = false;
  clearInterval(monitorTimer);
  server.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
