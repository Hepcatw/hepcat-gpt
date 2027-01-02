import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORK_ROOT = path.resolve(__dirname, "..");

// Strictly isolated temp data dir — NEVER touches real user DBs or phone/ADB.
const TEMP_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "hepcat-gpt-v5-sync-test-"));
process.env.HEPCAT_DATA_DIR = TEMP_DATA_DIR;
process.env.HEPCAT_ML_DAEMON = "0";
process.env.HEPCAT_AGENT_BACKEND = "openai";

const BOT_QQ = "10000002";
const OWNER_QQ = "100010001";
const TARGET_USER_QQ = "10000009";
const GROUP_ID = "99887766";
const GROUP_KEY = `group:${GROUP_ID}`;

test.after(() => {
  try {
    fs.rmSync(TEMP_DATA_DIR, { recursive: true, force: true });
  } catch {}
});

// ---------------------------------------------------------------------------
// 1. Syntax check on ALL .mjs files + panel.html inline <script> + 6 exclusive files
// ---------------------------------------------------------------------------
test("1. Syntax check (node --check) on all .mjs files & panel.html script + 6 GPT-exclusive files", () => {
  const mjsFiles = [];
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === "node_modules" || ent.name === ".git") continue;
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.name.endsWith(".mjs")) mjsFiles.push(p);
    }
  }
  walk(WORK_ROOT);
  assert.ok(mjsFiles.length >= 80, `Expected >=80 .mjs files, got ${mjsFiles.length}`);

  for (const file of mjsFiles) {
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
  }

  // Verify panel.html inline <script> syntax
  const panelHtml = fs.readFileSync(path.join(WORK_ROOT, "app", "panel.html"), "utf8");
  const scripts = [...panelHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.ok(scripts.length >= 1, "panel.html must have at least one <script> block");
  for (let i = 0; i < scripts.length; i++) {
    const tmpScript = path.join(TEMP_DATA_DIR, `panel-check-${i}.mjs`);
    fs.writeFileSync(tmpScript, scripts[i][1], "utf8");
    execFileSync(process.execPath, ["--check", tmpScript], { stdio: "pipe" });
  }

  // Verify all 6 GPT-exclusive files exist
  const gptExclusives = [
    "start-gpt.sh",
    "start-gpt-panel.sh",
    "shared/openai-client.mjs",
    "shared/openai-media-tools.mjs",
    "shared/openai-pricing.mjs",
    "sidecars/gateway/lib/idle-rotation.mjs",
  ];
  for (const rel of gptExclusives) {
    assert.ok(fs.existsSync(path.join(WORK_ROOT, rel)), `Missing GPT-exclusive file: ${rel}`);
  }
});

