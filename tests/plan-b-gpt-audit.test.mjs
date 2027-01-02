import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORK_ROOT = path.resolve(__dirname, "..");

const TEMP_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "hepcat-plan-b-gpt-audit-"));
process.env.HEPCAT_DATA_DIR = TEMP_DATA_DIR;
process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = TEMP_DATA_DIR;
process.env.HOME = TEMP_DATA_DIR;
process.env.USERPROFILE = TEMP_DATA_DIR;
process.env.HEPCAT_SILENT_START = "1";
process.env.HEPCAT_ML_DAEMON = "0";

const BOT_QQ = "10000101";
const OWNER_QQ = "20000201";
const USER_A = "20000202";
const USER_B = "20000203";
const GROUP_1_ID = "80000101";
const GROUP_2_ID = "80000102";
const GROUP_1 = `group:${GROUP_1_ID}`;
const GROUP_2 = `group:${GROUP_2_ID}`;
const DM_A = `private:${USER_A}`;

function walkMjsFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "node_modules" || ent.name === ".git" || ent.name === "tests") continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkMjsFiles(full, out);
    else if (ent.isFile() && ent.name.endsWith(".mjs")) out.push(full);
  }
  return out;
}

test.after(async () => {
  try {
    const { closeDb } = await import("../shared/memory.mjs");
    closeDb?.();
  } catch {}
  try { fs.rmSync(TEMP_DATA_DIR, { recursive: true, force: true }); } catch {}
});

// ---------------------------------------------------------------------------
// 1. Zero retired Plan B files/imports & config cleanup invariants
// ---------------------------------------------------------------------------
test("1. Plan B retired files & ACP imports are completely removed and config locks to OpenAI", async () => {
  const retiredFiles = [
    "shared/acp-client.mjs",
    "shared/group-wiki.mjs",
    "shared/wiki-relevance.mjs",
    "shared/recall-index.mjs",
    "shared/memcore/retriever.mjs",
    "shared/memcore/verifier.mjs",
    "shared/memcore/verify-input.mjs",
    "shared/memcore/fts-index.mjs",
    "shared/memcore/vector-store.mjs",
    "shared/memcore/intent.mjs",
    "shared/memcore/unigram-tokenizer.mjs",
    "shared/memcore/reranker.mjs",
    "shared/memcore/assembler.mjs",
    "shared/memcore/capabilities.mjs",
  ];
  for (const rel of retiredFiles) {
    assert.equal(fs.existsSync(path.join(WORK_ROOT, rel)), false, `Retired file must be deleted: ${rel}`);
  }

  const forbiddenTokens = [
    "acp-client.mjs",
    "group-wiki.mjs",
    "wiki-relevance.mjs",
    "recall-index.mjs",
    "memcore/retriever",
    "memcore/verifier",
    "memcore/reranker",
    "memcore/capabilities",
    "memcore/assembler",
    "memcore/intent",
    "memcore/fts-index",
    "memcore/vector-store",
  ];
  const mjsFiles = walkMjsFiles(WORK_ROOT);
  assert.ok(mjsFiles.length > 30, "Expected project .mjs files to scan");
  for (const fp of mjsFiles) {
    const rel = path.relative(WORK_ROOT, fp).replace(/\\/g, "/");
    const src = fs.readFileSync(fp, "utf8");
    for (const tok of forbiddenTokens) {
      assert.ok(!src.includes(tok), `${rel} must not reference retired module "${tok}"`);
    }
    if (rel !== "shared/memory.mjs") {
      assert.ok(!src.includes("memory_assoc"), `${rel} must not reference retired table memory_assoc`);
    }
  }

  const { loadConfig, saveConfig, isOpenAiBackend, DEFAULT_CONFIG } = await import("../shared/config.mjs");
  assert.equal(DEFAULT_CONFIG.agentBackend, "openai");
  assert.equal(DEFAULT_CONFIG.chatIdleRotateMin, 30);
  saveConfig({
    ...loadConfig(),
    botQQ: BOT_QQ,
    ownerQQ: OWNER_QQ,
    allowedGroups: [GROUP_1_ID, GROUP_2_ID],
    allowPrivateNonOwner: true,
    agentBackend: "acp",
    chimeKeywords: ["legacy"],
    autoThinkingRouter: true,
    crossSessionEnabled: true,
    assocEnabled: true,
    memoryEmbeddingSyncEnabled: true,
    weeklyAuditCandidateMode: "vector",
    catWorkspaceMountDismissed: true,
    memoryOnDemandTools: false,
  });
  const loaded = loadConfig();
  assert.equal(loaded.agentBackend, "openai");
  assert.equal(isOpenAiBackend(loaded), true);
  for (const retiredKey of [
    "chimeKeywords",
    "autoThinkingRouter",
    "crossSessionEnabled",
    "assocEnabled",
    "memoryEmbeddingSyncEnabled",
    "weeklyAuditCandidateMode",
    "catWorkspaceMountDismissed",
    "memoryOnDemandTools",
  ]) {
    assert.equal(Object.hasOwn(loaded, retiredKey), false, `Retired config key must be stripped: ${retiredKey}`);
  }
});

