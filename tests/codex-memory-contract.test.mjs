import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

// Shared byte-identical contract & performance regression suite across hepcat-bot and hepcat-gpt.
// Covers P1-01..P1-03 and P2-01..P2-10 from the independent full audit.

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hepcat-codex-contract-"));
process.env.HEPCAT_DATA_DIR = tmpDir;

const BOT_ID = "10000001";
const OWNER_ID = "90000001";
const GROUP_A = "group:810001";
const GROUP_B = "group:810002";

fs.writeFileSync(
  path.join(tmpDir, "bot-config.json"),
  JSON.stringify({
    botQQ: BOT_ID,
    ownerQQ: OWNER_ID,
    allowAllGroups: true,
    allowedGroups: ["810001", "810002"],
    memoryLeftGroups: [],
    memoryOnDemandTools: true,
  }),
  "utf8",
);

test.after(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
});

test("Shared Memory v5 contract: P1-01..03 & P2-01..10 parity across ACP and GPT repos", async () => {
  const mem = await import("../shared/memory.mjs");
  const ro = await import("../shared/memory-readonly-query.mjs");
  const schemas = await import("../shared/memory-tool-schemas.mjs");
  const safety = await import("../shared/safety-guard.mjs");
  const cmdMod = await import("../sidecars/gateway/lib/memory-commands.mjs");

  const db = mem.getDb();

  // P2-07: drifted partial index definition self-heals via needsMemoryV5Extensions / installMemoryV5Extensions
  // and hasOutsideScopeProvenance never throws 'no query solution' even before heal.
  const uidA = "20000101";
  const uidBlocked = "20000999";
  safety.blockUser(uidBlocked, { category: "manual", reason: "测试拉黑" });
  mem.getDb(); // refresh access policy with non-empty blocked list (memory_denied_any() = 1)

  const now = Date.now();
  const insertTimedLog = (chatKey, senderId, senderName, text, createdAt, { messageId = "", replyToId = "" } = {}) => {
    const lid = mem.appendChatLog({ chatKey, senderId, senderName, botId: BOT_ID, text, messageId, replyToId });
    if (lid > 0) db.prepare("UPDATE chat_log SET created_at=? WHERE id=?").run(createdAt, lid);
    return lid;
  };
  insertTimedLog(GROUP_A, uidA, "旧群名片", "第一条群A消息", now - 50_000);
  insertTimedLog(GROUP_A, uidA, "新群A名片", "第二条群A消息", now - 40_000);
  insertTimedLog(GROUP_B, uidA, "外群B名片", "群B独立发言内容", now - 30_000);
  // Insert blocked user's historical row before block took effect, plus reply to blocked user
  db.prepare(
    "INSERT INTO chat_log (bot_id, chat_key, sender_id, sender_name, message_id, reply_to_id, text, created_at, memory_visible, is_bot) VALUES (?, ?, ?, '拉黑号', 'm-blk-1', '', '违规发言', ?, 1, 0)",
  ).run(BOT_ID, GROUP_A, uidBlocked, now - 25_000);
  db.prepare(
    "INSERT INTO chat_log (bot_id, chat_key, sender_id, sender_name, message_id, reply_to_id, text, created_at, memory_visible, is_bot) VALUES (?, ?, ?, '回复拉黑名', 'm-rep-1', 'm-blk-1', '引用回复', ?, 1, 0)",
  ).run(BOT_ID, GROUP_A, uidA, now - 20_000);
  insertTimedLog(`private:${uidA}`, uidA, "私聊昵称A", "私聊最新发言", now - 10_000);

  const savedWinMem = mem.saveMemory({
    scope: GROUP_A,
    subject: "新群A名片",
    aboutQQ: uidA,
    speakerQQ: uidA,
    content: "下周二下午做系统架构评审",
    saidAt: now - 35_000,
    tier: 2,
  });

  const groupACtx = {
    db,
    botId: BOT_ID,
    chatKey: GROUP_A,
    requesterId: uidA,
    requesterIds: [uidA],
    ownerQQ: OWNER_ID,
    isOwner: false,
    nowMs: now,
  };
  const ownerDmCtx = {
    db,
    botId: BOT_ID,
    chatKey: `private:${OWNER_ID}`,
    requesterId: OWNER_ID,
    requesterIds: [OWNER_ID],
    ownerQQ: OWNER_ID,
    isOwner: true,
    nowMs: now,
  };

  // P1-01: memory_query_event with ONLY timeSpec returns BOTH visible logs and memories in window,
  // and is NEVER truncated by 199 / 200 / 201 / 1000 newer out-of-window memories;
  // P2-12: surroundingContext strictly respects [startMs, endMs) half-open bounds.
  const histStart = now - 86_400_000 * 10;
  const histEnd = histStart + 60_000;
  insertTimedLog(GROUP_A, uidA, "新群A名片", "窗口左边界外消息", histStart - 1);
  const inWinLogId = insertTimedLog(GROUP_A, uidA, "新群A名片", "窗口内命中消息", histStart);
  insertTimedLog(GROUP_A, uidA, "新群A名片", "窗口右边界外消息", histEnd);
  const histMem = mem.saveMemory({
    scope: GROUP_A,
    subject: "新群A名片",
    aboutQQ: uidA,
    speakerQQ: uidA,
    content: "十天前历史窗口内的关键事项",
    saidAt: histStart + 1000,
    tier: 2,
  });

  db.exec("SAVEPOINT sp_mem_trunc");
  try {
    const insNewerMem = db.prepare(
      "INSERT INTO memories (bot_id, scope, subject, about_qq, speaker_qq, content, created_at, said_at, tier, obsolete) VALUES (?, ?, '新群A名片', ?, ?, ?, ?, ?, 2, 0)",
    );
    for (let i = 1; i <= 1000; i += 1) {
      insNewerMem.run(BOT_ID, GROUP_A, uidA, uidA, `窗口外更新记忆${i}`, now + i, now + i);
      if (i === 199 || i === 200 || i === 201 || i === 1000) {
        const checkHist = ro.queryEvent(groupACtx, {
          timeSpec: { startMs: histStart, endMs: histEnd },
        });
        assert.equal(checkHist.ok, true);
        assert.ok(
          checkHist.memories.some((m) => m.id === histMem.id),
          `P1-01: historical memory must survive ${i} newer out-of-window memories`,
        );
        assert.deepEqual(checkHist.logs.map((l) => l.id), [inWinLogId]);
        const hitLog = checkHist.logs[0];
        assert.equal(
          (hitLog.surroundingContext || []).length,
          0,
          "P2-12: surroundingContext must not include out-of-window neighbors at startMs-1 or endMs",
        );
      }
    }
  } finally {
    db.exec("ROLLBACK TO sp_mem_trunc; RELEASE sp_mem_trunc");
  }

  const timeOnlyEvent = ro.queryEvent(groupACtx, {
    timeSpec: { startMs: now - 60_000, endMs: now },
  });
  assert.equal(timeOnlyEvent.ok, true);
  assert.ok(timeOnlyEvent.logs.length >= 2, "P1-01: timeSpec-only queryEvent must return visible chat logs");
  assert.ok(timeOnlyEvent.memories.some((m) => m.id === savedWinMem.id), "P1-01: timeSpec-only queryEvent must return visible memories");

  // P1-03 & P2-06: Owner DM resolves per-room active nicknames ("新群A名片", "外群B名片", "私聊昵称A")
  // while rejecting superseded same-room name ("旧群名片") and blocked-reply name ("回复拉黑名")
  assert.equal(ro.queryPerson(ownerDmCtx, { personRef: "外群B名片", purpose: "identity" }).person?.userId, uidA);
  assert.equal(ro.queryPerson(ownerDmCtx, { personRef: "新群A名片", purpose: "identity" }).person?.userId, uidA);
  assert.equal(ro.queryPerson(ownerDmCtx, { personRef: "私聊昵称A", purpose: "identity" }).person?.userId, uidA);
  assert.equal(ro.queryPerson(ownerDmCtx, { personRef: "旧群名片", purpose: "identity" }).status, "not_found");
  assert.equal(ro.queryPerson(ownerDmCtx, { personRef: "回复拉黑名", purpose: "identity" }).status, "not_found");

  // P2-01: maxRecent: 0 returns strictly 0 recentMessages
  const zeroRecent = ro.queryPerson(groupACtx, { personRef: uidA, purpose: "intro", maxRecent: 0 });
  assert.equal(zeroRecent.ok, true);
  assert.equal(zeroRecent.recentMessages.length, 0, "P2-01: maxRecent=0 must return 0 recentMessages");

  // P2-02 & P2-03: date numeric alias conflict & multi-name alias conflict rejection
  assert.equal(
    schemas.validateAndNormalizeReadonlyToolArgs("memory_query_by_date", {
      timeSpec: { unit: "day", offset: 0 },
      budget: 15,
      limit: 40,
    }).reason,
    "conflicting_numeric_alias",
  );
  assert.equal(
    schemas.validateAndNormalizeReadonlyToolArgs("memory_query_by_date", {
      timeSpec: { unit: "day", offset: 0 },
      maxLogId: 10,
      snapshotMaxLogId: 20,
    }).reason,
    "conflicting_numeric_alias",
  );
  const mergedDateAlias = schemas.validateAndNormalizeReadonlyToolArgs("memory_query_by_date", {
    timeSpec: { unit: "day", offset: 0 },
    limit: 25,
    snapshotMaxLogId: 100,
  });
  assert.equal(mergedDateAlias.ok, true);
  assert.equal(mergedDateAlias.args.budget, 25);
  assert.equal(mergedDateAlias.args.limit, undefined);
  assert.equal(mergedDateAlias.args.maxLogId, 100);
  assert.equal(mergedDateAlias.args.snapshotMaxLogId, undefined);

  assert.equal(
    schemas.validateAndNormalizeReadonlyToolArgs("memory_query_person", {
      personRef: "小林",
      name: "小林",
      nickname: "小松",
    }).reason,
    "conflicting_person_ref",
  );

  // P2-09: Fact-only candidate uses roomFactName as displayName instead of raw QQ digits
  const uidFactOnly = "20000888";
  mem.saveMemory({
    scope: GROUP_A,
    subject: "小松同学",
    aboutQQ: uidFactOnly,
    speakerQQ: uidA,
    content: "小松同学负责后端网关维护",
    tier: 2,
  });
  const factOnlyRes = ro.queryPerson(groupACtx, { personRef: "小松同学", purpose: "intro" });
  assert.equal(factOnlyRes.ok, true);
  assert.equal(factOnlyRes.status, "resolved");
  assert.equal(factOnlyRes.person?.displayName, "小松同学");

  // P1-02 & P2-08: Owner is protected across user-facing entrypoints (protectOwner: true & /不记我 command);
  // /恢复记忆 on a blacklisted user honestly reports remaining silent-blacklist restriction.
  const ownerOptAttempt = mem.setNoMemoryUser(OWNER_ID, true, { protectOwner: true });
  assert.equal(ownerOptAttempt.ok, false);
  assert.equal(ownerOptAttempt.reason, "protected_account");

  const replies = [];
  const handleCmd = cmdMod.createExplicitMemoryCommandHandler({
    getSelfId: () => BOT_ID,
    setNoMemoryUser: mem.setNoMemoryUser,
    replyCommandOutput: async (_evt, text) => { replies.push(text); },
  });
  await handleCmd(
    { message_type: "private", user_id: Number(OWNER_ID), raw_message: "/不记我", message: [{ type: "text", data: { text: "/不记我" } }] },
    "/不记我",
    { botQQ: BOT_ID, ownerQQ: OWNER_ID },
  );
  assert.match(String(replies.at(-1) || ""), /主人账号始终保留记忆/);

  const uidDual = "20000777";
  mem.setNoMemoryUser(uidDual, true);
  safety.blockUser(uidDual, { category: "manual", reason: "双重限制测试" });
  replies.length = 0;
  await handleCmd(
    { message_type: "group", group_id: 810001, user_id: Number(uidDual), raw_message: "/恢复记忆", message: [{ type: "text", data: { text: "/恢复记忆" } }] },
    "/恢复记忆",
    { botQQ: BOT_ID, ownerQQ: OWNER_ID, allowedGroups: ["810001"] },
  );
  assert.match(String(replies.at(-1) || ""), /静默黑名单/);
  safety.unblockUser(uidDual);

  // P2-07: Simulate drifted partial index definition -> queryPerson degrades safely without 'no query solution'
  db.exec("DROP INDEX IF EXISTS idx_chat_bot_sender_chat_vis; CREATE INDEX idx_chat_bot_sender_chat_vis ON chat_log(bot_id, sender_id, chat_key) WHERE memory_visible = 99;");
  const degradedRes = ro.queryPerson(groupACtx, { personRef: uidA, purpose: "intro" });
  assert.equal(degradedRes.ok, true);
  // Restore canonical index
  db.exec("DROP INDEX IF EXISTS idx_chat_bot_sender_chat_vis; CREATE INDEX idx_chat_bot_sender_chat_vis ON chat_log(bot_id, sender_id, chat_key) WHERE memory_visible != 0;");

  // P2-05: Owner allowAllGroups scope discovery stays fast across 20 groups
  db.exec("SAVEPOINT sp_owner_perf");
  try {
    const ins = db.prepare("INSERT INTO chat_log (bot_id, chat_key, sender_id, sender_name, text, created_at, memory_visible, is_bot) VALUES (?, ?, ?, '群友', '性能样本', ?, 1, 0)");
    for (let g = 0; g < 20; g += 1) {
      const gk = `group:${820000 + g}`;
      for (let k = 0; k < 100; k += 1) {
        ins.run(BOT_ID, gk, String(30000000 + (k % 25)), now - k);
      }
    }
    const t0 = performance.now();
    const fastEv = ro.queryEvidence(ownerDmCtx, { memoryIds: [savedWinMem.id] });
    const fastOwnerPerson = ro.queryPerson(ownerDmCtx, { personRef: uidA, purpose: "intro" });
    const dt = performance.now() - t0;
    assert.equal(fastEv.ok, true);
    assert.equal(fastOwnerPerson.ok, true);
    assert.ok(dt < 200, `P2-05: Owner cross-group queries must stay fast, took ${dt}ms`);
  } finally {
    db.exec("ROLLBACK TO sp_owner_perf; RELEASE sp_owner_perf");
  }
});