// ---------------------------------------------------------------------------
// 2. Synthetic user_version=1 SQLite DB upgrade -> v5 + legacy claim + token_usage
// ---------------------------------------------------------------------------
test("2. Synthetic user_version=1 SQLite DB upgrades cleanly to v5, claims legacy records, preserves OpenAI token_usage", async () => {
  const { saveConfig, getDataDir } = await import("../shared/config.mjs");
  const cfg = saveConfig({
    botQQ: BOT_QQ,
    ownerQQ: OWNER_QQ,
    botName: "哈基米GPT",
    botAliases: "哈哥, 哈锅",
    agentBackend: "openai",
    openaiApiKey: "sk-test-synthetic-key-1234567890",
    openaiModel: "gpt-5.4",
    openaiFastModel: "gpt-5.4-mini",
    openaiReasoningEffort: "medium",
    openaiWebSearchEnabled: true,
    memoryOnDemandTools: true,
    memoryAuditMode: "cloud",
    weeklyAuditCandidateMode: "vectorless",
    allowedGroups: [GROUP_ID],
    paused: false,
    dryRun: false,
  });
  assert.equal(cfg.botQQ, BOT_QQ);

  // Pre-seed a synthetic user_version=1 legacy database BEFORE shared/memory.mjs initializes it!
  const dataDir = getDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, "qq-bot.sqlite");
  const legacyDb = new DatabaseSync(dbPath);
  const now = Date.now();
  legacyDb.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA user_version = 1;
    CREATE TABLE memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_id TEXT NOT NULL DEFAULT '',
      scope TEXT NOT NULL,
      subject TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'distill',
      importance INTEGER NOT NULL DEFAULT 3,
      created_at INTEGER NOT NULL,
      last_accessed_at INTEGER NOT NULL DEFAULT 0,
      obsolete INTEGER NOT NULL DEFAULT 0,
      tier INTEGER NOT NULL DEFAULT 2
    );
    CREATE TABLE user_profiles (
      bot_id TEXT NOT NULL DEFAULT '',
      user_id TEXT NOT NULL,
      nickname TEXT NOT NULL DEFAULT '',
      impression TEXT NOT NULL DEFAULT '',
      relationship TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (bot_id, user_id)
    );
    CREATE TABLE chat_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_id TEXT NOT NULL DEFAULT '',
      chat_key TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      sender_name TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL,
      message_id TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE TABLE chat_context (
      chat_key TEXT NOT NULL,
      bot_id TEXT NOT NULL DEFAULT '',
      reset_after INTEGER NOT NULL DEFAULT 0,
      through_id INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (chat_key, bot_id)
    );
    CREATE TABLE token_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_id TEXT NOT NULL DEFAULT '',
      ts INTEGER NOT NULL,
      chat_key TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'chat',
      model TEXT NOT NULL DEFAULT '',
      backend TEXT NOT NULL DEFAULT 'openai',
      input_tokens INTEGER NOT NULL DEFAULT 0,
      cached_read_tokens INTEGER NOT NULL DEFAULT 0,
      cached_write_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      thought_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      estimated INTEGER NOT NULL DEFAULT 0,
      is_silent INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      web_search_calls INTEGER NOT NULL DEFAULT 0,
      cost_input_tokens INTEGER
    );
  `);
  legacyDb.prepare(
    "INSERT INTO memories (bot_id, scope, subject, content, source, importance, created_at, last_accessed_at, tier) VALUES ('', ?, '小明', '小明正在准备流体力学考研复试', 'distill', 4, ?, ?, 3)",
  ).run(GROUP_KEY, now - 3600_000, now - 3600_000);
  legacyDb.prepare(
    "INSERT INTO user_profiles (bot_id, user_id, nickname, impression, relationship, updated_at) VALUES ('', ?, '小明', '认真备考的群友', '群友', ?)",
  ).run(TARGET_USER_QQ, now - 3600_000);
  legacyDb.prepare(
    "INSERT INTO chat_log (bot_id, chat_key, sender_id, sender_name, text, message_id, created_at) VALUES ('', ?, ?, '小明', '我下个月要考流体力学复试了', 'm100', ?)",
  ).run(GROUP_KEY, TARGET_USER_QQ, now - 1800_000);
  legacyDb.prepare(
    "INSERT INTO token_usage (bot_id, ts, chat_key, source, model, backend, input_tokens, cached_read_tokens, output_tokens, total_tokens, web_search_calls, cost_input_tokens) VALUES ('', ?, ?, 'chat', 'gpt-5.4', 'openai', 1200, 800, 200, 2200, 1, 2000)",
  ).run(now - 600_000, GROUP_KEY);
  // Also include a synthetic row belonging to another bot so reliableSingleOwner
  // intentionally leaves legacy bot_id='' rows unattributed until explicit operator claim!
  legacyDb.prepare(
    "INSERT INTO memories (bot_id, scope, subject, content, source, importance, created_at, last_accessed_at, tier) VALUES ('999000111', ?, '其他号', '另一个机器人的记录', 'distill', 2, ?, ?, 2)",
  ).run(GROUP_KEY, now - 7200_000, now - 7200_000);
  legacyDb.close();

  // Now open through shared/memory.mjs — triggers v1 -> v2+v5 migration!
  const memoryMod = await import("../shared/memory.mjs");
  const db = memoryMod.getDb();

  const userVersion = db.prepare("PRAGMA user_version").get().user_version;
  assert.ok(userVersion >= 2, `Expected user_version >= 2, got ${userVersion}`);

  // Verify FTS5 v2 built (memory_fts + memory_fts_map)
  const ftsTbl = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memory_fts'").get();
  const ftsMapTbl = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memory_fts_map'").get();
  assert.ok(ftsTbl && ftsMapTbl, "memory_fts and memory_fts_map tables must exist after v5 migration");

  // Verify GPT chat_context columns exist
  const ctxCols = new Set(db.prepare("PRAGMA table_info(chat_context)").all().map((c) => c.name));
  assert.ok(ctxCols.has("replay_start"), "chat_context must have replay_start");
  assert.ok(ctxCols.has("replay_target"), "chat_context must have replay_target");

  // Verify GPT token_usage columns exist
  const tuCols = new Set(db.prepare("PRAGMA table_info(token_usage)").all().map((c) => c.name));
  assert.ok(tuCols.has("web_search_calls"), "token_usage must have web_search_calls");
  assert.ok(tuCols.has("cost_input_tokens"), "token_usage must have cost_input_tokens");
  assert.ok(tuCols.has("bot_id"), "token_usage must have bot_id");

  // Inspect legacy unattributed records
  const beforeClaim = memoryMod.inspectLegacyUnattributedRecords();
  assert.equal(beforeClaim.ok, true);
  assert.ok(beforeClaim.total >= 4, `Should detect legacy bot_id='' records, got ${JSON.stringify(beforeClaim)}`);
  assert.ok(beforeClaim.tables.memories.count >= 1, "Should count legacy memories");
  assert.ok(beforeClaim.tables.token_usage.count >= 1, "Should count legacy token_usage");

  // Claim legacy records for botQQ=10000002
  const claimRes = memoryMod.claimLegacyAccountRecords(BOT_QQ, { confirmed: true });
  assert.equal(claimRes.ok, true, `claimLegacyAccountRecords failed: ${JSON.stringify(claimRes)}`);

  const afterClaim = memoryMod.inspectLegacyUnattributedRecords();
  assert.equal(afterClaim.total, 0, `Legacy rows still hidden under bot_id='': ${JSON.stringify(afterClaim.tables)}`);
  for (const [tbl, info] of Object.entries(afterClaim.tables)) {
    assert.equal(info.count, 0, `Table ${tbl} still has ${info.count} unattributed rows under bot_id=''`);
  }

  // Record a new OpenAI token usage entry and verify web_search_calls & cost estimation
  memoryMod.recordTokenUsage({
    botId: BOT_QQ,
    chatKey: GROUP_KEY,
    source: "chat",
    model: "gpt-5.4",
    backend: "openai",
    inputTokens: 1500,
    cachedReadTokens: 3000,
    outputTokens: 350,
    totalTokens: 4850,
    webSearchCalls: 2,
    costInputTokens: 4500,
    durationMs: 1200,
  });
  const stats = memoryMod.getTokenUsageStats({ rangeHours: 24 });
  assert.ok(stats.summary.webSearchCalls >= 3, `Expected webSearchCalls >= 3, got ${stats.summary.webSearchCalls}`);
  assert.ok(stats.summary.estimatedCostUsd > 0, `Expected positive estimatedCostUsd, got ${stats.summary.estimatedCostUsd}`);
  const costSince = memoryMod.getEstimatedCostSince(now - 3600_000);
  assert.ok(costSince.costUsd > 0, `Expected positive getEstimatedCostSince costUsd, got ${costSince.costUsd}`);
  assert.ok(costSince.calls >= 2, `Expected >=2 calls since window, got ${costSince.calls}`);
});

// ---------------------------------------------------------------------------
// 3. OpenAiResponsesClient.prompt(...) + native function_call hardening + memoryToolBridge
// ---------------------------------------------------------------------------
test("3. OpenAiResponsesClient native function_call: strict:false, multi-round dispatch, onToolDisclosure, MAX_TOOL_ROUNDS=4 + tool_choice:none, web_search fallback", async () => {
  const { saveConfig, loadConfig } = await import("../shared/config.mjs");
  const { OpenAiResponsesClient } = await import("../shared/openai-client.mjs");
  const { OPENAI_CHAT_FUNCTION_TOOLS } = await import("../shared/openai-media-tools.mjs");
  const { toOpenAiMemoryFunctionTools } = await import("../shared/memory-tool-schemas.mjs");
  const { createMemoryToolBridge } = await import("../sidecars/gateway/lib/memory-tool-bridge.mjs");
  const memoryMod = await import("../shared/memory.mjs");

  // Direct schema verification for GPT-P0-1
  for (const def of [...OPENAI_CHAT_FUNCTION_TOOLS, ...toOpenAiMemoryFunctionTools()]) {
    assert.equal(def.type, "function");
    assert.strictEqual(def.strict, false, `Tool ${def.name} MUST explicitly set strict: false`);
  }

  // Ensure TARGET_USER_QQ has a structured memory with about_qq set so memory_query_person finds it cleanly
  memoryMod.saveMemory({
    scope: GROUP_KEY,
    subject: "小明",
    aboutQQ: TARGET_USER_QQ,
    speakerQQ: TARGET_USER_QQ,
    content: "小明下周五参加流体力学复试，目标清华航天航空学院",
    source: "distill",
    importance: 4,
    tier: 3,
  });

  // Spin up local mock OpenAI Responses API server
  let handler = null;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch {}
      handler(req, res, body);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const mockBaseUrl = `http://127.0.0.1:${port}/v1`;

  try {
    saveConfig({ ...loadConfig(), openaiBaseUrl: mockBaseUrl, openaiModel: "gpt-5.4", openaiFastModel: "gpt-5.4-mini", openaiWebSearchEnabled: true });

    // --- 3A: Multi-round memory_query_person with nullable args + onToolDisclosure + cached developer [MEMORY_TOOLS] ---
    const disclosures = [];
    const bridge = createMemoryToolBridge({
      onToolDisclosure: (d) => disclosures.push(d),
    });
    const token = bridge.getOrCreateSessionToken(GROUP_KEY);
    const turn = bridge.beginTurn({
      chatKey: GROUP_KEY,
      botId: BOT_QQ,
      requesterId: OWNER_QQ,
      requesterIds: [OWNER_QQ],
      isOwner: true,
      ownerQQ: OWNER_QQ,
      allowedScopes: [GROUP_KEY, "global"],
    });

    const reqs3A = [];
    handler = (_req, res, body) => {
      reqs3A.push(body);
      if (reqs3A.length === 1) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: "resp_3a_1",
          model: "gpt-5.4",
          output: [
            {
              type: "function_call",
              call_id: "call_mem_1",
              name: "memory_query_person",
              arguments: JSON.stringify({
                personRef: TARGET_USER_QQ,
                purpose: "topic",
                facets: null,
                maxRecent: null,
              }),
            },
          ],
          usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 600 }, output_tokens: 40, total_tokens: 1040 },
        }));
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: "resp_3a_2",
          model: "gpt-5.4",
          output: [
            {
              type: "message",
              content: [{ type: "output_text", text: "小明下周五考流体力学复试，目标清华航院。" }],
            },
          ],
          usage: { input_tokens: 1200, input_tokens_details: { cached_tokens: 900 }, output_tokens: 30, total_tokens: 1230 },
        }));
      }
    };

    const client = new OpenAiResponsesClient();
    const sid = await client.createSession({ model: "gpt-5.4" });
    const reply3A = await client.prompt(sid, "小明最近在准备什么考试？", {
      memoryTools: {
        definitions: toOpenAiMemoryFunctionTools(),
        dispatch: (name, args) => bridge.dispatchToolCall(token, name, args),
      },
    });
    turn.end();

    assert.equal(reqs3A.length, 2, "Expected 2 Responses API rounds (function_call -> final answer)");
    assert.equal(bridge.getBridgeUrl(), "", "OpenAI in-process bridge MUST NOT bind a localhost HTTP port");
    assert.equal(reply3A.text, "小明下周五考流体力学复试，目标清华航院。");

    // Verify ALL 6 function tools carried strict: false
    const fnToolsSent = (reqs3A[0].tools || []).filter((t) => t.type === "function");
    const toolNames = new Set(fnToolsSent.map((t) => t.name));
    for (const expected of ["generate_image", "send_voice_message", "memory_query_person", "memory_query_by_date", "memory_query_event", "memory_query_evidence"]) {
      assert.ok(toolNames.has(expected), `Missing function tool in payload: ${expected}`);
    }
    for (const t of fnToolsSent) {
      assert.strictEqual(t.strict, false, `Sent tool ${t.name} must have strict: false`);
    }

    // Verify static [MEMORY_TOOLS] guidance is placed in developer system instructions (GPT-P1-2)
    const devMsg = (reqs3A[0].input || []).find((m) => m.role === "developer");
    const devText = typeof devMsg?.content === "string"
      ? devMsg.content
      : (Array.isArray(devMsg?.content) ? devMsg.content.map((c) => c.text || "").join("\n") : "");
    assert.ok(devText.includes("[MEMORY_TOOLS]"), "Static [MEMORY_TOOLS] guidance must be in developer instructions");

    // Verify function_call_output in Round 2 contained the real SQLite memory result
    const fnOut = (reqs3A[1].input || []).find((it) => it.type === "function_call_output" && it.call_id === "call_mem_1");
    assert.ok(fnOut, "Round 2 input must contain function_call_output for call_mem_1");
    const parsedOut = JSON.parse(fnOut.output);
    assert.equal(parsedOut.ok, true, `memory_query_person failed: ${fnOut.output}`);
    assert.ok(fnOut.output.includes("流体力学"), "In-process memory_query_person output must include stored DB fact");

    // Verify onToolDisclosure fired with TARGET_USER_QQ
    assert.ok(disclosures.length >= 1, "onToolDisclosure must fire on memory_query_person success");
    assert.ok(
      disclosures.some((d) => d.toolName === "memory_query_person" && d.userIds.includes(TARGET_USER_QQ)),
      `onToolDisclosure did not report ${TARGET_USER_QQ}: ${JSON.stringify(disclosures)}`,
    );

    // --- 3B: MAX_TOOL_ROUNDS = 4 + tool_choice: "none" on final round (GPT-P1-1) ---
    const turn3B = bridge.beginTurn({
      chatKey: GROUP_KEY,
      botId: BOT_QQ,
      requesterId: OWNER_QQ,
      requesterIds: [OWNER_QQ],
      isOwner: true,
      ownerQQ: OWNER_QQ,
      allowedScopes: [GROUP_KEY, "global"],
      maxCalls: 8,
    });
    const reqs3B = [];
    handler = (_req, res, body) => {
      const idx = reqs3B.length;
      reqs3B.push(body);
      if (idx < 4) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: `resp_3b_${idx}`,
          model: "gpt-5.4",
          output: [
            {
              type: "function_call",
              call_id: `call_evt_${idx}`,
              name: "memory_query_event",
              arguments: JSON.stringify({ topicTerms: [`流体力学_${idx}`] }),
            },
          ],
          usage: { input_tokens: 500, output_tokens: 20, total_tokens: 520 },
        }));
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: "resp_3b_final",
          model: "gpt-5.4",
          output: [
            { type: "message", content: [{ type: "output_text", text: "四轮工具查询完成后的最终回复" }] },
          ],
          usage: { input_tokens: 600, output_tokens: 25, total_tokens: 625 },
        }));
      }
    };
    const sid3B = await client.createSession({ model: "gpt-5.4" });
    const reply3B = await client.prompt(sid3B, "帮我多步核实一下时间线", {
      memoryTools: {
        definitions: toOpenAiMemoryFunctionTools(),
        dispatch: (name, args) => bridge.dispatchToolCall(token, name, args),
      },
    });
    turn3B.end();

    assert.equal(reqs3B.length, 5, "MAX_TOOL_ROUNDS=4 must allow 4 tool rounds + 1 final synthesis round (5 total)");
    for (let r = 0; r < 4; r++) {
      assert.notEqual(reqs3B[r].tool_choice, "none", `Round ${r} should still allow tool calls`);
    }
    assert.equal(reqs3B[4].tool_choice, "none", "Final round (round === MAX_TOOL_ROUNDS) MUST force tool_choice: 'none'");
    assert.equal(reply3B.text, "四轮工具查询完成后的最终回复");

    // --- 3C: web_search fallback preserves activeFunctionTools & tight /web_search/i regex (GPT-P0-2) ---
    const reqs3C = [];
    handler = (_req, res, body) => {
      reqs3C.push(body);
      if (reqs3C.length === 1) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Tool type web_search is not supported on this endpoint" } }));
      } else if (reqs3C.length === 2) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "web_search_preview is disabled" } }));
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: "resp_3c_ok",
          model: "gpt-5.4",
          output: [{ type: "message", content: [{ type: "output_text", text: "降级后仍保留全部函数工具" }] }],
          usage: { input_tokens: 300, output_tokens: 15, total_tokens: 315 },
        }));
      }
    };
    const sid3C = await client.createSession({ model: "gpt-5.4" });
    const reply3C = await client.prompt(sid3C, "测试 web_search 降级", {
      memoryTools: {
        definitions: toOpenAiMemoryFunctionTools(),
        dispatch: (name, args) => bridge.dispatchToolCall(token, name, args),
      },
    });
    assert.equal(reqs3C.length, 3, "Expected web_search -> web_search_preview -> function-tools-only fallback");
    assert.equal(reply3C.text, "降级后仍保留全部函数工具");
    // Round 2 (web_search_preview) MUST preserve all 6 function tools
    const r2Fns = new Set((reqs3C[1].tools || []).filter((t) => t.type === "function").map((t) => t.name));
    assert.ok(r2Fns.has("memory_query_person") && r2Fns.has("generate_image"), "web_search_preview fallback dropped function tools");
    // Round 3 (no web_search) MUST still preserve all 6 function tools!
    const r3Fns = new Set((reqs3C[2].tools || []).filter((t) => t.type === "function").map((t) => t.name));
    assert.equal(r3Fns.size, 6, `Function-only fallback should preserve all 6 function tools, got ${[...r3Fns]}`);

    // Tight regex check: generic "tool" error WITHOUT "web_search" MUST NOT trigger web_search fallback!
    const reqs3CTight = [];
    handler = (_req, res, body) => {
      reqs3CTight.push(body);
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid schema for tool memory_query_person" } }));
    };
    const sid3CTight = await client.createSession({ model: "gpt-5.4" });
    await assert.rejects(
      () => client.prompt(sid3CTight, "测试紧缩正则", {
        memoryTools: {
          definitions: toOpenAiMemoryFunctionTools(),
          dispatch: (name, args) => bridge.dispatchToolCall(token, name, args),
        },
      }),
      /Invalid schema for tool/,
    );
    assert.equal(reqs3CTight.length, 1, "Generic 'tool' 400 error MUST NOT trigger web_search fallback retry");

    await bridge.close();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ---------------------------------------------------------------------------
