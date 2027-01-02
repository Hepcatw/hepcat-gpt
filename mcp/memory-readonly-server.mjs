#!/usr/bin/env node
/**
 * Standalone Read-Only Memory MCP Server (`hepcat-memory`).
 *
 * Mounted by the gateway ONLY for authorized foreground chats when on-demand
 * memory tools are enabled. Exposes strictly 4 read-only query tools and ZERO
 * write, admin, messaging, or shell capabilities.
 *
 * All queries are forwarded over localhost HTTP to the gateway's active-turn
 * bridge (`HEPCAT_MEM_BRIDGE_URL` + per-session `HEPCAT_MEM_BRIDGE_TOKEN`).
 * The gateway injects and verifies `(botId, chatKey, requesterId, scope)`
 * against the active turn and executes on its own SQLite connection with
 * connection-level TEMP VIEW authorization.
 */
import readline from "node:readline";
import {
  MEMORY_READONLY_TOOLS as TOOLS,
  MEMORY_READONLY_TOOL_NAMES as TOOL_NAMES,
} from "../shared/memory-tool-schemas.mjs";

const PROTOCOL_VERSION = "2024-11-05";
const BRIDGE_URL = String(process.env.HEPCAT_MEM_BRIDGE_URL || "").trim().replace(/\/+$/, "");
const BRIDGE_TOKEN = String(process.env.HEPCAT_MEM_BRIDGE_TOKEN || "").trim();

const ALIVE_CHECK_INTERVAL_MS = (() => {
  const override = Number(process.env.HEPCAT_MEM_ALIVE_INTERVAL_MS);
  if (Number.isFinite(override) && override >= 100) return Math.trunc(override);
  return 40_000 + Math.floor(Math.random() * 15_000);
})();
const ALIVE_401_RETRY_MS = (() => {
  const override = Number(process.env.HEPCAT_MEM_ALIVE_401_RETRY_MS);
  if (Number.isFinite(override) && override >= 50) return Math.trunc(override);
  return 2_000;
})();
const ALIVE_NET_FAIL_THRESHOLD = 5;
const ALIVE_NET_FAIL_SPAN_MS = (() => {
  const override = Number(process.env.HEPCAT_MEM_ALIVE_FAIL_SPAN_MS);
  if (Number.isFinite(override) && override >= 0) return Math.trunc(override);
  return 3 * 60_000;
})();

async function probeLeaseAlive() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  timer.unref?.();
  try {
    const res = await fetch(`${BRIDGE_URL}/alive`, {
      method: "GET",
      headers: { Authorization: `Bearer ${BRIDGE_TOKEN}` },
      signal: controller.signal,
    });
    await res.text().catch(() => {});
    return { reachable: true, status: res.status };
  } catch {
    return { reachable: false, status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

function startLeaseAliveMonitor() {
  if (!BRIDGE_URL || !BRIDGE_TOKEN) return;
  let inFlight = false;
  let consecutiveNetFailures = 0;
  let firstNetFailureAt = 0;
  const recordNetFailure = () => {
    const now = Date.now();
    if (consecutiveNetFailures === 0) firstNetFailureAt = now;
    consecutiveNetFailures += 1;
    if (consecutiveNetFailures >= ALIVE_NET_FAIL_THRESHOLD && (now - firstNetFailureAt) >= ALIVE_NET_FAIL_SPAN_MS) {
      process.exit(0);
    }
  };
  const checkOnce = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      const first = await probeLeaseAlive();
      if (!first.reachable) {
        recordNetFailure();
        return;
      }
      consecutiveNetFailures = 0;
      firstNetFailureAt = 0;
      if (first.status === 410) {
        process.exit(0);
      }
      if (first.status === 401) {
        await new Promise((resolve) => setTimeout(resolve, ALIVE_401_RETRY_MS));
        const second = await probeLeaseAlive();
        if (!second.reachable) {
          recordNetFailure();
          return;
        }
        if (second.status === 401 || second.status === 410) {
          process.exit(0);
        }
      }
    } finally {
      inFlight = false;
    }
  };
  const timer = setInterval(() => { checkOnce().catch(() => {}); }, ALIVE_CHECK_INTERVAL_MS);
  timer.unref?.();
}

function send(msg) {
  if (process.stdout.destroyed || process.stdout.writableEnded) return;
  process.stdout.write(JSON.stringify(msg) + "\n");
}

const BRIDGE_QUERY_TIMEOUT_MS = (() => {
  const override = Number(process.env.HEPCAT_MEM_QUERY_TIMEOUT_MS);
  if (Number.isFinite(override) && override >= 500) return Math.trunc(override);
  return 20_000;
})();

async function callBridge(tool, args) {
  if (!BRIDGE_URL || !BRIDGE_TOKEN) {
    return { ok: false, reason: "bridge_not_configured" };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BRIDGE_QUERY_TIMEOUT_MS);
  timer.unref?.();
  try {
    const res = await fetch(`${BRIDGE_URL}/query`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${BRIDGE_TOKEN}`,
      },
      body: JSON.stringify({ tool, args: args || {} }),
      signal: controller.signal,
    });
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return { ok: false, reason: `bridge_http_${res.status}` };
    }
  } catch (err) {
    return { ok: false, reason: err?.name === "AbortError" ? "bridge_timeout" : "bridge_unreachable" };
  } finally {
    clearTimeout(timer);
  }
}

async function handleRequest(req) {
  const { id, method, params } = req || {};
  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return;
  }
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "hepcat-memory", version: "1.0.0" },
      },
    });
    return;
  }
  if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }
  if (method === "tools/call") {
    const name = String(params?.name || "");
    if (!TOOL_NAMES.has(name)) {
      const errObj = { ok: false, reason: "tool_not_permitted" };
      send({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: JSON.stringify(errObj) }],
          structuredContent: errObj,
        },
      });
      return;
    }
    const data = await callBridge(name, params?.arguments || {});
    send({
      jsonrpc: "2.0",
      id,
      result: {
        isError: data?.ok === false,
        content: [{ type: "text", text: JSON.stringify(data) }],
        structuredContent: data,
      },
    });
    return;
  }
  if (id !== undefined) {
    send({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  handleRequest(parsed).catch((err) => {
    if (parsed?.id !== undefined) {
      send({
        jsonrpc: "2.0",
        id: parsed.id,
        error: { code: -32603, message: err?.message || "Internal error" },
      });
    }
  });
});
rl.on("close", () => process.exit(0));
process.stdout.on("error", () => process.exit(0));
startLeaseAliveMonitor();
