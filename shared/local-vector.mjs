// Client for the shared debounce-only local ONNX daemon (debouncer-small, 13MB).
// Serves /complete and /health over a data-dir-scoped Unix Domain Socket.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { botTempDir, dataDirPath } from "./config.mjs";

const DAEMON_SCRIPT_PATH = fileURLToPath(new URL("./ml-daemon.mjs", import.meta.url));
const USE_SHARED_DAEMON = process.env.HEPCAT_ML_DAEMON !== "0";

export function getDebounceSocketPath(dataDir = "") {
  const override = String(process.env.HEPCAT_ML_SOCK || "").trim();
  if (override) return override;
  const resolved = path.resolve(String(dataDir || "").trim() || dataDirPath());
  const hash = createHash("sha256").update(resolved).digest("hex").slice(0, 16);
  return path.join(botTempDir(), `hepcat-debounce-${hash}.sock`);
}

export const SHARED_ML_SOCK = getDebounceSocketPath();

const HEALTH_TTL_MS = 5000;
let cachedHealth = null;
let cachedHealthAt = 0;
let cachedHealthSock = "";
let checkingHealth = null;
let lastHealthError = "";
let lastDaemonAttemptAt = -Infinity;
let daemonSpawnPromise = null;

function freshHealth(sockPath) {
  const age = Date.now() - cachedHealthAt;
  return USE_SHARED_DAEMON && cachedHealthSock === sockPath && age >= 0 && age < HEALTH_TTL_MS
    ? cachedHealth
    : null;
}

function cacheDaemonHealth(sockPath, health, errorCode = "") {
  cachedHealth = health;
  cachedHealthAt = Date.now();
  cachedHealthSock = sockPath;
  lastHealthError = errorCode;
  return health;
}

export function requestSharedMlDaemon(urlPath, payload = null, timeoutMs = 4000) {
  const sockPath = getDebounceSocketPath();
  return new Promise((resolve, reject) => {
    const body = payload !== null ? JSON.stringify(payload) : null;
    if (body && Buffer.byteLength(body) > 256 * 1024) {
      reject(new Error("ML request too large"));
      return;
    }
    const headers = body ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {};
    let req, timer, done = false;
    function finish(err, data) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(data);
    }
    function stop(err) {
      if (done) return;
      finish(err);
      req?.destroy?.();
    }
    const timeout = () => stop(Object.assign(new Error("ML daemon timeout"), { code: "ETIMEDOUT" }));
    req = http.request({
      socketPath: sockPath, path: urlPath, method: body ? "POST" : "GET", headers, timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      let total = 0;
      res.on("error", stop);
      res.on("aborted", () => stop(new Error("ML response aborted")));
      res.on("close", () => {
        if (!done && !res.complete) stop(new Error("ML response closed early"));
      });
      res.on("data", (chunk) => {
        if (done) return;
        total += chunk.length;
        if (total > 2 * 1024 * 1024) return stop(new Error("ML response too large"));
        chunks.push(chunk);
      });
      res.on("end", () => {
        if (done) return;
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (res.statusCode < 200 || res.statusCode >= 300 || data?.ok !== true) {
            const httpErr = Object.assign(new Error(data?.error || `ML HTTP ${res.statusCode}`), {
              status: res.statusCode,
            });
            throw httpErr;
          }
          finish(null, data);
        } catch (err) {
          finish(err);
        }
      });
    });
    req.on("error", finish);
    req.on("timeout", timeout);
    timer = setTimeout(timeout, timeoutMs);
    timer.unref?.();
    try {
      if (body) req.write(body);
      req.end();
    } catch (err) {
      stop(err);
    }
  });
}

export async function getSharedMlHealth({ refresh = false } = {}) {
  if (!USE_SHARED_DAEMON) return null;
  const sockPath = getDebounceSocketPath();
  if (!refresh && freshHealth(sockPath)) return cachedHealth;
  if (checkingHealth) return checkingHealth;
  const prior = cachedHealth;
  checkingHealth = requestSharedMlDaemon("/health", null, 800)
    .then(
      (h) => (cachedHealth === prior ? cacheDaemonHealth(sockPath, h) : freshHealth(sockPath)),
      (err) => (cachedHealth === prior ? cacheDaemonHealth(sockPath, null, err.code || "failed") : freshHealth(sockPath)),
    )
    .finally(() => { checkingHealth = null; });
  return checkingHealth;
}

export async function ensureSharedMlDaemon() {
  if (!USE_SHARED_DAEMON) return false;
  if (daemonSpawnPromise) return daemonSpawnPromise;
  const sockPath = getDebounceSocketPath();
  daemonSpawnPromise = (async () => {
    if (existsSync(sockPath)) {
      if (await getSharedMlHealth({ refresh: true })) return true;
      if (!["ENOENT", "ECONNREFUSED"].includes(lastHealthError)) return false;
    }
    cacheDaemonHealth(sockPath, null);
    const now = Date.now();
    if (now - lastDaemonAttemptAt < 10_000 || !existsSync(DAEMON_SCRIPT_PATH)) return false;
    lastDaemonAttemptAt = now;
    let failed = false;
    const child = spawn(process.execPath, [DAEMON_SCRIPT_PATH], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, HEPCAT_ML_SOCK: sockPath },
    });
    child.on("error", () => { failed = true; });
    child.unref();
    for (let i = 0; i < 25 && !failed; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 120));
      if (existsSync(sockPath) && await getSharedMlHealth({ refresh: true })) return true;
      if (lastHealthError && !["ENOENT", "ECONNREFUSED"].includes(lastHealthError)) break;
    }
    return false;
  })().catch(() => false).finally(() => { daemonSpawnPromise = null; });
  return daemonSpawnPromise;
}