// 4. GPT-P0-4 (mediaBypass guard) + GPT-P1-3 ([STICKERS 候选] in onDemandMemory) + GPT-P1-2 ([NOW] tail)
// ---------------------------------------------------------------------------
test("4. ACP mediaBypass detached + onDemandMemory preserves [STICKERS 候选] & tail [NOW]", async () => {
  const gatewaySrc = fs.readFileSync(path.join(WORK_ROOT, "sidecars", "gateway", "gateway.mjs"), "utf8");
  assert.ok(
    !gatewaySrc.includes("shouldUseMediaBypass("),
    "gateway.mjs MUST detach retired ACP shouldUseMediaBypass",
  );

  // Add one synthetic stolen sticker into isolated TEMP_DATA_DIR so pickStickerCandidatesForPrompt returns it
  const { addStickerFromBuffer, summarizeCustomStickerTags } = await import("../shared/stickers.mjs");
  // Minimal valid 1x1 PNG buffer (68 bytes -> skipSizeCheck: true)
  const png1x1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    "base64",
  );
  const stRes = await addStickerFromBuffer(png1x1, {
    name: "开心猫猫",
    tags: ["开心", "哈哈"],
    from: "chat",
    sourceChat: GROUP_KEY,
    skipSizeCheck: true,
  });
  assert.equal(stRes.ok, true, "addStickerFromBuffer should succeed");

  // Verify 8092 sticker summary bug fix: total MUST be a number (NOT undefined!)
  const summary = summarizeCustomStickerTags();
  assert.equal(typeof summary.total, "number", "summarizeCustomStickerTags().total must be a number (not undefined)");
  assert.equal(summary.total, summary.totalStickers);
  assert.ok(summary.total >= 1);

  const { createContextPromptBuilder } = await import("../sidecars/gateway/lib/context-prompt.mjs");
  const builder = createContextPromptBuilder({
    getSelfId: () => BOT_QQ,
    isAcpBackend: () => true,
    resolveContextBudgets: () => ({ maxRecentContextLines: 5, maxMsgChars: 200, maxDirectMsgChars: 400 }),
    getGroupName: () => "测试群",
    loadGroupOpeningInstructions: () => "",
    resolveChatSessionKey: (k) => k,
    getChatSession: () => null,
    normalizeImageMeta: () => [],
    stripReplyImages: (t) => t,
    downloadMedia: async () => "",
    getImageInfo: async () => null,
    getRecordInfo: async () => null,
    getForwardMessage: async () => null,
    log: () => {},
  });

  const built = await builder.buildBridgePrompt({
    chatKey: GROUP_KEY,
    targetType: "group",
    targetId: GROUP_ID,
    isOwner: false,
    ownerQQ: OWNER_QQ,
    botName: "哈基米GPT",
    items: [
      {
        logId: 1,
        senderId: TARGET_USER_QQ,
        senderName: "小明",
        text: "哈哈今天真开心",
        messageId: "m200",
        mentionedBot: true,
        directTrigger: true,
      },
    ],
    includePersona: true,
    persona: { id: "default", name: "测试人设", body: "你是一个友好助手" },
    convId: "oai_test_1",
    memoryToolsAttached: true,
    layer2TurnId: "l2_turn_1",
  });

  assert.ok(built.text.includes("[STICKERS 候选]"), "onDemandMemory early return MUST preserve [STICKERS 候选] (GPT-P1-3)");
  assert.ok(!built.text.includes("[MEMORY_TOOLS]"), "OpenAI user turn MUST NOT duplicate [MEMORY_TOOLS] (already in cached developer instructions, GPT-P1-2)");
  const nowIdx = built.text.lastIndexOf("[NOW]");
  const stickerIdx = built.text.lastIndexOf("[STICKERS 候选]");
  assert.ok(nowIdx > 0 && nowIdx > stickerIdx, "OpenAI dynamic [NOW] MUST stay at turn tail after [STICKERS 候选] for Prompt Cache hit rate (GPT-P1-2)");
});

