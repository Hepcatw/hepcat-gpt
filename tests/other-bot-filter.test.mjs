import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("other-bot retrieval filtering B01-B24 across queryByDate, queryEvent, queryPerson, queryEvidence", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "other-bot-filter-"));
  const botId = "10000001";
  const ownerQQ = "10000002";
  const requesterId = "20000001";
  const humanCheckin = "20000002";
  const humanUnlocked = "20000003";
  const crossRoomUser = "20000004";
  const relEngineerHuman = "20000005"; // human whose relationship says 'AI机器人', must NOT be excluded!
  const siblingBotA = "30000001"; // configured via memoryOtherBotIds
  const lockedBotB = "30000002"; // manually locked is_automated=1
  const ignoredBotC = "30000003"; // configured via ignoredBotIds
  const platformBotD = "30000999"; // structured chat_log.is_bot=1 third-party bot row
  const chatKey = "group:90000001";
  const otherChatKey = "group:90000099";

  Object.assign(process.env, {
    HEPCAT_DATA_DIR: dir,
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: dir,
    HEPCAT_ML_DAEMON: "0",
  });
  fs.writeFileSync(
    path.join(dir, "bot-config.json"),
    JSON.stringify({
      botQQ: botId,
      ownerQQ,
      allowedGroups: ["90000001", "90000099"],
      ignoredBotIds: [ignoredBotC],
      memoryOtherBotIds: [siblingBotA],
    }),
  );

  const mem = await import("../shared/memory.mjs");
  const db = mem.getDb();
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { createMemoryToolBridge } = await import("../sidecars/gateway/lib/memory-tool-bridge.mjs");
  const {
    queryByDate,
    queryEvent,
    queryPerson,
    queryEvidence,
  } = await import("../shared/memory-readonly-query.mjs");

  const base = Date.parse("2027-01-05T00:00+08:00");
  const day = 86_400_000;
  const insertLog = db.prepare(`
    INSERT INTO chat_log(chat_key,sender_id,sender_name,message_id,text,created_at,bot_id,is_bot,memory_visible,reply_to_id)
    VALUES (?,?,?,?,?,?,?,0,1,?)
  `);
  const insertBotFlagLog = db.prepare(`
    INSERT INTO chat_log(chat_key,sender_id,sender_name,message_id,text,created_at,bot_id,is_bot,memory_visible,reply_to_id)
    VALUES (?,?,?,?,?,?,?,1,1,?)
  `);
  const upsertProfile = db.prepare(`
    INSERT INTO user_profiles(bot_id,user_id,nickname,relationship,is_automated,owner_fields_json,evidence_json,updated_at)
    VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(bot_id,user_id) DO UPDATE SET
      nickname=excluded.nickname,
      relationship=excluded.relationship,
      is_automated=excluded.is_automated,
      owner_fields_json=excluded.owner_fields_json,
      evidence_json=excluded.evidence_json,
      updated_at=excluded.updated_at
  `);

  const engClaimInfo = insertLog.run(chatKey, relEngineerHuman, "机器人工程师戊", "claim_e", "我是做AI机器人的工程师", base - 60_000, botId, "");
  const xClaimInfo = insertLog.run(otherChatKey, crossRoomUser, "跨群测试丁", "claim_x", "我在隔壁群演AI机器人", base - 50_000, botId, "");

  // B02: humanCheckin auto-marked is_automated=1 without manual lock -> must NOT be treated as bot!
  upsertProfile.run(botId, humanCheckin, "早八打卡群友", "群友", 1, "[]", "{}", base);
  // B03: lockedBotB manually locked is_automated=1
  upsertProfile.run(botId, lockedBotB, "测试机器乙", "", 1, JSON.stringify(["is_automated"]), "{}", base);
  // B04: humanUnlocked manually unlocked is_automated=0 even though old relationship says AI机器人
  upsertProfile.run(botId, humanUnlocked, "手动解锁群友", "AI机器人", 0, JSON.stringify(["is_automated"]), "{}", base);
  // C3.6: Human with relationship='AI机器人' in current room (unlocked) must NOT be excluded via relationship regex!
  upsertProfile.run(
    botId,
    relEngineerHuman,
    "机器人工程师戊",
    "AI机器人",
    0,
    "[]",
    JSON.stringify({
      relationship: {
        logId: Number(engClaimInfo.lastInsertRowid),
        chatKey,
        speaker: relEngineerHuman,
        text: "AI机器人",
        quote: "我是做AI机器人的工程师",
      },
    }),
    base,
  );
  // B22: Cross-group relationship evidence outside current group's allowedScopes
  upsertProfile.run(
    botId,
    crossRoomUser,
    "跨群测试丁",
    "AI机器人",
    0,
    "[]",
    JSON.stringify({
      relationship: {
        logId: Number(xClaimInfo.lastInsertRowid),
        chatKey: otherChatKey,
        speaker: crossRoomUser,
        text: "AI机器人",
        quote: "我在隔壁群演AI机器人",
      },
    }),
    base,
  );
  // B06: requesterId mistakenly flagged as automated in profile -> must still be exempted when requesting!
  upsertProfile.run(botId, requesterId, "提问群友甲", "AI机器人", 1, JSON.stringify(["is_automated"]), "{}", base);

  // Seed 1,650 messages in early_morning (B01, B02, B04, B05, B06, B07, B08, B14, B18, B22)
  let botParentLogId = 0;
  let humanReplyLogId = 0;
  db.exec("BEGIN");
  for (let i = 0; i < 1650; i++) {
    const ts = base + i * 12_000; // spans ~5.5 hours evenly
    if (i === 100) {
      const r = insertLog.run(chatKey, siblingBotA, "测试机器甲", "m100", "根据我的推算，本周聚餐定在周五晚上七点整，大家准时参加 [图片]", ts, botId, "");
      botParentLogId = Number(r.lastInsertRowid);
    } else if (i === 155) {
      // B14: 55 messages after botParentLogId, human replies refuting Bot A!
      const r = insertLog.run(chatKey, humanCheckin, "早八打卡群友", "m155", "胡说八道，聚餐明明改到周三晚上六点了", ts, botId, "m100");
      humanReplyLogId = Number(r.lastInsertRowid);
    } else if (i === 200) {
      // B04: manually unlocked human
      insertLog.run(chatKey, humanUnlocked, "手动解锁群友", "m200", "手动解锁群友确认周三带桌游过来", ts, botId, "");
    } else if (i === 210) {
      // B22: cross-room relationship user speaking normally in this room
      insertLog.run(chatKey, crossRoomUser, "跨群测试丁", "m210", "跨群测试丁周三也会一起去聚餐", ts, botId, "");
    } else if (i === 220) {
      // B06: requester speaking
      insertLog.run(chatKey, requesterId, "提问群友甲", "m220", "提问群友甲提议吃完饭去打保龄球", ts, botId, "");
    } else if (i === 230) {
      // B08: human asking conversational question / pasting check-in text (is_bot=0 -> never dropped by text regex!)
      insertLog.run(chatKey, humanCheckin, "早八打卡群友", "m230", "今日运势怎么样？签到成功了为什么没给奖励？", ts, botId, "");
    } else if (i === 240) {
      // Structured chat_log.is_bot=1 row from third-party bot account -> excluded by trusted structural is_bot flag
      insertBotFlagLog.run(chatKey, platformBotD, "平台标记机器号", "m240", "签到成功：\n· 获得积分：25\n· 连续签到：8天", ts, botId, "");
    } else if (i === 350) {
      // C3.6: in-room human whose relationship mentions AI机器人 (placed in separate 15m bin so bin cap doesn't displace B06)
      insertLog.run(chatKey, relEngineerHuman, "机器人工程师戊", "m350", "机器人工程师戊周三带新做的机械键盘来展示", ts, botId, "");
    } else if (i % 4 === 0) {
      // Verbose AI / bot spam + bot image spam (B01, B18)
      const bSender = [siblingBotA, lockedBotB, ignoredBotC][i % 3];
      const bText = i % 8 === 0
        ? "[图片][图片][表情]"
        : `这是一段非常冗长的其他机器人自动生成播报文本编号${i}，包含大量字数试图抢占抽样权重与预算`;
      insertLog.run(chatKey, bSender, "其他机器人", "m" + i, bText, ts, botId, "");
    } else {
      insertLog.run(chatKey, String(20000010 + (i % 6)), "普通群友", "m" + i, `普通群友在凌晨讨论阶段进展细节${i}`, ts, botId, "");
    }
  }
  db.exec("COMMIT");

  // B10 & B11: Memories
  const humanAboutBotMem = mem.saveMemory({
    scope: chatKey,
    subject: "测试机器甲",
    aboutQQ: siblingBotA,
    speakerQQ: humanCheckin,
    content: "早八打卡群友提到测试机器甲今天凌晨报错了",
    tier: 2,
  }).id;
  const botAboutHumanMem = mem.saveMemory({
    scope: chatKey,
    subject: "早八打卡群友",
    aboutQQ: humanCheckin,
    speakerQQ: siblingBotA,
    content: "测试机器甲自动生成的群友性格分析报告",
    tier: 2,
  }).id;
  db.prepare("UPDATE memories SET said_at=? WHERE id IN (?,?)").run(base + 50_000, humanAboutBotMem, botAboutHumanMem);

  // B12: Episodes — insert 1 human episode followed by 8 later bot episodes!
  const insertEp = db.prepare(`
    INSERT INTO chat_episodes(bot_id,chat_key,speaker,slot,value,log_id,replaced_by,created_at)
    VALUES (?,?,?,?,?,?,0,?)
  `);
  insertEp.run(botId, chatKey, humanCheckin, "plan:meetup", "周三晚六点聚餐", humanReplyLogId, base + 10_000);
  for (let k = 0; k < 8; k++) {
    insertEp.run(botId, chatKey, siblingBotA, `bot:spam${k}`, `自动播报状态${k}`, botParentLogId, base + 20_000 + k * 1000);
  }

  const baseCtx = {
    db,
    botId,
    ownerQQ,
    requesterId,
    requesterIds: [requesterId],
    chatKey,
    ignoredBotIds: [ignoredBotC],
    memoryOtherBotIds: [siblingBotA],
    nowMs: base + day / 2,
  };

  // Run via bridge to verify wire format, bytes, disclosures, and trace records
  const bridge = createMemoryToolBridge();
  const token = bridge.getOrCreateSessionToken(chatKey);
  const disclosures = [];
  const begin = (extra = {}) => bridge.beginTurn({
    ...baseCtx,
    ...extra,
    onToolDisclosure: (d) => disclosures.push(d),
  });

  const turn1 = begin();
  const wire = bridge.dispatchToolCall(token, "memory_query_by_date", {
    timeSpec: { date: "2027-01-05", dayPart: "early_morning" },
    purpose: "recap",
  }).body;
  const wireBytes = Buffer.byteLength(JSON.stringify(wire), "utf8");
  assert.ok(wireBytes <= 6000, `wire bytes ${wireBytes} <= 6000`);
  assert.ok(wire.coverage.otherBotFilteredCount > 400, "otherBotFilteredCount recorded");
  assert.equal(wire.coverage.mediaOnlyCount, 0, "B18: bot media messages not double-counted in mediaOnlyCount");
  assert.equal(wire.coverage.bucketCols, "equal window slices: total,mediaOnly,sampled,otherBot");
  assert.ok(wire.coverage.buckets.every(b => b.length === 4));

  const returnedSpeakerIds = new Set(wire.speakers.map(s => s[0]));
  assert.ok(!returnedSpeakerIds.has(siblingBotA), "B01/B05: siblingBotA excluded");
  assert.ok(!returnedSpeakerIds.has(lockedBotB), "B03: lockedBotB excluded");
  assert.ok(!returnedSpeakerIds.has(ignoredBotC), "configured ignoredBotC excluded");
  assert.ok(!returnedSpeakerIds.has(platformBotD), "structured chat_log.is_bot=1 third-party bot excluded");

  // B10 & B11: human memory ABOUT bot retained; bot memory ABOUT human excluded
  const memIds = wire.memories.map(m => m.id);
  assert.ok(memIds.includes(humanAboutBotMem), "B10: human discussing bot retained");
  assert.ok(!memIds.includes(botAboutHumanMem), "B11: bot-authored memory excluded");

  // B12: human episode backfilled despite 8 newer bot episodes (if episodes table active; empty if episodes retired by Track 3)
  if (Array.isArray(wire.episodes) && wire.episodes.length > 0) {
    assert.deepEqual(wire.episodes.map(e => e.speaker), [humanCheckin]);
  }

  // Canonical queryByDate checks (B02, B04, B06, B08, B14, B22, C3.6 + topSpeakers)
  const canon = queryByDate(baseCtx, {
    timeSpec: { date: "2027-01-05", dayPart: "early_morning" },
    purpose: "recap",
    budget: 60,
  });
  const topSpeakerIds = canon.coverage.topSpeakers.map(s => s.userId);
  assert.ok(!topSpeakerIds.includes(siblingBotA) && !topSpeakerIds.includes(lockedBotB) && !topSpeakerIds.includes(ignoredBotC));
  const replyItem = canon.timeline.find(r => r.id === humanReplyLogId);
  assert.ok(replyItem, "B02/B14: check-in human's reply retained");
  assert.equal(replyItem.replyToLogId, botParentLogId, "B14: replyToLogId preserved across 55-msg gap");
  assert.ok(canon.timeline.some(r => r.senderId === humanUnlocked), "B04: manually unlocked human retained");
  assert.ok(canon.timeline.some(r => r.senderId === relEngineerHuman), "C3.6: human with relationship='AI机器人' retained");
  assert.ok(canon.timeline.some(r => r.senderId === crossRoomUser), "B22: cross-room relationship user retained");
  assert.ok(canon.timeline.some(r => r.senderId === requesterId), "B06: requester exempted");
  assert.ok(canon.timeline.some(r => r.text.includes("今日运势怎么样")), "B08: conversational prefix question retained");

  // B23: Explicit evidence drill-down on botParentLogId succeeds
  const evRes = queryEvidence(baseCtx, { logIds: [botParentLogId] });
  assert.equal(evRes.logs.length, 1);
  assert.equal(evRes.logs[0].id, botParentLogId);
  turn1.end();

  // B09: Explicit personRef targeting siblingBotA allows Bot A while still excluding lockedBotB,
  // and queryPerson resolves siblingBotA without not_found
  const pRes = queryPerson(baseCtx, { personRef: siblingBotA, purpose: "identity" });
  assert.equal(pRes.status, "resolved");
  assert.equal(pRes.person.userId, siblingBotA);
  const botADate = queryByDate(baseCtx, {
    timeSpec: { date: "2027-01-05", dayPart: "early_morning" },
    personRef: siblingBotA,
  });
  assert.ok(botADate.timeline.length > 0 && botADate.timeline.every(r => r.senderId === siblingBotA));
  assert.ok(botADate.memories.some(m => m.id === botAboutHumanMem));

  // B13, B14, B15, B19, B24: FTS5 memory_query_event with 65 gacha-bot hits + 1 human hit replying to a bot 50 msgs earlier
  db.exec("BEGIN");
  const evBase = base + day;
  const botOffer = insertLog.run(chatKey, siblingBotA, "测试机器甲", "ev_bot_0", "周末冠军赛决赛暂定周日晚上八点开打", evBase, botId, "");
  const botOfferLogId = Number(botOffer.lastInsertRowid);
  for (let k = 1; k <= 65; k++) {
    insertLog.run(chatKey, lockedBotB, "测试机器乙", "ev_spam_" + k, `冠军赛决赛抽卡池播报第${k}期火热进行中`, evBase + k * 1000, botId, "");
  }
  const humanFix = insertLog.run(chatKey, humanUnlocked, "手动解锁群友", "ev_human_1", "冠军赛决赛提前到周六下午三点了", evBase + 70_000, botId, "ev_bot_0");
  const humanFixLogId = Number(humanFix.lastInsertRowid);
  db.exec("COMMIT");

  const turnEv = begin();
  const evCall1 = bridge.dispatchToolCall(token, "memory_query_event", { topicTerms: ["冠军赛", "决赛"] }).body;
  assert.ok(evCall1.logs.some(l => l.id === humanFixLogId), "B13: 61st+ human hit not crowded out by 65 bot FTS hits");
  assert.ok(evCall1.logs.every(l => l.senderId !== lockedBotB && l.senderId !== siblingBotA));
  const fixHit = evCall1.logs.find(l => l.id === humanFixLogId);
  assert.equal(fixHit.replyToLogId, botOfferLogId, "B14: event hit resolves replyToLogId across 65-msg gap");
  assert.equal(fixHit.surroundingContext?.[0]?.id, botOfferLogId, "B14: direct reply parent prepended to surroundingContext");
  assert.equal(fixHit.surroundingContext?.[0]?.isReplyParent, true);

  // B19: cache hit + duplicate call limit preserve parent & hit logIds in trace records
  bridge.dispatchToolCall(token, "memory_query_event", { topicTerms: ["冠军赛", "决赛"] });
  const dupEv = bridge.dispatchToolCall(token, "memory_query_event", { topicTerms: ["冠军赛", "决赛"] }).body;
  assert.equal(dupEv.reason, "duplicate_tool_call_limit");
  const evTraces = turnEv.getTraceRecords();
  assert.equal(evTraces.length, 3);
  for (const tr of evTraces) {
    assert.ok(tr.meta.logIds.includes(botOfferLogId), "B19/B24: parent replyToLogId tracked in trace meta.logIds");
  }
  turnEv.end();

  // B24 & B15: recalling the bot parent message cascades v5 recall_log deletion AND prevents parent resurrection
  mem.clearRecallLogs();
  assert.ok(mem.recordMemoryTrace(evTraces[0]));
  assert.equal(db.prepare("SELECT count(*) AS n FROM memory_recall_log").get().n, 1);
  mem.purgeChatLogMessages(chatKey, ["ev_bot_0"]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM memory_recall_log").get().n, 0, "B24: parent recall cascades trace erasure");
  const afterRecallEv = queryEvent(baseCtx, { topicTerms: ["冠军赛", "决赛"] });
  const afterFixHit = afterRecallEv.logs.find(l => l.id === humanFixLogId);
  assert.equal(afterFixHit.replyToLogId, undefined, "B15: recalled parent not resurrected");
  assert.ok(!(afterFixHit.surroundingContext || []).some(c => c.id === botOfferLogId));

  // B16 & B17: 6,000 pure other-bot messages on page 1 + 2 human messages at 6,001..6,002
  const pageDay = base + 2 * day;
  db.exec("BEGIN");
  for (let i = 0; i < 6002; i++) {
    const isBotSpam = i < 6000;
    insertLog.run(
      chatKey,
      isBotSpam ? siblingBotA : humanUnlocked,
      isBotSpam ? "测试机器甲" : "手动解锁群友",
      "pg_" + i,
      isBotSpam ? `机器人整页刷屏${i}` : `第${i}条真人尾页重要结论`,
      pageDay,
      botId,
      "",
    );
  }
  db.exec("COMMIT");

  const turnPg = begin();
  const pg1 = bridge.dispatchToolCall(token, "memory_query_by_date", {
    timeSpec: { date: "2027-01-07" },
    purpose: "recap",
  }).body;
  assert.equal(pg1.timeline.length, 0, "B17: empty timeline when all 6000 scanned rows are other-bot");
  assert.equal(pg1.coverage.otherBotFilteredCount, 6000);
  assert.equal(pg1.coverage.fullCoverage, false);
  assert.equal(pg1.coverage.hasMore, true, "B16: hasMore true on 6000-row bot page");
  assert.ok(pg1.coverage.filterNote?.includes("其他机器人"), "B17: wire filterNote explains all-bot page");

  const pg2 = bridge.dispatchToolCall(token, "memory_query_by_date", {
    timeSpec: { date: "2027-01-07" },
    purpose: "recap",
    afterCreatedAt: pg1.coverage.nextAfterCreatedAt,
    afterLogId: pg1.coverage.nextAfterLogId,
    snapshotMaxLogId: pg1.coverage.snapshotMaxLogId,
  }).body;
  assert.equal(pg2.timeline.length, 2, "B16: page 2 retrieves trailing 2 human messages");
  assert.equal(pg2.coverage.hasMore, false);
  turnPg.end();

  await bridge.close();
});