// ---------------------------------------------------------------------------
// 2. OpenAI thoughtTokens preserved without totalTokens double-counting
// ---------------------------------------------------------------------------
test("2. OpenAI thoughtTokens preserved without totalTokens double-counting across foreground, background, and rotation", async () => {
  const { loadConfig, saveConfig } = await import("../shared/config.mjs");
  const mem = await import("../shared/memory.mjs");
  const { backgroundPrompt } = await import("../sidecars/gateway/lib/background-usage.mjs");
  const { flushRotationMemory } = await import("../shared/rotation-memory.mjs");

  saveConfig({
    ...loadConfig(),
    botQQ: BOT_QQ,
    ownerQQ: OWNER_QQ,
    allowedGroups: [GROUP_1_ID, GROUP_2_ID],
    dryRun: false,
  });
  mem.clearTokenUsage();

  // 2A: Foreground recordTokenUsage — OpenAI totalTokens must NOT add thoughtTokens twice
  mem.recordTokenUsage({
    chatKey: GROUP_1,
    model: "gpt-5.4",
    backend: "openai",
    source: "chat",
    inputTokens: 1000,
    cachedReadTokens: 200,
    outputTokens: 300,
    thoughtTokens: 120,
    totalTokens: 0, // computed fallback path
  });
  const fgLast = mem.getLastTokenUsage(GROUP_1);
  assert.equal(fgLast.thought_tokens, 120, "Foreground thought_tokens must be preserved");
  assert.equal(fgLast.total_tokens, 1500, "OpenAI total_tokens must equal input+cachedRead+output (1000+200+300=1500), NOT +thought (1620)");

  // 2B: Background usage helper preserves thoughtTokens without double-counting
  const bgClient = {
    async createSession() { return "bg-thought-sess"; },
    async prompt() {
      return {
        text: "{}",
        effectiveModel: "gpt-5.4-mini",
        usage: {
          inputTokens: 800,
          cachedReadTokens: 0,
          outputTokens: 200,
          thoughtTokens: 75,
          totalTokens: 1000,
        },
      };
    },
  };
  await backgroundPrompt(bgClient, null, "distill prompt", {
    cfg: loadConfig(),
    chatKey: GROUP_2,
    model: "gpt-5.4-mini",
    source: "distill",
    sessionOptions: { model: "gpt-5.4-mini", isBackground: true },
  });
  const bgRow = mem.getDb().prepare(
    "SELECT thought_tokens, total_tokens, backend FROM token_usage WHERE bot_id=? AND chat_key=? AND source='distill' ORDER BY id DESC LIMIT 1",
  ).get(BOT_QQ, GROUP_2);
  assert.equal(bgRow.backend, "openai");
  assert.equal(bgRow.thought_tokens, 75, "Background thought_tokens must be preserved");
  assert.equal(bgRow.total_tokens, 1000, "Background total_tokens must not double-count thoughtTokens");

  // 2C: Rotation memory preserves OpenAI thoughtTokens
  const rotKey = GROUP_1;
  const logId = mem.appendChatLog({
    chatKey: rotKey,
    senderId: USER_A,
    senderName: "测试甲",
    text: "我最近在研究高性能数据库索引",
    messageId: "rot_thought_1",
    botId: BOT_QQ,
  });
  mem.upsertChatSession(rotKey, "rot-thought-sess", "default", 3);
  const rotClient = {
    async createSession() { return "rot-thought-sess"; },
    async prompt() {
      return {
        text: JSON.stringify({ facts: [], people: [], relations: [] }),
        effectiveModel: "gpt-5.4-mini",
        usage: {
          inputTokens: 500,
          cachedReadTokens: 100,
          outputTokens: 150,
          thoughtTokens: 60,
          totalTokens: 750,
        },
      };
    },
  };
  await flushRotationMemory({
    chatKey: rotKey,
    cfg: loadConfig(),
    openai: true,
    client: rotClient,
    reason: "group_idle_30m",
    existing: mem.getChatSession(rotKey),
    evidenceIds: new Set([logId]),
  });
  const rotRow = mem.getDb().prepare(
    "SELECT thought_tokens, total_tokens FROM token_usage WHERE bot_id=? AND chat_key=? AND source='rotation_memory' ORDER BY id DESC LIMIT 1",
  ).get(BOT_QQ, rotKey);
  assert.equal(rotRow.thought_tokens, 60, "Rotation thought_tokens must be preserved");
  assert.equal(rotRow.total_tokens, 750, "Rotation total_tokens must not double-count thoughtTokens");

  // 2D: Zero hardcoded `thoughtTokens: 0` overwrites in gateway, tasks, background-usage, rotation-memory
  for (const rel of [
    "sidecars/gateway/gateway.mjs",
    "sidecars/gateway/lib/tasks.mjs",
    "sidecars/gateway/lib/background-usage.mjs",
    "shared/rotation-memory.mjs",
  ]) {
    const src = fs.readFileSync(path.join(WORK_ROOT, rel), "utf8");
    assert.ok(!src.includes("thoughtTokens: 0"), `${rel} must not overwrite thoughtTokens with 0`);
  }
});