// ---------------------------------------------------------------------------
// 5. GPT-P0-3 (replay_start/replay_target/speakerHeader) + rotation-memory S3-P0-3 (.finally)
// ---------------------------------------------------------------------------
test("5. conversation-context replay_start/replay_target/speakerHeader & rotation-memory S3-P0-3 .finally", async () => {
  const convCtx = await import("../shared/conversation-context.mjs");
  const rotMem = await import("../shared/rotation-memory.mjs");
  const memoryMod = await import("../shared/memory.mjs");
  const { loadConfig } = await import("../shared/config.mjs");

  assert.equal(convCtx.RESPONSE_IDLE_MS, 30 * 60 * 1000, "RESPONSE_IDLE_MS must remain 30 minutes");

  // Seed several turns in chat_log
  const chatKey = `group:${GROUP_ID}`;
  for (let i = 1; i <= 6; i++) {
    memoryMod.appendChatLog({
      chatKey,
      senderId: i % 2 === 1 ? TARGET_USER_QQ : BOT_QQ,
      senderName: i % 2 === 1 ? "小明" : "哈基米GPT",
      text: `第 ${i} 条对话内容，聊流体力学和实验室进度`,
      messageId: `rm_${i}`,
      isBot: i % 2 === 0,
      botId: BOT_QQ,
    });
  }

  const bounds = convCtx.replayBounds({ workingMemoryTurns: 10, workingMemoryBatchEnabled: true });
  assert.deepEqual(bounds, { target: 10, low: 8, high: 12 }, "replayBounds(10, true) must preserve batch bounds");

  const cfg = loadConfig();
  const db = memoryMod.getDb();
  const built = convCtx.getConversationContext(db, {
    chatKey,
    items: [],
    cfg: { ...cfg, workingMemoryTurns: 5, workingMemoryBatchEnabled: true },
    selfId: BOT_QQ,
  });
  assert.ok(Array.isArray(built.history) && built.history.length > 0, "getConversationContext must build replay history");

  // Verify chat_context persisted replay_start / replay_target
  const row = db.prepare("SELECT replay_start, replay_target FROM chat_context WHERE bot_id=? AND chat_key=?").get(BOT_QQ, chatKey);
  assert.ok(row && Number(row.replay_start) > 0, "chat_context must persist replay_start");
  assert.equal(Number(row.replay_target), 5, "chat_context must persist replay_target");

  // Verify speakerHeader export works cleanly (full header on first appearance, compact QQ on repeat)
  const names = new Map();
  const hdr1 = convCtx.speakerHeader(names, TARGET_USER_QQ, "小明");
  const hdr2 = convCtx.speakerHeader(names, TARGET_USER_QQ, "小明");
  assert.equal(hdr1, `小明(${TARGET_USER_QQ}): `);
  assert.equal(hdr2, `(${TARGET_USER_QQ}): `);

  // Verify rotation-memory preserves speakerHeader & cold AND S3-P0-3 (.finally releases extracting after throw)
  const rotConvId = "oai_rot_test_1";
  const upserted = memoryMod.upsertChatSession(chatKey, rotConvId, "default", 3);
  assert.equal(upserted, true, "upsertChatSession should succeed");
  const existingSess = memoryMod.getChatSession(chatKey);
  assert.ok(existingSess && existingSess.conversationId === rotConvId && existingSess.turnCount === 3, `Unexpected session: ${JSON.stringify(existingSess)}`);
  let callCount = 0;
  const fakeClient = {
    async prompt(_sid, _text, opts) {
      callCount += 1;
      // Verify rotation.build(prefix) executes cleanly (exercises cold + speakerHeader)
      const builtRot = opts?.rotation?.build?.([]);
      assert.ok(builtRot && typeof builtRot.text === "string" && builtRot.text.includes("小明"), "rotation.build should include speakerHeader transcript");
      if (callCount === 1) throw new Error("synthetic_rotation_boom");
      return { text: JSON.stringify({ facts: [] }) };
    },
  };
  const firstRes = await rotMem.flushRotationMemory({
    chatKey,
    existing: existingSess,
    cfg: { ...cfg, paused: false, dryRun: false, memoryDistillEnabled: true },
    reason: "group_idle_30m",
    client: fakeClient,
    model: "gpt-5.4-mini",
    openai: true,
  });
  assert.equal(firstRes?.skipped, "failed", "First rotation call should catch provider error cleanly");

  // A second call must NOT be stuck behind ongoing/extracting lock!
  const secondRes = await rotMem.flushRotationMemory({
    chatKey,
    existing: existingSess,
    cfg: { ...cfg, paused: false, dryRun: false, memoryDistillEnabled: true },
    reason: "group_idle_30m",
    client: fakeClient,
    model: "gpt-5.4-mini",
    openai: true,
  });
  assert.notEqual(secondRes?.skipped, "busy", "S3-P0-3: lock MUST be released in finally after throw");
  assert.equal(callCount, 2, "Second rotation extraction must actually execute after first failure");
});

