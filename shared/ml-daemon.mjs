#!/usr/bin/env node
// Shared debounce-only local ONNX daemon for Hepcat Bot.
// Holds a single in-memory instance of the 13MB debouncer-small completeness
// classifier and serves /complete + /health over a data-dir-scoped AF_UNIX socket.
// Automatically exits after IDLE_EXIT_MS without /complete traffic.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.mjs";
import { getDebounceSocketPath } from "./local-vector.mjs";
import { buildWordPieceTokenizer, resolveDebouncerModelInfo } from "./model-paths.mjs";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_ML_SOCK = getDebounceSocketPath();
export const IDLE_EXIT_MS = Number(process.env.HEPCAT_ML_IDLE_MS) || 20 * 60_000;

let ortModule = null;
function getOrt() {
  if (ortModule) return ortModule;
  const resolvePaths = [
    path.resolve(__dirname, "..", "node_modules"),
    "/opt/hepcat-bot/node_modules",
    "/opt/hepcat-gpt/node_modules",
  ];
  for (const p of resolvePaths) {
    try {
      const resolved = require.resolve("onnxruntime-node", { paths: [p] });
      ortModule = require(resolved);
      return ortModule;
    } catch {}
  }
  ortModule = require("onnxruntime-node");
  return ortModule;
}

let debouncerInfo = resolveDebouncerModelInfo();
let debouncerSession = null;
let debouncerTokenizer = null;
let debouncerLoading = null;
let debouncerError = "";
let debouncerRetryAt = 0;

const startedAt = Date.now();
const stats = { completeCalls: 0, startedAt, rejected: 0, cancelled: 0 };

async function ensureDebouncerSession() {
  if (debouncerSession) return debouncerSession;
  if (debouncerLoading) return debouncerLoading;
  if (Date.now() < debouncerRetryAt) throw new Error(debouncerError);
  debouncerLoading = (async () => {
    debouncerInfo = resolveDebouncerModelInfo();
    if (!debouncerInfo) throw new Error("debouncer-small model files not found");
    const ort = getOrt();
    debouncerTokenizer = buildWordPieceTokenizer(path.join(debouncerInfo.dir, "vocab.txt"));
    debouncerSession = await ort.InferenceSession.create(path.join(debouncerInfo.dir, debouncerInfo.file), {
      intraOpNumThreads: 1,
      graphOptimizationLevel: "all",
    });
    debouncerError = "";
    return debouncerSession;
  })().catch((err) => {
    debouncerError = String(err?.message || err);
    debouncerRetryAt = Date.now() + 30_000;
    debouncerLoading = null;
    throw err;
  });
  return debouncerLoading;
}

async function runComplete(clean, active) {
  const session = await ensureDebouncerSession();
  if (!active()) return null;
  const ort = getOrt();
  const tail60 = Array.from(clean).slice(-60).join("");
  const ids = debouncerTokenizer(tail60, 64);
  const toTensor = (arr) => new ort.Tensor("int64", BigInt64Array.from(arr, (v) => BigInt(v)), [1, arr.length]);
  const feeds = {
    input_ids: toTensor(ids),
    attention_mask: toTensor(ids.map(() => 1)),
  };
  if (session.inputNames.includes("token_type_ids")) {
    feeds.token_type_ids = toTensor(ids.map(() => 0));
  }
  const out = await session.run(feeds);
  const logits = out.logits?.data || out[Object.keys(out)[0]]?.data;
  if (!logits || logits.length < 2) return null;
  const score = 1 / (1 + Math.exp(Number(logits[0]) - Number(logits[1])));
  return Number.isFinite(score) ? score : null;
}

function readJsonBody(req, limitBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(Object.assign(new Error("payload too large"), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (total > limitBytes) return;
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
        resolve(body);
      } catch {
        reject(Object.assign(new Error("invalid JSON body"), { status: 400 }));
      }
    });
    req.on("aborted", () => reject(new Error("client aborted")));
    req.on("error", reject);
  });
}

function canWrite(res) {
  return !res.destroyed && !res.closed && !res.writableEnded && !res.headersSent && !res.socket?.destroyed;
}

function sendJson(res, status, data) {
  if (!canWrite(res)) return;
  try {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(body),
    });
    res.end(body);
  } catch {
    try { res.destroy(); } catch {}
  }
}