// ---------------------------------------------------------------------------
// 3. Stateless private Turn 2+ [SPEAKER_HINT] delivery
// ---------------------------------------------------------------------------
test("3. Stateless OpenAI private Turn 2+ keeps [SPEAKER_HINT] delivery and UTC+8 timestamp formatting", async () => {
  const { loadConfig, saveConfig } = await import("../shared/config.mjs");
  const mem = await import("../shared/memory.mjs");
  const { createContextPromptBuilder } = await import("../sidecars/gateway/lib/context-prompt.mjs");

  saveConfig({
    ...loadConfig(),
    botQQ: BOT_QQ,
    ownerQQ: OWNER_QQ,
    allowedGroups: [GROUP_1_ID],
    allowPrivateNonOwner: true,
  });

  const db = mem.getDb();
  const futureAt = Date.now() + 2 * 24 * 3600_000;
  mem.saveMemory({
    scope: DM_A,
    subject: "测试甲",
    aboutQQ: USER_A,
    speakerQQ: USER_A,
    content: "测试甲后天要去参加马拉松半马比赛",
    source: "distill",
    importance: 5,
    tier: 3,
    eventStartAt: futureAt,
    botId: BOT_QQ,
  });
  db.prepare(
    "INSERT OR REPLACE INTO user_profiles (bot_id, user_id, nickname, impression, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run(BOT_QQ, USER_A, "测试甲", "喜欢长跑", Date.now());

  const convSeenExtras = new Map();
  const builder = createContextPromptBuilder({
    getSelfId: () => BOT_QQ,
    resolveContextBudgets: () => ({ maxRecentContextLines: 6, maxMsgChars: 200, maxDirectMsgChars: 400 }),
    isValidNameMention: () => false,
    convSeenLogIds: new Map(),
    convSeenMemIds: new Map(),
    convSeenProfiles: new Map(),
    convSeenExtras,
    restartNotifiedChats: new Set([DM_A]),
    GATEWAY_STARTED_TIME_STR: "2027-01-02 10:00",
    MAX_RECENT_CONTEXT_LINES: 6,
    MAX_MSG_CHARS: 200,
    OWNER_MSG_CHARS: 400,
  });

  const common = {
    chatKey: DM_A,
    targetType: "private",
    targetId: USER_A,
    isOwner: false,
    ownerQQ: OWNER_QQ,
    botName: "测试助手",
    includePersona: true,
    persona: { id: "default", name: "测试", body: "友好自然" },
    convId: "oai_stateless_dm_same_conv",
    memoryToolsAttached: true,
    responses: true,
  };

  const turn1 = await builder.buildBridgePrompt({
    ...common,
    items: [{ logId: 5001, senderId: USER_A, senderName: "测试甲", text: "今天天气不错", messageId: "dm_t1", directTrigger: true }],
  });
  const turn2 = await builder.buildBridgePrompt({
    ...common,
    items: [{ logId: 5002, senderId: USER_A, senderName: "测试甲", text: "顺便聊聊天", messageId: "dm_t2", directTrigger: true }],
  });

  assert.ok(turn1.text.includes("[SPEAKER_HINT"), `Turn 1 must include [SPEAKER_HINT], got:\n${turn1.text}`);
  assert.ok(turn2.text.includes("[SPEAKER_HINT"), `Stateless OpenAI Turn 2+ must NOT suppress [SPEAKER_HINT] via convSeenExtras, got:\n${turn2.text}`);
  assert.ok(turn2.text.includes("马拉松半马比赛"), "Turn 2+ [SPEAKER_HINT] must still deliver the cue text");

  // Verify formatRecentTimestamp uses UTC+8 (Asia/Shanghai)
  const utcMidnight = Date.UTC(2027, 0, 2, 0, 5, 0); // 08:05 Asia/Shanghai
  assert.ok(builder.formatRecentTimestamp(utcMidnight).includes("08:05"), `Expected UTC+8 08:05, got ${builder.formatRecentTimestamp(utcMidnight)}`);
  const prevDay = Date.UTC(2026, 11, 31, 16, 30, 0); // 2027-01-01 00:30 Asia/Shanghai
  assert.equal(builder.formatRecentTimestamp(prevDay), "[01-01 00:30] ");
});

// ---------------------------------------------------------------------------
// 4. GPT multi-user command boundaries, private /工作 mode, /档案 scoping, pause/mute gate
// ---------------------------------------------------------------------------
test("4. GPT multi-user command matrix preserves user commands while enforcing scope, host-admin, /工作, and pause/mute boundaries", async () => {
  const { loadConfig, saveConfig } = await import("../shared/config.mjs");
  const mem = await import("../shared/memory.mjs");
  const { createGatewayReports } = await import("../sidecars/gateway/lib/reports.mjs");
  const { createOwnerSlashCommandHandler } = await import("../sidecars/gateway/lib/commands.mjs");
  const { sendFormattedQQMessage } = await import("../shared/outbound.mjs");

  const cfg = {
    ...loadConfig(),
    botQQ: BOT_QQ,
    ownerQQ: OWNER_QQ,
    allowedGroups: [GROUP_1_ID, GROUP_2_ID],
    allowPrivateNonOwner: true,
    dryRun: false,
    paused: false,
    onebotHttpUrl: "http://127.0.0.1:19999",
  };
  saveConfig(cfg);

  // Seed room-scoped profile fields for USER_A across GROUP_1, GROUP_2, and DM_A
  const logG1 = mem.appendChatLog({ chatKey: GROUP_1, senderId: USER_A, senderName: "测试甲", text: "叫我群一别称", messageId: "p_g1", botId: BOT_QQ });
  const logG2 = mem.appendChatLog({ chatKey: GROUP_2, senderId: USER_A, senderName: "测试甲", text: "叫我群二别称", messageId: "p_g2", botId: BOT_QQ });
  const logDm = mem.appendChatLog({ chatKey: DM_A, senderId: USER_A, senderName: "测试甲", text: "叫我私聊专属称呼", messageId: "p_dm", botId: BOT_QQ });
  const nowTs = Date.now();
  const insertField = mem.getDb().prepare(
    "INSERT OR REPLACE INTO memory_profile_fields (bot_id, scope, user_id, field, value, primary_log_id, quote, said_at, updated_at, state, source_refs_json) VALUES (?, ?, ?, 'alias', ?, ?, ?, ?, ?, 'active', ?)",
  );
  insertField.run(BOT_QQ, GROUP_1, USER_A, "群一别称", logG1, "叫我群一别称", nowTs, nowTs, JSON.stringify([{ logId: logG1, role: "statement", speakerId: USER_A }]));
  insertField.run(BOT_QQ, GROUP_2, USER_A, "群二别称", logG2, "叫我群二别称", nowTs, nowTs, JSON.stringify([{ logId: logG2, role: "statement", speakerId: USER_A }]));
  insertField.run(BOT_QQ, DM_A, USER_A, "私聊专属称呼", logDm, "叫我私聊专属称呼", nowTs, nowTs, JSON.stringify([{ logId: logDm, role: "statement", speakerId: USER_A }]));

  const replies = [];
  let replyShouldSucceed = true;
  const pendingStealStickers = new Map();
  let restartCalled = false;
  let distillCalled = false;
  let serviceRestartCalled = false;
  let tavernCalled = false;

  const reports = createGatewayReports({
    execFileAsync: async () => ({ stdout: "" }),
    getSelfId: () => BOT_QQ,
    getOpenAiClient: () => ({ getStats: () => ({ sessionCount: 0, activeRequests: 0 }), cancelTurn: () => false }),
    getGatewayStartedAt: () => Date.now() - 60_000,
    activeChatRuns: new Map(),
    chatQueues: new Map(),
    groupBuffers: new Map(),
    privateBuffers: new Map(),
    abortChatInFlight: () => 0,
    isAutoRouterModel: () => false,
    manualTierLocks: new Map(),
    lastRoutedTier: new Map(),
    log: () => {},
  });
  const wrappedReports = {
    ...reports,
    restartAllowedService: async () => { serviceRestartCalled = true; return "restarted"; },
    controlSillyTavern: async () => { tavernCalled = true; return "tavern"; },
  };

  const handler = createOwnerSlashCommandHandler({
    execFileAsync: async () => ({ stdout: "" }),
    requestGatewayRestart: async () => { restartCalled = true; },
    getSelfId: () => BOT_QQ,
    getOpenAiClient: () => ({ getStats: () => ({ sessionCount: 0, activeRequests: 0 }), cancelTurn: () => false }),
    resolveAgyBinary: () => "agy",
    resolveStealImageSource: async () => "http://127.0.0.1/fake.png",
    replyCommandOutput: async (_evt, text) => {
      replies.push(String(text || ""));
      return replyShouldSucceed;
    },
    getOwnerPrivateMode: () => "chat",
    getOwnerPrivateChatKey: (uid) => `private:${uid}`,
    isGroupMuted: () => false,
    listActiveMutedGroups: () => [],
    abortChatInFlight: () => 0,
    cancelActiveChatTurn: () => false,
    resetChatSession: async () => ({ ok: true }),
    applyTierToModelId: (m) => m,
    resolveChatModelId: () => "gpt-5.4",
    isAutoRouterModel: () => false,
    activeChatRuns: new Map(),
    chatQueues: new Map(),
    groupTimers: new Map(),
    groupBuffers: new Map(),
    groupFirstAt: new Map(),
    groupDebounceSeq: new Map(),
    onPause: () => {},
    privateTimers: new Map(),
    privateBuffers: new Map(),
    privateFirstAt: new Map(),
    privateDebounceSeq: new Map(),
    groupMutedUntil: new Map(),
    groupFollowUpState: new Map(),
    groupChimeInState: new Map(),
    pendingStealStickers,
    manualTierLocks: new Map(),
    onceTierHints: new Map(),
    lastRoutedTier: new Map(),
    runDistillNow: async () => { distillCalled = true; return { ok: true, results: [] }; },
    log: () => {},
    reports: wrappedReports,
  });

  const runCmd = async (evt, text) => {
    replies.length = 0;
    const handled = await handler(evt, text, loadConfig());
    return { handled, reply: replies.join("\n") };
  };
  const groupNonOwner = { message_type: "group", group_id: GROUP_1_ID, user_id: USER_B };
  const groupOwner = { message_type: "group", group_id: GROUP_1_ID, user_id: OWNER_QQ };

  // 4A: Non-owner /help succeeds
  const helpRes = await runCmd(groupNonOwner, "/help");
  assert.equal(helpRes.handled, true);
  assert.ok(helpRes.reply.includes("可用指令列表"), "Non-owner /help must succeed");

  // 4B: Non-owner /拉黑 protects owner & bot, allows blocking ordinary user
  const blkOwner = await runCmd(groupNonOwner, `/拉黑 ${OWNER_QQ}`);
  assert.ok(blkOwner.reply.includes("主人") || blkOwner.reply.includes("不能"), `Must protect owner from /拉黑, got: ${blkOwner.reply}`);
  const blkBot = await runCmd(groupNonOwner, `/拉黑 ${BOT_QQ}`);
  assert.ok(blkBot.reply.includes("自己") || blkBot.reply.includes("不能"), `Must protect bot from /拉黑, got: ${blkBot.reply}`);

  // 4C: Non-owner /档案 is strictly room-scoped and cannot delete
  const profNonOwner = await runCmd(groupNonOwner, `/档案 ${USER_A}`);
  assert.ok(profNonOwner.reply.includes("群一别称"), `Non-owner /档案 in GROUP_1 should see GROUP_1 alias, got:\n${profNonOwner.reply}`);
  assert.ok(!profNonOwner.reply.includes("群二别称"), `Non-owner /档案 MUST NOT leak GROUP_2 alias, got:\n${profNonOwner.reply}`);
  assert.ok(!profNonOwner.reply.includes("私聊专属称呼"), `Non-owner /档案 MUST NOT leak private DM alias, got:\n${profNonOwner.reply}`);

  const profDelNonOwner = await runCmd(groupNonOwner, `/档案 删 ${USER_A}`);
  assert.ok(profDelNonOwner.reply.includes("仅限主人") || profDelNonOwner.reply.includes("🔒"), `Non-owner /档案 删 must be blocked, got:\n${profDelNonOwner.reply}`);
  assert.equal(mem.getPromptProfile(USER_A, GROUP_1)?.alias, "群一别称", "Blocked non-owner delete must not erase profile");

  const profOwnerGroup = await runCmd(groupOwner, `/档案 ${USER_A}`);
  assert.ok(profOwnerGroup.reply.includes("私聊发送 /档案"), "Owner /档案 in group should avoid leaking cross-room data");
  const profOwnerDm = await runCmd({ message_type: "private", user_id: OWNER_QQ }, `/档案 ${USER_A}`);
  assert.ok(profOwnerDm.reply.includes("群一别称") && profOwnerDm.reply.includes("私聊专属称呼"), `Owner DM /档案 sees all scopes, got:\n${profOwnerDm.reply}`);

  // 4D: Non-owner blocked on host/daemon/global admin commands
  const ownerOnlyCmds = [
    "/服务 重启 gateway",
    "/酒馆 状态",
    "/账号",
    "/清理会话",
    "/重启",
    "/pause",
    "/resume",
    "/dryrun",
    "/白名单",
    "/加白 999999",
    "/退白 999999",
    "/整理记忆",
    "/控制台",
    "/监控",
  ];
  for (const cmdText of ownerOnlyCmds) {
    const r = await runCmd(groupNonOwner, cmdText);
    assert.equal(r.handled, true, `${cmdText} must be handled`);
    assert.ok(r.reply.includes("🔒") && r.reply.includes("仅限主人"), `Non-owner "${cmdText}" must be blocked, got: ${r.reply}`);
  }
  assert.equal(restartCalled, false);
  assert.equal(distillCalled, false);
  assert.equal(serviceRestartCalled, false);
  assert.equal(tavernCalled, false);

  // 4E: /收图 (no-arg) sets pendingStealStickers ONLY after replyCommandOutput succeeds
  replyShouldSucceed = false;
  await runCmd(groupNonOwner, "/收图");
  assert.equal(pendingStealStickers.size, 0, "/收图 must NOT arm pendingStealStickers when replyCommandOutput fails");
  replyShouldSucceed = true;
  await runCmd(groupNonOwner, "/收图");
  assert.equal(pendingStealStickers.size, 1, "/收图 must arm pendingStealStickers after replyCommandOutput succeeds");

  // 4F: Non-owner private /工作 mode literal delivery via outbound.mjs
  const deliveredBodies = [];
  const oneBotServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      deliveredBodies.push({ url: req.url, body: JSON.parse(body || "{}") });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", retcode: 0, data: { message_id: 9001 } }));
    });
  });
  await new Promise((r) => oneBotServer.listen(0, "127.0.0.1", r));
  try {
    const obPort = oneBotServer.address().port;
    saveConfig({ ...loadConfig(), onebotHttpUrl: `http://127.0.0.1:${obPort}` });
    const literalText = "```js\nconst ok = true;\n```";
    const okWork = await sendFormattedQQMessage({
      targetType: "private",
      targetId: USER_A,
      text: literalText,
      isOwner: false,
      literalWork: true,
      canSendLiteralWork: true,
      requesterId: USER_A,
    });
    assert.equal(okWork.ok, true, `Authorized non-owner private :work delivery must succeed, got: ${JSON.stringify(okWork)}`);
    assert.equal(deliveredBodies.length, 1);
    assert.ok(String(deliveredBodies[0].body?.message?.[0]?.data?.text || "").includes("const ok = true;"));

    // Mismatched requesterId MUST be blocked from non-owner literalWork
    const crossUserWork = await sendFormattedQQMessage({
      targetType: "private",
      targetId: USER_B,
      text: literalText,
      isOwner: false,
      literalWork: true,
      canSendLiteralWork: true,
      requesterId: USER_A,
    });
    assert.equal(crossUserWork.ok, false, "Mismatched requesterId must refuse non-owner literalWork");
    assert.equal(crossUserWork.reason, "Work output requires an active authorized private work session.");
  } finally {
    await new Promise((r) => oneBotServer.close(r));
  }

  // 4G: Verify gateway.mjs pause/muted-group gate for non-owners & isPrivateWorkMode separation
  const gwSrc = fs.readFileSync(path.join(WORK_ROOT, "sidecars", "gateway", "gateway.mjs"), "utf8");
  assert.ok(gwSrc.includes("isPrivateWorkMode"), "gateway.mjs must separate isPrivateWorkMode from isOwnerWorkMode");
  assert.ok(gwSrc.includes("canSendLiteralWork: isPrivateWorkMode"), "gateway.mjs must pass canSendLiteralWork: isPrivateWorkMode");
  assert.ok(gwSrc.includes("const nonOwnerAllowedActive = isOwner || (!cfg.paused && !isMutedGroupForNonOwner);"), "gateway.mjs must enforce pause & muted-group gate for non-owner commands");

  // 4H: Non-owner /停 (/stop) with in-flight activeChatRuns MUST NOT crash without getOwnerAcpClient
  const cancelledCids = [];
  const activeRunsForStop = new Map([[GROUP_1, { convId: "oai-conv-stop-1", startedAt: Date.now() }]]);
  const stopHandler = createOwnerSlashCommandHandler({
    execFileAsync: async () => ({ stdout: "" }),
    requestGatewayRestart: async () => {},
    getSelfId: () => BOT_QQ,
    getOpenAiClient: () => ({
      getStats: () => ({ sessionCount: 1, activeRequests: 1 }),
      cancelTurn: (cid) => { cancelledCids.push(cid); return true; },
    }),
    resolveAgyBinary: () => "agy",
    resolveStealImageSource: async () => "",
    replyCommandOutput: async (_evt, text) => { replies.push(String(text || "")); return true; },
    getOwnerPrivateMode: () => "chat",
    getOwnerPrivateChatKey: (uid) => `private:${uid}`,
    isGroupMuted: () => false,
    listActiveMutedGroups: () => [],
    abortChatInFlight: () => 1,
    cancelActiveChatTurn: () => true,
    resetChatSession: async () => ({ ok: true }),
    applyTierToModelId: (m) => m,
    resolveChatModelId: () => "gpt-5.4",
    isAutoRouterModel: () => false,
    activeChatRuns: activeRunsForStop,
    chatQueues: new Map(),
    groupTimers: new Map(),
    groupBuffers: new Map(),
    groupFirstAt: new Map(),
    groupDebounceSeq: new Map(),
    onPause: () => {},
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
    runDistillNow: async () => ({ ok: true, results: [] }),
    log: () => {},
    reports: wrappedReports,
  });
  replies.length = 0;
  const stopHandled = await stopHandler(groupNonOwner, "/停", loadConfig());
  assert.equal(stopHandled, true);
  assert.ok(cancelledCids.includes("oai-conv-stop-1"), "/停 must invoke openAiClient.cancelTurn without crashing");

  // 4I: Non-owner /余额 & /token 清空 blocked, and non-owner DM /token strictly scoped to own DM
  mem.recordTokenUsage({ botId: BOT_QQ, chatKey: GROUP_2, model: "gpt-5.4", backend: "openai", inputTokens: 500, outputTokens: 200, thoughtTokens: 100, totalTokens: 700 });
  const balBlock = await runCmd(groupNonOwner, "/余额 999");
  assert.ok(balBlock.reply.includes("🔒"), `Non-owner /余额 calibration must be blocked, got: ${balBlock.reply}`);
  assert.notEqual(loadConfig().openaiBudgetUsd, 999);
  const tokClearBlock = await runCmd(groupNonOwner, "/token 清空 all");
  assert.ok(tokClearBlock.reply.includes("🔒"), `Non-owner /token 清空 must be blocked, got: ${tokClearBlock.reply}`);
  assert.ok((mem.getTokenUsageStats({ rangeHours: 24, chatKey: GROUP_2 })?.summary?.calls || 0) >= 1, "Token stats must remain intact");
  const dmTokNonOwner = await runCmd({ message_type: "private", user_id: USER_B }, "/token");
  assert.ok(dmTokNonOwner.reply.includes("当前私聊") && dmTokNonOwner.reply.includes("暂无消耗记录"), `Non-owner DM /token must not leak account-wide stats, got:\n${dmTokNonOwner.reply}`);

  // 4J: Non-owner /档案 never leaks cross-room user_profiles.nickname or ownerQQ
  mem.saveUserProfile({ userId: USER_A, nickname: "他群专属全局昵称" });
  mem.saveUserProfile({ userId: OWNER_QQ, nickname: "主人秘密昵称", relationship: "主人" });
  mem.appendChatLog({ chatKey: GROUP_1, senderId: OWNER_QQ, senderName: "群内主人名", text: "测试", messageId: "p_owner", botId: BOT_QQ });
  const profLeakCheck = await runCmd(groupNonOwner, `/档案 ${USER_A}`);
  assert.ok(!profLeakCheck.reply.includes("他群专属全局昵称"), `Non-owner /档案 MUST NOT leak global user_profiles.nickname, got:\n${profLeakCheck.reply}`);
  const profSearchCrossNick = await runCmd(groupNonOwner, "/档案 他群专属全局昵称");
  assert.ok(profSearchCrossNick.reply.includes("未找到匹配"), `Non-owner /档案 search MUST NOT match cross-room nickname, got:\n${profSearchCrossNick.reply}`);
  const profOwnerHidden = await runCmd(groupNonOwner, `/档案 ${OWNER_QQ}`);
  assert.ok(profOwnerHidden.reply.includes("未找到匹配"), `Non-owner /档案 in group MUST NOT expose owner profile, got:\n${profOwnerHidden.reply}`);

  // 4K: Stale lease generation rejection & Wiki reject 2-run 0-call suppression in GPT repo
  const { createMemoryToolBridge } = await import("../sidecars/gateway/lib/memory-tool-bridge.mjs");
  const bridge = createMemoryToolBridge();
  try {
    const lOld = bridge.createSessionLease({ botId: BOT_QQ, chatKey: GROUP_1 });
    const lNew = bridge.createSessionLease({ botId: BOT_QQ, chatKey: GROUP_1 });
    assert.ok(bridge.bindSessionLease(lNew.token, "s-new"));
    assert.equal(bridge.bindSessionLease(lOld.token, "s-old"), null);
    assert.equal(bridge.checkLeaseAlive(lNew.token).status, 200);
    assert.equal(bridge.checkLeaseAlive(lOld.token).status, 410);
    // 600 active bound rooms + 600 churned rooms MUST NOT block or evict active scope generations
    const heldProv = bridge.createSessionLease({ botId: BOT_QQ, chatKey: GROUP_2 });
    const boundRoom2 = bridge.createSessionLease({ botId: BOT_QQ, chatKey: GROUP_2 });
    assert.ok(bridge.bindSessionLease(boundRoom2.token, "s-room2-new"));
    for (let i = 0; i < 600; i += 1) {
      const l = bridge.createSessionLease({ botId: BOT_QQ, chatKey: `group:${920000 + i}` });
      assert.ok(bridge.bindSessionLease(l.token, `s-${i}`));
    }
    for (let i = 0; i < 600; i += 1) {
      const l = bridge.createSessionLease({ botId: BOT_QQ, chatKey: `group:${930000 + i}` });
      assert.ok(bridge.bindSessionLease(l.token, `c-${i}`));
      bridge.revokeSessionLease(l.token);
    }
    assert.equal(bridge.bindSessionLease(heldProv.token, "s-room2-old"), null);
    assert.equal(bridge.checkLeaseAlive(heldProv.token).status, 410);
    assert.equal(bridge.checkLeaseAlive(boundRoom2.token).status, 200);
  } finally {
    await bridge.close();
  }
  const { compilePersonWikiCards } = await import("../shared/memory-distiller.mjs");
  const { createFactAuditor } = await import("../shared/memcore/fact-auditor.mjs");
  const U_WIKI = "6699001";
  for (const factText of ["长期专注后端架构设计", "日常主力使用 TypeScript", "周末固定骑行三十公里"]) {
    mem.saveMemory({ botId: BOT_QQ, scope: GROUP_1, content: factText, aboutQQ: U_WIKI, speakerQQ: U_WIKI, subject: "测试丙" });
  }
  let wikiCompileCalls = 0;
  let wikiAuditCalls = 0;
  const rejAuditor = createFactAuditor({
    mode: "cloud",
    cloudAuditFn: async () => { wikiAuditCalls += 1; return JSON.stringify({ decision: "reject", reason: "unsupported" }); },
  });
  const wikiDraft = "TA长期专注于后端系统架构设计与工程实践，日常主力使用TypeScript开发服务，周末保持固定骑行三十公里的运动习惯，作息规律且技术投入十分稳定。";
  await compilePersonWikiCards(loadConfig(), {
    force: false,
    userId: U_WIKI,
    factAuditor: rejAuditor,
    customCompileFn: async () => { wikiCompileCalls += 1; return wikiDraft; },
  });
  assert.equal(wikiCompileCalls, 1);
  assert.equal(wikiAuditCalls, 1);
  const secondWiki = await compilePersonWikiCards(loadConfig(), {
    force: false,
    userId: U_WIKI,
    factAuditor: rejAuditor,
    customCompileFn: async () => { wikiCompileCalls += 1; return wikiDraft; },
  });
  assert.equal(secondWiki.totalCandidates, 0);
  assert.equal(wikiCompileCalls, 1, "2nd automatic Wiki compile after reject must make 0 LLM calls");
  assert.equal(wikiAuditCalls, 1, "2nd automatic Wiki compile after reject must make 0 audit calls");

  // 4L: Structured OneBot text segment preserves literal "[图片]/help", "/he[表情]lp", and "/收图 [图片:猫猫]"
  const { isTransientUpstreamReply } = await import("../shared/memory-distiller.mjs");
  assert.equal(isTransientUpstreamReply("TA studies rate limits in public transport systems."), false);
  assert.equal(isTransientUpstreamReply("HTTP 429 is a status code that TA documented for the team."), false);
  assert.equal(isTransientUpstreamReply('{"error":{"code":429,"status":"THROTTLED"}}'), true);
  assert.equal(isTransientUpstreamReply('{"retryable":false,"status":400,"error":{"code":"BAD_REQUEST"}}'), false);
  assert.equal(
    await handler({ ...groupNonOwner, message: [{ type: "text", data: { text: "[图片]/help" } }] }, "[图片]/help", loadConfig()),
    false,
    "Literal [图片]/help in text segment must not hijack into /help",
  );
  assert.equal(
    await handler({ ...groupNonOwner, message: [{ type: "text", data: { text: "/he[表情]lp" } }] }, "/he[表情]lp", loadConfig()),
    false,
    "Literal /he[表情]lp in text segment must not mutate into /help",
  );
});