// ---------------------------------------------------------------------------
// 6. OpenAI cloud fact auditor (memoryAuditMode='cloud') + vectorless weekly audit end-to-end
// ---------------------------------------------------------------------------
test("6. OpenAI cloud fact auditor & weeklyAuditCandidateMode='vectorless' work end-to-end on synthetic SQLite", async () => {
  const { saveConfig, loadConfig } = await import("../shared/config.mjs");
  const { OpenAiResponsesClient } = await import("../shared/openai-client.mjs");
  const { createScheduledTasks } = await import("../sidecars/gateway/lib/tasks.mjs");
  const { createWeeklyMemoryAuditor } = await import("../sidecars/gateway/lib/weekly-audit.mjs");
  const memoryMod = await import("../shared/memory.mjs");

  const apiRequests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      apiRequests.push(body);
      const promptStr = JSON.stringify(body.input || "");
      res.writeHead(200, { "Content-Type": "application/json" });
      if (promptStr.includes("向量预筛批次") || promptStr.includes("supersedeIds")) {
        // Weekly audit mock response: supersede the junk/older duplicate memory row IDs (#<id> [<scope>])
        const idMatches = [...new Set([...promptStr.matchAll(/#(\d+)\s+\[(?:group|private|global|user):/g)].map((m) => Number(m[1])))];
        const supersedeIds = idMatches.length >= 2 ? [Math.min(...idMatches)] : idMatches.slice(0, 1);
        res.end(JSON.stringify({
          id: "resp_weekly_vl",
          model: body.model || "gpt-5.4-mini",
          output: [{
            type: "message",
            content: [{
              type: "output_text",
              text: JSON.stringify({
                supersedeIds,
                updates: [],
                permanentSuggestions: [],
              }),
            }],
          }],
          usage: { input_tokens: 400, output_tokens: 40, total_tokens: 440 },
        }));
      } else {
        // Cloud fact auditor mock response (exact batch decision envelope)
        res.end(JSON.stringify({
          id: "resp_audit_cloud",
          model: body.model || "gpt-5.4-mini",
          output: [{
            type: "message",
            content: [{
              type: "output_text",
              text: JSON.stringify({
                decisions: [
                  { id: "c1", decision: "approve", reason: "explicit_speaker_statement" },
                ],
              }),
            }],
          }],
          usage: { input_tokens: 250, output_tokens: 30, total_tokens: 280 },
        }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const mockBaseUrl = `http://127.0.0.1:${port}/v1`;

  try {
    const cfg = saveConfig({
      ...loadConfig(),
      botQQ: BOT_QQ,
      ownerQQ: OWNER_QQ,
      agentBackend: "openai",
      openaiBaseUrl: mockBaseUrl,
      openaiModel: "gpt-5.4",
      openaiFastModel: "gpt-5.4-mini",
      memoryAuditMode: "cloud",
      weeklyAuditCandidateMode: "vectorless",
      dryRun: false,
      paused: false,
    });

    const client = new OpenAiResponsesClient();
    let agyCleanInvoked = false;
    const tasks = createScheduledTasks({
      execFileAsync: async () => { agyCleanInvoked = true; return { stdout: "" }; },
      resolveAgyBinary: () => "agy",
      getSelfId: () => BOT_QQ,
      isAcpBackend: () => true,
      getAcpClient: () => client,
      cleanupOldConversation: (id) => client.closeSession(id),
      log: () => {},
    });

    // Guard check: ACP-only agy conversations clean MUST NOT run on OpenAI backend
    tasks.checkWeeklyChatLogClearTick();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(agyCleanInvoked, false, "checkWeeklyAgyConversationClean must skip on OpenAI backend");

    // 6A: Cloud fact auditor via OpenAI fast model
    const auditor = tasks.buildFactAuditorForConfig(cfg);
    assert.ok(auditor && typeof auditor.auditWriteFacts === "function", "buildFactAuditorForConfig must return an active auditor in cloud mode");
    const auditResult = await auditor.auditWriteFacts({
      botId: BOT_QQ,
      scope: GROUP_KEY,
      speakerQQ: TARGET_USER_QQ,
      aboutQQ: TARGET_USER_QQ,
      utterance: "我周末一般都去图书馆复习流体力学",
      speakerName: "小明",
      claims: [
        { candidateId: "c1", claim: "小明周末通常去图书馆复习流体力学" },
      ],
    });
    assert.ok(auditResult?.decisions?.length === 1, `Expected 1 decision: ${JSON.stringify(auditResult)}`);
    assert.equal(auditResult.decisions[0].decision, "approve", `Cloud fact auditor should approve verified fact: ${JSON.stringify(auditResult)}`);
    assert.equal(apiRequests.length, 1, "Cloud fact auditor must issue 1 OpenAI Responses API request");
    assert.equal(apiRequests[0].model, "gpt-5.4-mini", "Cloud fact auditor must use openaiFastModel");

    // 6B: Vectorless weekly audit end-to-end on synthetic duplicate + placeholder memories (>=20 active rows threshold)
    const db = memoryMod.getDb();
    const now = Date.now();
    const insMem = db.prepare(
      "INSERT INTO memories (bot_id, scope, memory_scope, subject, about_qq, speaker_qq, content, source, status, importance, created_at, last_accessed_at, said_at, tier, obsolete) VALUES (?, ?, 'person', ?, ?, ?, ?, 'distill', 'fact', ?, ?, ?, ?, ?, 0)",
    );
    for (let i = 1; i <= 18; i++) {
      insMem.run(BOT_QQ, GROUP_KEY, `群友${i}`, String(500000 + i), String(500000 + i), `群友${i}在项目第${i}阶段负责独立模块测试`, 3, now - (i + 10) * 3600_000, now - (i + 10) * 3600_000, now - (i + 10) * 3600_000, 2);
    }
    const dup1 = insMem.run(BOT_QQ, GROUP_KEY, "小红", "400001", "400001", "小红最喜欢吃抹茶冰淇淋", 3, now - 7200_000, now - 7200_000, now - 7200_000, 2).lastInsertRowid;
    const dup2 = insMem.run(BOT_QQ, GROUP_KEY, "小红", "400001", "400001", "小红最喜欢吃抹茶冰淇淋", 3, now - 3600_000, now - 3600_000, now - 3600_000, 2).lastInsertRowid;
    const junkId = insMem.run(BOT_QQ, GROUP_KEY, "小红", "400001", "400001", "待补充", 1, now - 5000_000, now - 5000_000, now - 5000_000, 1).lastInsertRowid;

    let quotaProbeCalled = false;
    const weeklyAuditor = createWeeklyMemoryAuditor({
      isAcpBackend: () => true,
      getAcpClient: () => client,
      cleanupOldConversation: (id) => client.closeSession(id),
      reports: {
        queryQuotaSnapshot: async () => { quotaProbeCalled = true; return { raw: "" }; },
      },
      log: () => {},
    });

    // Guard check: checkWeeklyMemoryAuditTick MUST skip Gemini quota probe on OpenAI backend
    await weeklyAuditor.checkWeeklyMemoryAuditTick();
    assert.equal(quotaProbeCalled, false, "checkWeeklyMemoryAuditTick MUST skip Gemini quota probe when isOpenAiBackend");

    // Run vectorless audit manually
    const reqsBeforeWeekly = apiRequests.length;
    const auditRes = await weeklyAuditor.runAuditNow({ ...cfg, dryRun: true }, { force: true });
    assert.equal(auditRes.ok, true, `runAuditNow(vectorless) failed: ${JSON.stringify(auditRes)}`);
    assert.equal(auditRes.candidateMode, "vectorless");
    assert.ok(auditRes.candidates >= 2, `Expected >=2 vectorless candidates (dups + junk), got ${auditRes.candidates}`);
    assert.ok(apiRequests.length > reqsBeforeWeekly, "Vectorless weekly audit must call OpenAI Responses API");
    assert.equal(apiRequests[apiRequests.length - 1].model, "gpt-5.4-mini", "Weekly audit must use openaiFastModel");
    assert.ok(auditRes.superseded >= 1, `Expected >=1 superseded memory, got ${JSON.stringify(auditRes)}`);

    const junkRow = db.prepare("SELECT obsolete FROM memories WHERE id=?").get(junkId);
    const dup1Row = db.prepare("SELECT obsolete FROM memories WHERE id=?").get(dup1);
    const dup2Row = db.prepare("SELECT obsolete FROM memories WHERE id=?").get(dup2);
    assert.ok(
      Number(junkRow?.obsolete) === 1 || Number(dup1Row?.obsolete) === 1 || Number(dup2Row?.obsolete) === 1,
      "At least one duplicate/junk memory must be marked obsolete after vectorless weekly audit",
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ---------------------------------------------------------------------------
// 7. Round 19-20 + Final Carbon High fixes: R19-2 token isolation, P0-1 group-public local inline commit, R20-1/R20-2
// ---------------------------------------------------------------------------
test("7. R19-2 empty-bot token isolation, P0-1 group-public local inline commit, R20-1/R20-2 guards", async () => {
  const { saveConfig, loadConfig } = await import("../shared/config.mjs");
  const memoryMod = await import("../shared/memory.mjs");
  const { drainPendingInlineMemories } = await import("../shared/outbound.mjs");
  const { runBackgroundPrompt } = await import("../sidecars/gateway/lib/background-usage.mjs");
  const { encodeCoveredRelations } = await import("../sidecars/gateway/lib/weekly-audit-vectorless.mjs");

  const db = memoryMod.getDb();
  const prevCfg = loadConfig();

  // --- 7A: R19-2 empty-bot fail-closed token isolation ---
  const now = Date.now();
  db.prepare(
    "INSERT INTO token_usage (bot_id, ts, chat_key, source, model, backend, input_tokens, output_tokens, total_tokens) VALUES ('', ?, ?, 'chat', 'gpt-5.4', 'openai', 500, 100, 600)",
  ).run(now, GROUP_KEY);

  try {
    saveConfig({ ...prevCfg, botQQ: "" });
    assert.equal(memoryMod.getActiveBotId(db), "", "botQQ='' should unbind active bot");
    assert.equal(memoryMod.getLastTokenUsage(GROUP_KEY), null, "R19-2: getLastTokenUsage must fail closed when !bot");

    const emptyStats = memoryMod.getTokenUsageStats({ rangeHours: 24 });
    assert.equal(emptyStats.summary.totalTokens, 0, "R19-2: getTokenUsageStats must not mix accounts when !bot");
    assert.ok(emptyStats.legacyUnattributed.calls >= 1, "R19-2: legacyUnattributed must still surface bot_id='' counts");

    const emptyCost = memoryMod.getEstimatedCostSince(0);
    assert.deepEqual(emptyCost, { costUsd: 0, calls: 0 }, "R19-2: getEstimatedCostSince must fail closed when !bot");

    const noOpClear = memoryMod.clearTokenUsage({ chatKey: GROUP_KEY });
    assert.equal(noOpClear.deleted, 0, "R19-2: clearTokenUsage() without allAccounts/includeLegacy must be a strict no-op when !bot");

    // Clean up our synthetic legacy test row explicitly via includeLegacy: true
    const legacyClear = memoryMod.clearTokenUsage({ chatKey: GROUP_KEY, includeLegacy: true });
    assert.ok(legacyClear.deleted >= 1, "R19-2: clearTokenUsage({ includeLegacy: true }) should clear legacy rows only");
  } finally {
    saveConfig({ ...loadConfig(), botQQ: BOT_QQ, memoryAuditMode: "local" });
  }

  // --- 7B: V5 group-public inline memory requires cloud factAuditor approval (defers when unknown, commits when approved) ---
  const { createFactAuditor } = await import("../shared/memcore/fact-auditor.mjs");
  const logId = memoryMod.appendChatLog({
    chatKey: GROUP_KEY,
    senderId: TARGET_USER_QQ,
    senderName: "小明",
    text: "群里周六晚上八点一起联机开黑打游戏",
    messageId: "p01_msg_1",
    isBot: false,
    botId: BOT_QQ,
  });
  const enq = memoryMod.enqueuePendingInlineMemory({
    scope: GROUP_KEY,
    subject: "群公共",
    aboutQQ: "",
    aboutName: "",
    speakerQQ: TARGET_USER_QQ,
    memoryScope: "group",
    content: "群里周六晚上八点一起联机开黑打游戏",
    importance: 3,
    tier: 2,
    evidenceText: "群里周六晚上八点一起联机开黑打游戏",
    sourceLogId: logId,
    forgetVersion: String(memoryMod.getForgetVersion()),
    botId: BOT_QQ,
  });
  assert.equal(enq.ok, true, `enqueuePendingInlineMemory failed: ${JSON.stringify(enq)}`);

  const unknownAuditor = createFactAuditor({ mode: "cloud", useProvider: false, cloudAuditFn: async () => null });
  const deferredRes = await drainPendingInlineMemories({
    cfg: { ...loadConfig(), memoryAuditMode: "cloud" },
    factAuditor: unknownAuditor,
  });
  assert.equal(deferredRes.deferred, 1, `V5: group-public inline row must defer when cloud audit is unknown, got ${JSON.stringify(deferredRes)}`);

  let cloudAuditorCalled = false;
  const approveAuditor = createFactAuditor({
    mode: "cloud",
    useProvider: false,
    cloudAuditFn: async (prompt) => {
      cloudAuditorCalled = true;
      const ids = [...String(prompt || "").matchAll(/^- (c\d+)\b/gm)].map((m) => m[1]);
      return { decisions: (ids.length ? ids : ["c1"]).map((id) => ({ id, decision: "approve", reason: "ok" })) };
    },
  });
  const drainRes = await drainPendingInlineMemories({
    cfg: { ...loadConfig(), memoryAuditMode: "cloud" },
    factAuditor: approveAuditor,
  });
  assert.equal(cloudAuditorCalled, true, "V5: cloud factAuditor must be called for group-public row");
  assert.equal(drainRes.saved, 1, `V5: expected group-public inline row committed after cloud approval, got ${JSON.stringify(drainRes)}`);
  const committed = db.prepare(
    "SELECT id, memory_scope, content FROM memories WHERE bot_id=? AND scope=? AND memory_scope='group' AND content LIKE '%联机开黑%' AND obsolete=0",
  ).get(BOT_QQ, GROUP_KEY);
  assert.ok(committed, "V5: group-public inline memory must be committed into memories table");

  // --- 7C: R20-1 lossless interval encoder & R20-2 markUnsentError on createSession failure ---
  assert.equal(typeof encodeCoveredRelations, "function", "R20-1: encodeCoveredRelations must be exported");
  const fakeClient = {
    closed: false,
    async createSession() { throw new Error("boom_before_prompt"); },
  };
  await assert.rejects(
    () => runBackgroundPrompt(fakeClient, async () => ({ text: "unreachable" }), { sessionOptions: { model: "gpt-5.4-mini" } }),
    (err) => err?.message === "boom_before_prompt" && err?.requestSent === false,
    "R20-2: createSession failure must be marked requestSent: false",
  );
});

test("8. Retired Plan B local-verifier/embedding/ACP modules removed, and OpenAI status:incomplete fails closed as truncated", async () => {
  const { loadConfig, saveConfig } = await import("../shared/config.mjs");
  const localVec = await import("../shared/local-vector.mjs");
  const { OpenAiResponsesClient } = await import("../shared/openai-client.mjs");
  const { createScheduledTasks } = await import("../sidecars/gateway/lib/tasks.mjs");

  const orig = loadConfig();
  let server;
  try {
    saveConfig({ ...orig, botQQ: BOT_QQ, memoryAuditMode: "cloud" });
    for (const retiredRel of [
      "shared/acp-client.mjs",
      "shared/group-wiki.mjs",
      "shared/wiki-relevance.mjs",
      "shared/recall-index.mjs",
      "shared/memcore/capabilities.mjs",
      "shared/memcore/verifier.mjs",
      "shared/memcore/retriever.mjs",
      "shared/memcore/reranker.mjs",
    ]) {
      assert.equal(fs.existsSync(path.join(WORK_ROOT, retiredRel)), false, `Retired Plan B file must be deleted: ${retiredRel}`);
    }
    assert.equal(localVec.getLocalVectorStatus, undefined, "Plan B: local-vector.mjs must not export retired getLocalVectorStatus");
    assert.equal(localVec.embedLocalText, undefined, "Plan B: local-vector.mjs must not export retired embedLocalText");

    // Verify OpenAI status: "incomplete" sets truncated: true and fact-auditor fails closed (decision: "unknown")!
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: "resp_incomplete_1",
          model: "gpt-5.4-mini",
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify({ decisions: [{ id: "c1", decision: "approve", reason: "partial" }] }) }] }],
          usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
        }));
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    const cfgInc = {
      ...orig,
      botQQ: BOT_QQ,
      agentBackend: "openai",
      openaiBaseUrl: `http://127.0.0.1:${port}/v1`,
      openaiApiKey: "sk-test-incomplete",
      openaiFastModel: "gpt-5.4-mini",
      openaiModel: "gpt-5.4-mini",
      memoryAuditMode: "cloud",
      memoryEmbeddingSyncEnabled: false,
    };
    saveConfig(cfgInc);
    const client = new OpenAiResponsesClient({ log: () => {} });
    const sid = await client.createSession({ model: "gpt-5.4-mini", isBackground: true });
    const directReply = await client.prompt(sid, "check", { model: "gpt-5.4-mini", isBackground: true });
    assert.equal(directReply.truncated, true, "OpenAI status:incomplete MUST set truncated: true");
    assert.equal(directReply.requestSent, true);

    const tasks = createScheduledTasks({
      getOpenAiClient: () => client,
      cleanupOldConversation: async () => {},
      getSelfId: () => BOT_QQ,
      log: () => {},
    });
    const aud = tasks.buildFactAuditorForConfig(cfgInc);
    const res = await aud.auditWriteFacts({ utterance: "我喜欢打网球", claims: ["喜欢打网球"] });
    assert.equal(res.decisions[0].decision, "unknown", "Incomplete OpenAI response MUST fail closed (unknown), NEVER approve");
  } finally {
    if (server) await new Promise((r) => server.close(r));
    saveConfig(orig);
  }
});

// ---------------------------------------------------------------------------
// 9. v5 _meta memory trace pipeline, 100% privacy erasure, cross-session [OTHER_GROUPS] removal & GPT cleanup guards
// ---------------------------------------------------------------------------
test("9. v5 memoryToolBridge _meta trace, recordMemoryTrace, 100% privacy erasure (forgetMemoriesByQuery / setNoMemoryUser / forgetPerson / recall), and [OTHER_GROUPS] removal", async () => {
  const { loadConfig, saveConfig } = await import("../shared/config.mjs");
  const memoryMod = await import("../shared/memory.mjs");
  const { createMemoryToolBridge } = await import("../sidecars/gateway/lib/memory-tool-bridge.mjs");
  const { createContextPromptBuilder } = await import("../sidecars/gateway/lib/context-prompt.mjs");
  const { evaluateSessionRotation } = await import("../sidecars/gateway/lib/session-rotation.mjs");

  const origCfg = loadConfig();
  saveConfig({
    ...origCfg,
    botQQ: BOT_QQ,
    ownerQQ: OWNER_QQ,
    allowedGroups: [GROUP_ID],
    crossSessionEnabled: true,
    memoryOnDemandTools: true,
  });

  try {
    memoryMod.clearRecallLogs();
    const db = memoryMod.getDb();

    const USER_A = "701001001";
    const USER_B = "701001002";
    const USER_C = "701001003";
    const OWNER_DM_KEY = `private:${OWNER_QQ}`;

    // Seed profiles, memories, and chat_logs for USER_A, USER_B, USER_C in GROUP_KEY
    db.prepare(
      "INSERT OR REPLACE INTO user_profiles (bot_id, user_id, nickname, impression, wiki_card, wiki_updated_at, wiki_sources_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(BOT_QQ, USER_A, "阿泽", "研究量子光学的同学", "阿泽正在攻读量子光学博士，周五下午组会汇报激光器标定。", Date.now(), "[]", Date.now());
    db.prepare(
      "INSERT OR REPLACE INTO user_profiles (bot_id, user_id, nickname, impression, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run(BOT_QQ, USER_B, "白露", "喜欢古典吉他", Date.now());
    db.prepare(
      "INSERT OR REPLACE INTO user_profiles (bot_id, user_id, nickname, impression, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run(BOT_QQ, USER_C, "橙子", "周末去露营", Date.now());

    const memA = memoryMod.saveMemory({
      scope: GROUP_KEY,
      subject: "阿泽",
      aboutQQ: USER_A,
      speakerQQ: USER_A,
      content: "阿泽周五下午组会汇报飞秒激光器标定实验",
      source: "distill",
      importance: 4,
      tier: 3,
      botId: BOT_QQ,
    });
    assert.ok(memA?.id > 0, "Expected saved memory ID for USER_A");
    db.prepare("UPDATE user_profiles SET wiki_sources_json=? WHERE bot_id=? AND user_id=?")
      .run(JSON.stringify([{ id: memA.id }]), BOT_QQ, USER_A);

    const logA = memoryMod.appendChatLog({
      chatKey: GROUP_KEY,
      senderId: USER_A,
      senderName: "阿泽",
      text: "我周五下午三点组会要讲飞秒激光器标定",
      messageId: "trace_msg_a1",
      isBot: false,
      botId: BOT_QQ,
    });
    const memB = memoryMod.saveMemory({
      scope: GROUP_KEY,
      subject: "白露",
      aboutQQ: USER_B,
      speakerQQ: USER_B,
      content: "白露在练习阿尔罕布拉宫的回忆轮指曲目",
      source: "distill",
      importance: 3,
      tier: 2,
      botId: BOT_QQ,
    });
    const logB = memoryMod.appendChatLog({
      chatKey: GROUP_KEY,
      senderId: USER_B,
      senderName: "白露",
      text: "今晚继续练阿尔罕布拉宫的回忆轮指",
      messageId: "trace_msg_b1",
      isBot: false,
      botId: BOT_QQ,
    });
    const memC = memoryMod.saveMemory({
      scope: GROUP_KEY,
      subject: "橙子",
      aboutQQ: USER_C,
      speakerQQ: USER_C,
      content: "橙子买了一顶千岛湖星空露营帐篷",
      source: "distill",
      importance: 3,
      tier: 2,
      botId: BOT_QQ,
    });
    const logC = memoryMod.appendChatLog({
      chatKey: GROUP_KEY,
      senderId: USER_C,
      senderName: "橙子",
      text: "下周带新买的千岛湖星空露营帐篷去湖边",
      messageId: "trace_msg_c1",
      isBot: false,
      botId: BOT_QQ,
    });
    assert.ok(logA > 0 && logB > 0 && logC > 0 && memB?.id > 0 && memC?.id > 0);

    // 9A: Verify [OTHER_GROUPS] runtime injection is removed in owner private DM, while owner v5 tool cross-group lookup STILL works!
    memoryMod.recordBotGroupReply({
      chatKey: GROUP_KEY,
      sourceIds: [USER_A],
      logId: logA,
      messageId: "bot_rep_a1",
      persona: "default",
      body: "阿泽飞秒激光器标定加油！",
    });
    const builder = createContextPromptBuilder({
      getSelfId: () => BOT_QQ,
      isAcpBackend: () => true,
      resolveContextBudgets: () => ({ maxRecentContextLines: 5, maxMsgChars: 200, maxDirectMsgChars: 400 }),
      isValidNameMention: () => false,
      convSeenLogIds: new Map(),
      convSeenMemIds: new Map(),
      convSeenProfiles: new Map(),
      convSeenExtras: new Map(),
      restartNotifiedChats: new Set([OWNER_DM_KEY]),
      GATEWAY_STARTED_TIME_STR: "2027-01-02 10:00",
      MAX_RECENT_CONTEXT_LINES: 5,
      MAX_MSG_CHARS: 200,
      OWNER_MSG_CHARS: 400,
    });
    const ownerBuiltV5 = await builder.buildBridgePrompt({
      chatKey: OWNER_DM_KEY,
      targetType: "private",
      targetId: OWNER_QQ,
      isOwner: true,
      ownerQQ: OWNER_QQ,
      botName: "哈基米GPT",
      items: [{ logId: 9999, senderId: OWNER_QQ, senderName: "老大", text: "阿泽最近在群里聊飞秒激光器标定了吗？", messageId: "om_1", directTrigger: true }],
      includePersona: true,
      persona: { id: "default", name: "测试", body: "友好自然" },
      convId: "oai_owner_dm_1",
      memoryToolsAttached: true,
    });
    assert.ok(!ownerBuiltV5.text.includes("[OTHER_GROUPS]"), "Owner DM prompt (v5 on-demand) MUST NOT inject [OTHER_GROUPS]");

    const ownerBuiltFallback = await builder.buildBridgePrompt({
      chatKey: OWNER_DM_KEY,
      targetType: "private",
      targetId: OWNER_QQ,
      isOwner: true,
      ownerQQ: OWNER_QQ,
      botName: "哈基米GPT",
      items: [{ logId: 10000, senderId: OWNER_QQ, senderName: "老大", text: "阿泽最近在群里聊飞秒激光器标定了吗？", messageId: "om_2", directTrigger: true }],
      includePersona: true,
      persona: { id: "default", name: "测试", body: "友好自然" },
      convId: "oai_owner_dm_2",
      memoryToolsAttached: false,
    });
    assert.ok(!ownerBuiltFallback.text.includes("[OTHER_GROUPS]"), "Owner DM prompt (non-tool fallback) MUST NOT inject [OTHER_GROUPS]");

    // 9B: In-process memoryToolBridge generates v5 _meta traces (live + cacheHit + duplicate limit) & owner cross-group permission works
    const bridge = createMemoryToolBridge();
    const ownerToken = bridge.getOrCreateSessionToken(OWNER_DM_KEY);
    const callbackTraces = [];
    const turn = bridge.beginTurn({
      chatKey: OWNER_DM_KEY,
      botId: BOT_QQ,
      requesterId: OWNER_QQ,
      requesterIds: [OWNER_QQ],
      isOwner: true,
      ownerQQ: OWNER_QQ,
      maxCalls: 6,
      onToolCallLog: (tr) => callbackTraces.push(tr),
    });

    // Owner private DM queries group member USER_A by nickname ("阿泽") -> cross-group allowedScopes works!
    const resPerson1 = bridge.dispatchToolCall(ownerToken, "memory_query_person", { personRef: "阿泽", purpose: "intro" });
    assert.equal(resPerson1.status, 200);
    assert.equal(resPerson1.body.ok, true);
    assert.equal(resPerson1.body.person?.userId, USER_A, "Owner DM v5 tool MUST retain cross-group lookup permission for allowedGroups");

    // Identical 2nd call -> cacheHit: true, elapsedMs: 0
    const resPerson2 = bridge.dispatchToolCall(ownerToken, "memory_query_person", { personRef: "阿泽", purpose: "intro" });
    assert.equal(resPerson2.body.ok, true);
    // Identical 3rd call -> exceeds MAX_DUPLICATE_REPEATS_PER_TURN=2 -> ok: false, reason: duplicate_tool_call_limit
    const resPerson3 = bridge.dispatchToolCall(ownerToken, "memory_query_person", { personRef: "阿泽", purpose: "intro" });
    assert.equal(resPerson3.body.ok, false);
    assert.equal(resPerson3.body.reason, "duplicate_tool_call_limit");

    // Query USER_B via memory_query_event & USER_C via memory_query_evidence
    const resEventB = bridge.dispatchToolCall(ownerToken, "memory_query_event", { topicTerms: ["阿尔罕布拉宫"], personRef: "白露" });
    assert.equal(resEventB.body.ok, true);
    const resEvidC = bridge.dispatchToolCall(ownerToken, "memory_query_evidence", { memoryIds: [memC.id], logIds: [logC] });
    assert.equal(resEvidC.body.ok, true);

    const turnTraces = turn.getTraceRecords();
    assert.equal(turnTraces.length, 5);
    assert.equal(callbackTraces.length, 5);
    assert.equal(turnTraces[0].meta._meta, true);
    assert.equal(turnTraces[0].meta.v, 5);
    assert.equal(turnTraces[0].meta.toolName, "memory_query_person");
    assert.equal(turnTraces[0].meta.cacheHit, false);
    assert.ok(turnTraces[0].shownIds.includes(memA.id), "shownIds must include positive integer memories.id / wikiSourceIds");
    assert.ok(!turnTraces[0].shownIds.includes(logA) || logA === memA.id, "shownIds must only contain memory IDs");
    assert.ok(turnTraces[0].meta.uids.includes(USER_A), "meta.uids must track resolved person QQ");
    assert.ok(turnTraces[0].meta.logIds.includes(logA), "meta.logIds must track returned chat_log IDs");
    assert.ok(turnTraces[0].previews.some((p) => p.kind === "wiki"), "previews must start with wiki category when wikiCard is present");

    assert.equal(turnTraces[1].meta.cacheHit, true);
    assert.equal(turnTraces[1].meta.elapsedMs, 0);
    assert.equal(turnTraces[2].meta.ok, false);
    assert.equal(turnTraces[2].meta.reason, "duplicate_tool_call_limit");
    turn.end();

    // Persist all traces + 1 silent undelivered trace + 1 layer2_cue trace via recordMemoryTrace
    for (const tr of turnTraces) {
      assert.equal(
        memoryMod.recordMemoryTrace({
          whereKey: tr.whereKey,
          query: tr.query,
          meta: { ...tr.meta, delivered: true },
          previews: tr.previews,
          shownIds: tr.shownIds,
          botId: tr.botId,
          at: tr.at,
        }),
        true,
      );
    }
    assert.equal(
      memoryMod.recordMemoryTrace({
        whereKey: GROUP_KEY,
        query: "极薄线索注入 (阿泽)",
        shownIds: [memA.id],
        botId: BOT_QQ,
        meta: {
          entryType: "layer2_cue",
          toolName: "layer2_cue",
          turnId: "l2_test_turn",
          seq: 1,
          args: { speakerId: USER_A, eventStage: "upcoming" },
          ok: true,
          delivered: true,
          counts: { memories: 1 },
          uids: [USER_A],
          scopes: [GROUP_KEY],
        },
        previews: [{ kind: "cue", id: memA.id, uid: USER_A, badge: "线索·upcoming", text: "近期事件: 飞秒激光器标定", sub: "2027-01-02" }],
      }),
      true,
    );

    const beforeErase = memoryMod.listRecallLogs(100);
    assert.equal(beforeErase.length, 6, "Should persist 5 tool traces + 1 layer2_cue trace");
    assert.ok(beforeErase.every((row) => row.hits?.[0]?._meta === true && row.hits[0].v === 5));

    // 9C: Message recall (purgeChatLogMessages) erases cross-room v5 trace citing recalled logId!
    const recallLogMsg = memoryMod.appendChatLog({
      chatKey: GROUP_KEY,
      senderId: OWNER_QQ,
      senderName: "老大",
      text: "临时撤回测试原话9911",
      messageId: "msg_to_recall_9911",
      isBot: false,
      botId: BOT_QQ,
    });
    memoryMod.recordMemoryTrace({
      whereKey: OWNER_DM_KEY,
      query: "核证撤回原话",
      botId: BOT_QQ,
      meta: {
        entryType: "tool",
        toolName: "memory_query_evidence",
        args: { logIds: [recallLogMsg] },
        ok: true,
        uids: [OWNER_QQ],
        logIds: [recallLogMsg],
        scopes: [GROUP_KEY, OWNER_DM_KEY],
      },
      previews: [{ kind: "log", logId: recallLogMsg, uid: OWNER_QQ, badge: `原话#${recallLogMsg}`, text: "临时撤回测试原话9911", sub: "" }],
    });
    assert.equal(memoryMod.listRecallLogs(100).length, 7);
    const purgedCnt = memoryMod.purgeChatLogMessages(GROUP_KEY, ["msg_to_recall_9911"]);
    assert.equal(purgedCnt, 1);
    assert.ok(
      !memoryMod.listRecallLogs(100).some((r) => r.hits?.some((h) => h.logId === recallLogMsg || (Array.isArray(h.logIds) && h.logIds.includes(recallLogMsg)))),
      "purgeChatLogMessages MUST erase cross-room v5 trace referencing recalled chat_log.id",
    );

    // 9D: forgetMemoriesByQuery 100% erases USER_C's keyword/evidence trace while leaving unrelated traces intact
    const forgetKwRes = memoryMod.forgetMemoriesByQuery("千岛湖星空露营帐篷");
    assert.equal(forgetKwRes.ok, true);
    const afterKwForget = memoryMod.listRecallLogs(100);
    assert.ok(
      !afterKwForget.some((r) => JSON.stringify(r).includes("千岛湖") || r.shownIds.includes(memC.id)),
      "forgetMemoriesByQuery MUST 100% erase matching v5 traces",
    );
    assert.ok(afterKwForget.some((r) => r.hits?.[0]?.uids?.includes(USER_A)), "Unrelated USER_A traces must survive USER_C keyword forget");

    // 9E: setNoMemoryUser(USER_B, true) 100% erases USER_B's traces
    const noMemRes = memoryMod.setNoMemoryUser(USER_B, true);
    assert.equal(noMemRes.ok, true);
    const afterNoMem = memoryMod.listRecallLogs(100);
    assert.ok(
      !afterNoMem.some((r) => JSON.stringify(r).includes(USER_B) || JSON.stringify(r).includes("阿尔罕布拉宫") || JSON.stringify(r).includes("白露")),
      "setNoMemoryUser(true) MUST 100% erase and hide all v5 traces involving USER_B",
    );
    const rawRemainingB = db.prepare("SELECT id, hits_json FROM memory_recall_log WHERE bot_id=?").all(BOT_QQ)
      .filter((r) => r.hits_json.includes(USER_B) || r.hits_json.includes("阿尔罕布拉宫"));
    assert.equal(rawRemainingB.length, 0, "setNoMemoryUser(true) MUST physically delete USER_B traces from memory_recall_log");

    // 9F: forgetPerson(USER_A) 100% erases ALL USER_A traces (including nickname-queried owner DM traces & layer2_cue!)
    const forgetPersonRes = memoryMod.forgetPerson(USER_A);
    assert.equal(forgetPersonRes.ok, true);
    const rawRemainingA = db.prepare("SELECT id, query, hits_json FROM memory_recall_log WHERE bot_id=?").all(BOT_QQ)
      .filter((r) => r.hits_json.includes(USER_A) || r.hits_json.includes("飞秒激光器") || r.query.includes("阿泽") || r.hits_json.includes("阿泽"));
    assert.equal(rawRemainingA.length, 0, `forgetPerson MUST 100% erase all v5 traces for USER_A, remaining: ${JSON.stringify(rawRemainingA)}`);

    // 9G: Verify GPT-specific cleanup invariants (.gitignore, dead files removed, session-rotation 30m only, openai-client instructions)
    const gitignore = fs.readFileSync(path.join(WORK_ROOT, ".gitignore"), "utf8");
    assert.ok(!gitignore.includes("start-gpt.sh") && !gitignore.includes("start-gpt-panel.sh"), ".gitignore MUST NOT ignore start-gpt*.sh");
    for (const deadRel of [
      "tools/bilictl.py",
      "tools/vendor/segno-1.6.6-py3-none-any.whl",
      "sidecars/gateway/sidecar.json",
      "sidecars/gateway/lib/weekly-audit-shadow.mjs",
      "shared/memory-group-isolation.mjs",
    ]) {
      assert.equal(fs.existsSync(path.join(WORK_ROOT, deadRel)), false, `Dead file should be deleted: ${deadRel}`);
    }
    const oaiClientSrc = fs.readFileSync(path.join(WORK_ROOT, "shared", "openai-client.mjs"), "utf8");
    assert.ok(oaiClientSrc.includes("按人设与已知记忆资料回复"), "openai-client.mjs must use updated rule 1 wording");
    assert.ok(oaiClientSrc.includes("多人用 `<mem:级别|QQ|内容>`"), "openai-client.mjs must include multi-speaker <mem:级别|QQ|内容> syntax");

    const rotUnder30m = evaluateSessionRotation({
      chatKey: GROUP_KEY,
      existing: { conversationId: "oai_sess_1", turnCount: 150 },
      isOwnerPrivate: false,
      idleMs: 25 * 60_000,
      lastCtxTokens: 120_000,
      personaChanged: false,
      useAcp: false,
      useOpenAi: true,
      cfg: loadConfig(),
    });
    assert.equal(rotUnder30m.shouldRotate, false, "OpenAI group session under 30m idle MUST NOT hit legacy ACP turn/token rotation branches");
    const rotAt30m = evaluateSessionRotation({
      chatKey: GROUP_KEY,
      existing: { conversationId: "oai_sess_1", turnCount: 2 },
      isOwnerPrivate: false,
      idleMs: 30 * 60_000,
      lastCtxTokens: 1000,
      personaChanged: false,
      useAcp: false,
      useOpenAi: true,
      cfg: loadConfig(),
    });
    assert.deepEqual(rotAt30m, { shouldRotate: true, reason: "group_idle_30m" });

    await bridge.close();
  } finally {
    memoryMod.setNoMemoryUser("701001002", false);
    saveConfig(origCfg);
  }
});

// ---------------------------------------------------------------------------
// 10. panel.html DOM integrity (zero dangling $('id') / setValSafe / setCheckedSafe) & v5 UI contract
// ---------------------------------------------------------------------------
test("10. panel.html has zero dangling $('id') DOM references and satisfies all v5 UI & GPT cleanup contracts", () => {
  const panelHtml = fs.readFileSync(path.join(WORK_ROOT, "app", "panel.html"), "utf8");

  const declaredIds = new Set();
  for (const m of panelHtml.matchAll(/\bid\s*=\s*["']([^"']+)["']/g)) {
    declaredIds.add(m[1]);
  }
  for (const m of panelHtml.matchAll(/\.id\s*=\s*["']([^"']+)["']/g)) {
    declaredIds.add(m[1]);
  }

  const referencedIds = new Set();
  for (const m of panelHtml.matchAll(/\$\(\s*["']([^"']+)["']\s*\)/g)) {
    referencedIds.add(m[1]);
  }
  for (const m of panelHtml.matchAll(/\bset(?:Val|Checked)Safe\(\s*["']([^"']+)["']/g)) {
    referencedIds.add(m[1]);
  }

  const dangling = [...referencedIds].filter((id) => !declaredIds.has(id));
  assert.deepEqual(dangling, [], `Found dangling DOM ID references in app/panel.html: ${dangling.join(", ")}`);

  // Verify v5 required UI copy & elements
  for (const requiredText of [
    "inline: '对话即时记'",
    "✦ 长期记忆系统（v5 按需检索 · 人物 Wiki · 6 级留存）",
    "检索/日志",
    "份人物 Wiki 页",
    "条原始对话账本（FTS5）",
    "无向量候选 (vectorless)",
    "智能防抖服务：",
    "👤 人物查询",
    "📅 日期查询",
    "🔍 事件查询",
    "🧾 原文核证",
    "💡 极薄线索",
    "空闲 30 分钟后",
    "看看相关记忆",
    "saveMimicConfigBtn",
    "pwScopedEntriesForField",
    "mimicReview",
    "mimicRollbackDeltaBtn",
  ]) {
    assert.ok(panelHtml.includes(requiredText), `app/panel.html missing required anchor: ${requiredText}`);
  }

  // Verify maxRecentContextLines input is preserved inside a hidden label
  assert.match(
    panelHtml,
    /<label\b[^>]*\bhidden\b[^>]*>[\s\S]*?<input\s+id="maxRecentContextLines"/,
    "#maxRecentContextLines must be wrapped in a <label ... hidden> while preserving the input element",
  );

  // Verify removed legacy/dead UI & CSS are completely gone
  for (const removedAnchor of [
    "内联记事",
    "memSubTabSharing",
    "memSubSharing",
    "saveMemorySharingBtn",
    "crossSessionEnabled",
    "id=\"modelFamily\"",
    "id=\"thinkingLevel\"",
    "id=\"assocRebuildBtn\"",
    "id=\"assocPreviewBtn\"",
    "id=\"assocQuery\"",
    "id=\"assocEnabled\"",
    "id=\"assocExtraSlots\"",
    "id=\"memoryEmbeddingSyncEnabled\"",
    "id=\"weeklyAuditCandidateMode\"",
    "id=\"weeklyAuditVectorlessShadow\"",
    "qq_memory_assoc_preview",
    "id=\"autoThinkingRouter\"",
    "id=\"chimeKeywords\"",
    "id=\"memoryOnDemandTools\"",
    ".mood-bar-wrap",
    ".emo-grid",
    ".diary-item",
  ]) {
    assert.ok(!panelHtml.includes(removedAnchor), `app/panel.html still contains removed legacy anchor: ${removedAnchor}`);
  }
});

// ---------------------------------------------------------------------------
// 11. Hepcat GPT command permissions opened to all allowed users
// ---------------------------------------------------------------------------
test("11. Hepcat GPT slash commands, sticker steal, affinity edits, and mode switch are open to all allowed users", async () => {
  const gwSrc = fs.readFileSync(path.join(WORK_ROOT, "sidecars", "gateway", "gateway.mjs"), "utf8");
  assert.ok(
    gwSrc.includes("if (await handleOwnerSlashCommand(evt, text, cfg, { replyToId, images })) {"),
    "gateway.mjs must dispatch handleOwnerSlashCommand for all allowed users without isOwner restriction",
  );
  assert.ok(
    !gwSrc.includes("哼，改好感度只有老大才能操作喵！"),
    "gateway.mjs must allow non-owner users to use /好感 加/扣/设 commands",
  );
  assert.ok(
    gwSrc.includes("if (!isAllowedSource) {\n    if (isOwner && await handleOwnerSlashCommand"),
    "Non-whitelisted groups (!isAllowedSource) must still ignore non-owner commands",
  );
  const fnStart = gwSrc.indexOf("async function dispatchToAntigravity(");
  const useOpenAiDecl = gwSrc.indexOf("const useOpenAi = isOpenAiBackend(cfg);", fnStart);
  const useOpenAiFirstUse = gwSrc.indexOf("useOpenAi", fnStart);
  assert.ok(fnStart > 0 && useOpenAiDecl > fnStart && useOpenAiFirstUse >= useOpenAiDecl - 6, "useOpenAi must be declared before first reference in dispatchToAntigravity (no TDZ)");

  const { createOwnerSlashCommandHandler } = await import(
    new URL("../sidecars/gateway/lib/commands.mjs", import.meta.url).href
  );
  const replies = [];
  const handler = createOwnerSlashCommandHandler({
    getSelfId: () => "20000002",
    replyCommandOutput: async (_evt, msg) => { replies.push(msg); },
    getOwnerPrivateMode: () => "chat",
    getOwnerPrivateChatKey: (uid) => `private:${uid}`,
    isGroupMuted: () => false,
    listActiveMutedGroups: () => [],
    abortChatInFlight: () => {},
    cancelActiveChatTurn: () => {},
    resetChatSession: async () => ({ changed: true, hadSession: true }),
    applyTierToModelId: (m) => m,
    resolveChatModelId: () => "gpt-5.4",
    isAutoRouterModel: () => true,
    activeChatRuns: new Map(),
    chatQueues: new Map(),
    groupTimers: new Map(),
    groupBuffers: new Map(),
    groupFirstAt: new Map(),
    groupDebounceSeq: new Map(),
    privateTimers: new Map(),
    privateBuffers: new Map(),
    privateFirstAt: new Map(),
    privateDebounceSeq: new Map(),
    groupMutedUntil: new Map(),
    groupFollowUpState: new Map(),
    groupChimeInState: new Map(),
    pendingStealStickers: new Map(),
    manualTierLocks: new Map(),
    onceTierHints: new Map(),
    lastRoutedTier: new Map(),
    log: () => {},
    reports: {
      formatQuotaOutput: () => "",
      queryQuotaSnapshot: async () => ({}),
      formatDurationZh: () => "1分",
      readAgySummariesSnapshot: () => ({ ok: false }),
      buildMonitorOverview: () => "ok",
      buildMonitorSessions: () => "ok",
      buildMonitorLogs: () => "ok",
      recoverAcpClients: () => "ok",
      formatClockHmZh: () => "12:00",
      buildPhoneHealthReport: async () => "ok",
      buildServicesStatusReport: async () => "ok",
      restartAllowedService: async () => "ok",
      controlSillyTavern: async () => "ok",
      formatProfileReport: () => "ok",
    },
  });

  const nonOwnerEvt = { message_type: "group", group_id: 123456, user_id: 88880001 };
  const cfg = { agentBackend: "openai", ownerQQ: "99990001", openaiModel: "gpt-5.4", activePersona: "default" };
  const handledHelp = await handler(nonOwnerEvt, "/help", cfg);
  assert.equal(handledHelp, true);
  assert.ok(replies.at(-1)?.includes("可用指令列表"));

  const handledBanOwner = await handler(nonOwnerEvt, "/拉黑 99990001", cfg);
  assert.equal(handledBanOwner, true);
  assert.ok(replies.at(-1)?.includes("不能拉黑主人或机器人自己"), "Owner QQ must remain protected from /拉黑");
});

