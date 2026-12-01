import "dotenv/config";

function parseNum(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseIntVal(
  value: string | undefined,
  fallback: number,
  min = 1
): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(parsed, min);
}

const IS_MANAGED_CLOUD = Boolean(
  process.env.K_SERVICE || process.env.APPLET_ID
);

// --- Telegram ---
export const BOT_TOKEN = (process.env.PROBE_BOT_TOKEN ?? "").trim();
export const CHAT_ID = (process.env.PROBE_CHAT_ID ?? "").trim();

// --- Agent report authentication ---
export const AUTH_TOKEN = (process.env.PROBE_AUTH_TOKEN ?? "").trim();

// --- Server bind host / port ---
// Managed Cloud Run / AI Studio requires 0.0.0.0:3000; self-hosted VPS defaults to loopback 127.0.0.1:3000
export const SERVER_HOST = IS_MANAGED_CLOUD
  ? "0.0.0.0"
  : (process.env.PROBE_SERVER_HOST ?? "").trim() || "127.0.0.1";
export const SERVER_PORT = IS_MANAGED_CLOUD
  ? 3000
  : parseIntVal(process.env.PROBE_SERVER_PORT, 3000, 1);

// --- Alert thresholds ---
export const CPU_THRESHOLD = parseNum(process.env.PROBE_CPU_THRESHOLD, 90);
export const MEM_THRESHOLD = parseNum(process.env.PROBE_MEM_THRESHOLD, 90);

// --- Alert hysteresis ---
export const ALERT_RECOVER_MARGIN = parseNum(
  process.env.PROBE_ALERT_RECOVER_MARGIN,
  10
);
export const CPU_RECOVER_THRESHOLD = Math.max(
  CPU_THRESHOLD - ALERT_RECOVER_MARGIN,
  0
);
export const MEM_RECOVER_THRESHOLD = Math.max(
  MEM_THRESHOLD - ALERT_RECOVER_MARGIN,
  0
);

// --- Offline detection ---
export const OFFLINE_THRESHOLD_SEC = parseIntVal(
  process.env.PROBE_OFFLINE_THRESHOLD_SEC,
  90,
  1
);

// --- Stale node auto-cleanup ---
export const STALE_REMOVE_SEC =
  parseIntVal(process.env.PROBE_STALE_REMOVE_DAYS, 7, 1) * 86400;

// --- Background check interval ---
export const CHECK_INTERVAL_SEC = parseIntVal(
  process.env.PROBE_CHECK_INTERVAL_SEC,
  15,
  1
);

// --- Force refresh wait time ---
export const FORCE_REFRESH_WAIT_SEC = parseIntVal(
  process.env.PROBE_FORCE_REFRESH_WAIT_SEC,
  6,
  1
);