// ---------------------------------------------------------------------------
// 5. Wave-1 E Sticker Library & openai-client.mjs cancellation / multi-round regressions
// ---------------------------------------------------------------------------
test("5. Sticker tag catalog, duplicate MD5 Set merge, inFlightSteals cap, openai-client cancelTurn & transitional text clearing", async () => {
  const { loadConfig, saveConfig } = await import("../shared/config.mjs");
  const {
    addStickerFromBuffer,
    listAvailableStickerTags,
    stealStickerSegment,
  } = await import("../shared/stickers.mjs");
  const { OpenAiResponsesClient } = await import("../shared/openai-client.mjs");

  const pngA = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    "base64",
  );
  // 5A: Duplicate MD5 tag Set merge & existed: true + listAvailableStickerTags { builtinTags, extraCustom }
  const first = await addStickerFromBuffer(pngA, {
    name: "测试表情",
    tags: ["开心", "自定义独有标签"],
    from: "chat",
    sourceChat: GROUP_1,
    skipSizeCheck: true,
  });
  assert.equal(first.ok, true);
  assert.equal(first.existed, false);

  const dup = await addStickerFromBuffer(pngA, {
    name: "测试表情",
    tags: ["哈哈", "开心"],
    from: "chat",
    sourceChat: GROUP_1,
    skipSizeCheck: true,
  });
  assert.equal(dup.ok, true);
  assert.equal(dup.existed, true, "Duplicate MD5 must return existed: true");
  const mergedTags = Array.isArray(dup.sticker.tags)
    ? dup.sticker.tags
    : String(dup.sticker.tags || "").split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean);
  assert.deepEqual([...new Set(mergedTags)].sort(), ["哈哈", "开心", "自定义独有标签"].sort());

  const catalog = listAvailableStickerTags();
  assert.ok(Array.isArray(catalog.builtinTags) && catalog.builtinTags.length > 0);
  assert.ok(catalog.extraCustom.includes("自定义独有标签"), `extraCustom must include custom tag, got: ${JSON.stringify(catalog)}`);

  // 5B: inFlightSteals quota reservation caps concurrent steals at stickerStealMaxPerHour
  let releaseDownload;
  const downloadGate = new Promise((r) => { releaseDownload = r; });
  const imgServer = http.createServer(async (_req, res) => {
    await downloadGate;
    res.writeHead(200, { "Content-Type": "image/png" });
    res.end(pngA);
  });
  await new Promise((r) => imgServer.listen(0, "127.0.0.1", r));
  try {
    const imgPort = imgServer.address().port;
    saveConfig({
      ...loadConfig(),
      stickerStealEnabled: true,
      stickerStealFromGroups: true,
      stickerStealMaxPerHour: 1,
    });
    const url = `http://127.0.0.1:${imgPort}/s.png`;
    const p1 = stealStickerSegment({ data: { url } }, { sourceChat: GROUP_1, isGroup: true });
    // While p1 is in-flight, p2 MUST immediately hit hourly_cap via inFlightSteals reservation!
    const p2 = await stealStickerSegment({ data: { url } }, { sourceChat: GROUP_1, isGroup: true });
    assert.equal(p2.ok, false);
    assert.equal(p2.reason, "hourly_cap", `Expected inFlightSteals hourly_cap, got: ${JSON.stringify(p2)}`);
    releaseDownload();
    await p1;
  } finally {
    await new Promise((r) => imgServer.close(r));
  }

  // 5C: openai-client cancelTurn returns { cancelled: true, timedOut: false } & preserves Round-0 mergedUsage
  // AND 5D: Round-0 transitional text is cleared when Round-1 final tool round returns empty text
  let mode = "cancel";
  let round = 0;
  let round1StartedResolve;
  const round1Started = new Promise((r) => { round1StartedResolve = r; });

  const oaiServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      round += 1;
      if (mode === "cancel") {
        if (round === 1) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            id: "resp_cancel_r0",
            model: "gpt-5.4",
            status: "completed",
            output: [
              { type: "message", content: [{ type: "output_text", text: "正在查询..." }] },
              { type: "function_call", call_id: "call_1", name: "memory_query_person", arguments: JSON.stringify({ personRef: "测试甲" }) },
            ],
            usage: { input_tokens: 400, output_tokens: 50, total_tokens: 450, output_tokens_details: { reasoning_tokens: 20 } },
          }));
          return;
        }
        // Round 2 hangs until client.cancelTurn(sid) aborts it
        round1StartedResolve();
        req.on("close", () => { try { res.end(); } catch {} });
        return;
      }
      // mode === "clear_transitional"
      if (round === 1) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: "resp_trans_r0",
          model: "gpt-5.4",
          status: "completed",
          output: [
            { type: "message", content: [{ type: "output_text", text: "让我先查一下档案..." }] },
            { type: "function_call", call_id: "call_2", name: "memory_query_person", arguments: JSON.stringify({ personRef: "测试甲" }) },
          ],
          usage: { input_tokens: 300, output_tokens: 40, total_tokens: 340 },
        }));
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: "resp_trans_r1",
          model: "gpt-5.4",
          status: "completed",
          output: [{ type: "message", content: [{ type: "output_text", text: "" }] }],
          usage: { input_tokens: 350, output_tokens: 10, total_tokens: 360 },
        }));
      }
    });
  });
  await new Promise((r) => oaiServer.listen(0, "127.0.0.1", r));
  try {
    const oaiPort = oaiServer.address().port;
    saveConfig({
      ...loadConfig(),
      botQQ: BOT_QQ,
      agentBackend: "openai",
      openaiBaseUrl: `http://127.0.0.1:${oaiPort}/v1`,
      openaiApiKey: "sk-test-audit",
      openaiModel: "gpt-5.4",
      openaiFastModel: "gpt-5.4-mini",
    });

    const client = new OpenAiResponsesClient({ log: () => {} });
    const dummyTools = {
      definitions: [{ type: "function", name: "memory_query_person", description: "query", parameters: { type: "object", properties: {} } }],
      dispatch: () => ({ status: 200, body: { ok: true, person: { userId: USER_A } } }),
    };

    // 5C: cancelTurn during Round 2 preserves Round-0 mergedUsage and reports cancelled: true, timedOut: false
    mode = "cancel";
    round = 0;
    const sid1 = await client.createSession({ model: "gpt-5.4" });
    const pendingPrompt = client.prompt(sid1, "查一下测试甲", { memoryTools: dummyTools, timeoutMs: 10_000 });
    await round1Started;
    assert.equal(client.cancelTurn(sid1), true, "cancelTurn must abort active request");
    const cancelRes = await pendingPrompt;
    assert.equal(cancelRes.cancelled, true, `Expected cancelled: true, got: ${JSON.stringify(cancelRes)}`);
    assert.equal(cancelRes.timedOut, false, `Expected timedOut: false, got: ${JSON.stringify(cancelRes)}`);
    assert.equal(cancelRes.usage?.inputTokens, 400, "cancelTurn must preserve Round-0 mergedUsage");
    assert.equal(cancelRes.usage?.thoughtTokens, 20, "cancelTurn must preserve Round-0 thoughtTokens");

    // 5D: Round-0 transitional text cleared on empty final tool round
    mode = "clear_transitional";
    round = 0;
    const sid2 = await client.createSession({ model: "gpt-5.4" });
    const clearRes = await client.prompt(sid2, "查一下测试甲", { memoryTools: dummyTools, timeoutMs: 10_000 });
    assert.equal(clearRes.text, "", `Round-0 transitional text must be cleared on empty final round, got: ${JSON.stringify(clearRes.text)}`);
  } finally {
    await new Promise((r) => oaiServer.close(r));
  }

  // 5E: Persona Wall separates explicit no_memory_users from silent blacklist blockedUsers
  const { blockUser, unblockUser } = await import("../shared/safety-guard.mjs");
  const { getPersonaOverview, getPersonaPerson, setNoMemoryUser, isNoMemoryUser, savePersonaPerson } = await import("../shared/memory.mjs");
  const uidBlk = "10000981";
  blockUser(uidBlk, { category: "manual", reason: "test-blacklist" });
  try {
    const row1 = getPersonaOverview().find((p) => p.qq === uidBlk);
    assert.ok(row1);
    assert.equal(row1.noMemory, false);
    assert.equal(row1.isBlocked, true);
    assert.match(row1.blockReason, /手动.*test-blacklist/);
    assert.equal(getPersonaPerson(uidBlk)?.person?.noMemory, false);
    assert.equal(getPersonaPerson(uidBlk)?.person?.isBlocked, true);
    assert.equal(isNoMemoryUser(uidBlk), true);
    assert.match(savePersonaPerson(uidBlk, { nickname: "测试" }).message, /静默黑名单/);
    const offRes = setNoMemoryUser(uidBlk, false, { protectOwner: true });
    assert.equal(offRes.isBlocked, true);
  } finally {
    unblockUser(uidBlk);
    setNoMemoryUser(uidBlk, false);
  }

  // 5F: readonly memory tools normalize structured argument aliases and reject missing personRef with ok=false
  const { queryPerson } = await import("../shared/memory-readonly-query.mjs");
  const { appendChatLog, saveMemory, getDb, getActiveBotId } = await import("../shared/memory.mjs");
  const uidAlias = "10000982";
  appendChatLog({ chatKey: GROUP_1, senderId: uidAlias, senderName: "小测试员", botId: BOT_QQ, text: "我在养一只AI宠物叫小糯米" });
  const savedAlias = saveMemory({ scope: GROUP_1, subject: "小测试员", aboutQQ: uidAlias, speakerQQ: uidAlias, content: "小测试员在养一只AI宠物叫小糯米", tier: 0 });
  const roCtx = { db: getDb(), botId: getActiveBotId(), chatKey: GROUP_1, requesterId: uidAlias, requesterIds: [uidAlias], ownerQQ: OWNER_QQ, allowedScopes: [GROUP_1] };
  assert.equal(queryPerson(roCtx, { purpose: "intro" }).ok, false);
  assert.equal(queryPerson(roCtx, { purpose: "intro" }).reason, "missing_person_ref");
  const normRes = queryPerson(roCtx, { name: "小测试员", qq: uidAlias, purpose: "intro" });
  assert.equal(normRes.ok, true);
  assert.equal(normRes.status, "resolved");
  assert.ok(normRes.memories.some((m) => m.id === savedAlias.id));

  // 5G: Codex post-audit edge cases (strict types, conflict rejection, timeSpec lifting, identity minimal fields, P0 account guard)
  const { queryEvent, queryEvidence } = await import("../shared/memory-readonly-query.mjs");
  const { MEMORY_READONLY_TOOLS } = await import("../shared/memory-tool-schemas.mjs");
  const { memoryUserAllowed } = await import("../shared/memory-access.mjs");
  const { archivePerson } = await import("../shared/memory-privacy.mjs");

  const schemaDump = JSON.stringify(MEMORY_READONLY_TOOLS);
  for (const forbiddenPhrase of ["你还记得我吗", "流体力学", "聚餐", "do you remember me", "when is X", "e.g."]) {
    assert.equal(schemaDump.includes(forbiddenPhrase), false, `Schema must not contain example phrase: ${forbiddenPhrase}`);
  }
  assert.equal(queryPerson(roCtx, { personRef: uidAlias, qq: "77777777" }).reason, "conflicting_person_ref");
  assert.equal(queryPerson(roCtx, { qq: uidAlias, userId: "77777777" }).reason, "conflicting_person_ref");
  assert.equal(queryPerson(roCtx, { qq: "小测试员" }).reason, "invalid_person_ref_type");
  assert.equal(queryPerson(roCtx, { personRef: [uidAlias] }).reason, "invalid_person_ref_type");
  assert.equal(queryPerson(roCtx, { qq: 9007199254740993 }).reason, "invalid_person_ref_type");
  assert.equal(queryPerson(roCtx, { personRef: uidAlias, purpose: "wrong" }).reason, "invalid_purpose");
  assert.equal(queryEvidence(roCtx, { memoryId: true }).reason, "invalid_evidence_id");
  assert.equal(queryEvidence(roCtx, {}).reason, "missing_evidence_ids");
  assert.equal(queryEvent(roCtx, { year: 2010, qq: uidAlias }).reason, "invalid_calendar_date");
  assert.equal(queryEvent(roCtx, { dayPart: "morning", qq: uidAlias }).reason, "empty_time_spec");
  assert.equal(queryEvent(roCtx, { weekday: 2, qq: uidAlias }).reason, "invalid_unit_combination");
  const offsetLifted = queryEvent(roCtx, { offset: -60, qq: uidAlias });
  assert.equal(offsetLifted.ok, true);
  assert.equal(offsetLifted.memories.length, 0);
  assert.equal(queryEvent(roCtx, { timeSpec: false, qq: uidAlias }).reason, "time_spec_must_be_object");
  assert.equal(queryEvent(roCtx, { date: "2027-01-01", bad: 1 }).reason, "unknown_tool_argument");
  assert.equal(queryEvent(roCtx, { timeSpec: { unit: "day", offset: 0 }, date: "2000-01-01" }).reason, "conflicting_time_spec");

  getDb().prepare(`
    INSERT INTO memory_relations (bot_id, chat_key, subj_name, subj_qq, pred, obj_name, obj_qq, speaker_qq, quote, created_at, obsolete, source)
    VALUES (?, ?, '小测试员', ?, '同组搭档', '搭档乙', '10000983', ?, '我们是同组搭档', ?, 0, 'manual')
  `).run(BOT_QQ, GROUP_1, uidAlias, uidAlias, Date.now());
  const idMinimal = queryPerson(roCtx, { personRef: uidAlias, purpose: "identity" });
  assert.equal(idMinimal.ok, true);
  assert.equal(idMinimal.relations, undefined);
  assert.equal(idMinimal.person?.relationship, undefined);
  assert.equal(idMinimal.person?.handle, undefined);

  assert.equal(setNoMemoryUser(uidAlias, "false").reason, "invalid_enabled_type");
  assert.throws(() => archivePerson(getDb(), uidAlias, {}), /explicit botId/);
  assert.throws(() => archivePerson(getDb(), uidAlias, { allowAllAccounts: "yes" }), /explicit botId/);
  const eqpBefore = getDb().prepare(
    "EXPLAIN QUERY PLAN SELECT 1 FROM chat_log INDEXED BY idx_chat_bot_sender_chat_vis WHERE bot_id=? AND sender_id=? AND memory_visible!=0 AND chat_key<? LIMIT 1",
  ).all(BOT_QQ, uidAlias, GROUP_1);
  assert.match(JSON.stringify(eqpBefore), /idx_chat_bot_sender_chat_vis \(bot_id=\? AND sender_id=\? AND chat_key<\?\)/);
  const uidSync = "10000984";
  assert.equal(setNoMemoryUser(uidSync, true).ok, true);
  assert.equal(memoryUserAllowed(uidSync), false);
  assert.equal(setNoMemoryUser(uidSync, false).ok, true);
  assert.equal(memoryUserAllowed(uidSync), true);

  const otherBot = "98765432";
  const uidCross = "10000985";
  getDb().prepare(`
    INSERT INTO memories (bot_id, scope, subject, about_qq, speaker_qq, content, created_at, tier, obsolete)
    VALUES (?, ?, '跨号成员', ?, ?, '另一账号下的有效记忆', ?, 0, 0)
  `).run(otherBot, GROUP_1, uidCross, uidCross, Date.now());
  const savedCfgSnap = loadConfig();
  try {
    saveConfig({ ...savedCfgSnap, botQQ: "" });
    const failClosed = setNoMemoryUser(uidCross, true);
    assert.equal(failClosed.ok, false);
    assert.equal(failClosed.reason, "account_unavailable");
    const otherMemRow = getDb().prepare("SELECT obsolete FROM memories WHERE bot_id=? AND about_qq=?").get(otherBot, uidCross);
    assert.equal(otherMemRow.obsolete, 0);
  } finally {
    saveConfig(savedCfgSnap);
    getDb();
  }
});