async function availableSocket(sockPath) {
  const previous = fs.lstatSync(sockPath, { throwIfNoEntry: false });
  if (!previous) return true;
  if (previous.isDirectory()) throw new Error("ML endpoint is a directory");
  const stale = await new Promise((resolve) => {
    const req = http.request({ socketPath: sockPath, path: "/health", method: "GET", timeout: 1500 }, (res) => {
      res.resume();
      resolve(false);
    });
    req.on("error", (err) => resolve(err.code === "ECONNREFUSED" || err.code === "ENOENT"));
    req.on("timeout", () => { resolve(false); req.destroy(); });
    req.end();
  });
  if (!stale) return false;
  const current = fs.lstatSync(sockPath, { throwIfNoEntry: false });
  if (!current) return true;
  if (current.isDirectory()) return false;
  if (process.platform !== "win32" && (current.dev !== previous.dev || current.ino !== previous.ino)) {
    return false;
  }
  try {
    fs.unlinkSync(sockPath);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  return true;
}

function healthSnapshot() {
  if (debouncerError && Date.now() >= debouncerRetryAt) ensureDebouncerSession().catch(() => {});
  return {
    ok: true,
    protocol: 3,
    mode: "debounce-only",
    pid: process.pid,
    startedAt,
    sockPath: getDebounceSocketPath(),
    debouncerModel: debouncerInfo?.name || "",
    debouncerDir: debouncerInfo?.dir || "",
    debouncerLoaded: Boolean(debouncerSession),
    debouncerAvailable: Boolean(debouncerInfo),
    debouncerError,
    idleExitMs: IDLE_EXIT_MS,
    rssMB: Math.round(process.memoryUsage.rss() / (1024 * 1024) * 10) / 10,
    stats,
  };
}

export function createMlHandler({ complete = runComplete, health = healthSnapshot, onCompleteActivity = null } = {}) {
  const lane = { count: 0, max: 8, deadline: 2500, tail: Promise.resolve() };
  let activeInference = 0;
  let lastCompleteAt = Date.now();
  const snapshot = () => ({ ...health(), pendingComplete: lane.count, activeInference });

  async function handle(req, res) {
    res.on("error", () => {});
    req.on("error", () => {});
    const route = (req.url || "/").split("?")[0];
    let admitted = false;
    let inflight = null;
    let timer = null;
    try {
      if (req.method === "GET" && route === "/health") {
        return sendJson(res, 200, snapshot());
      }
      if (req.method !== "POST" || route !== "/complete") {
        req.resume();
        return sendJson(res, 404, { ok: false, error: "not_found" });
      }
      lastCompleteAt = Date.now();
      onCompleteActivity?.(lastCompleteAt);
      if (lane.count >= lane.max) {
        stats.rejected += 1;
        req.resume();
        return sendJson(res, 503, { ok: false, error: "ML queue full" });
      }
      admitted = true;
      lane.count += 1;
      const until = Date.now() + lane.deadline;
      const active = () => !req.aborted && canWrite(res) && Date.now() < until;
      const deadline = new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), Math.max(0, until - Date.now()));
      });
      const body = await Promise.race([readJsonBody(req), deadline]);
      if (!body || !active()) {
        stats.cancelled += 1;
        res.setHeader("Connection", "close");
        return sendJson(res, 503, { ok: false, error: "ML deadline exceeded" });
      }
      if (typeof body.text !== "string") {
        return sendJson(res, 400, { ok: false, error: "invalid ML request" });
      }
      const task = lane.tail.then(async () => {
        if (!active()) return null;
        activeInference += 1;
        try {
          const text = body.text.trim();
          const score = text ? await complete(text, active) : null;
          if (score != null) stats.completeCalls += 1;
          return { ok: true, model: debouncerInfo?.name || "", score };
        } finally {
          activeInference -= 1;
          lastCompleteAt = Date.now();
          onCompleteActivity?.(lastCompleteAt);
        }
      });
      inflight = lane.tail = task.then(() => {}, () => {}).finally(() => { lane.count -= 1; });
      const result = await Promise.race([task, deadline]);
      if (!active() || !result) {
        stats.cancelled += 1;
        return sendJson(res, 503, { ok: false, error: "ML deadline exceeded" });
      }
      sendJson(res, 200, result);
    } catch (err) {
      if (req.aborted || !canWrite(res) || err?.message === "client aborted") {
        stats.cancelled += 1;
        return sendJson(res, 503, { ok: false, error: "ML client aborted" });
      }
      sendJson(res, err?.status || 500, { ok: false, error: String(err?.message || err) });
    } finally {
      clearTimeout(timer);
      if (admitted && !inflight) lane.count -= 1;
    }
  }

  handle.getIdleState = () => ({
    pending: lane.count,
    activeInference,
    lastCompleteAt,
  });
  return handle;
}

async function main() {
  const sockPath = getDebounceSocketPath();
  if (!await availableSocket(sockPath)) return;
  const handler = createMlHandler();
  const server = http.createServer(handler);
  server.requestTimeout = 15000;
  server.headersTimeout = 8000;
  server.setTimeout(20000, (socket) => socket.destroy());
  server.maxConnections = 32;

  let closing = false;
  let idleTimer = null;
  const cleanup = () => {
    if (closing) return;
    closing = true;
    if (idleTimer) {
      clearInterval(idleTimer);
      idleTimer = null;
    }
    try {
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 2000).unref?.();
    } catch {
      process.exit(0);
    }
  };

  server.on("error", (err) => {
    if (err.code !== "EADDRINUSE") throw err;
  });
  server.listen(sockPath, () => {
    try { fs.chmodSync(sockPath, 0o600); } catch {}
    const checkEveryMs = Math.min(60_000, Math.max(100, Math.floor(IDLE_EXIT_MS / 4)));
    idleTimer = setInterval(() => {
      const st = handler.getIdleState();
      if (st.pending === 0 && st.activeInference === 0 && (Date.now() - st.lastCompleteAt) >= IDLE_EXIT_MS) {
        cleanup();
      }
    }, checkEveryMs);
    idleTimer.unref?.();
    setImmediate(async () => {
      let cfg = {};
      try { cfg = loadConfig() || {}; } catch {}
      if (server.listening && cfg.smartDebounceEnabled !== false) {
        await ensureDebouncerSession().catch(() => {});
      }
    });
  });

  process.on("SIGTERM", cleanup);
  process.on("SIGINT", cleanup);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch((err) => {
    console.error("[hepcat-ml-daemon] fatal:", err?.message || err);
    process.exit(1);
  });
}
