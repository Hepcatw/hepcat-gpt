import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("date wire, coverage, scheduling and disclosure", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "date-wire-"));
  const botId = "10000001", requesterId = "20000002", chatKey = "group:90000001";
  Object.assign(process.env, { HEPCAT_DATA_DIR: dir, ANTIGRAVITY_EXECUTABLE_DATA_DIR: dir, HEPCAT_ML_DAEMON: "0" });
  fs.writeFileSync(path.join(dir, "bot-config.json"), JSON.stringify({ botQQ: botId, allowedGroups: ["90000001"] }));
  const mem = await import("../shared/memory.mjs");
  const db = mem.getDb();
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { createMemoryToolBridge } = await import("../sidecars/gateway/lib/memory-tool-bridge.mjs");
  const { queryByDate, queryEvidence } = await import("../shared/memory-readonly-query.mjs");
  const base = Date.parse("2027-01-02T00:00+08:00"), day = 86400000;
  const ctx = { db, botId, requesterId, chatKey, nowMs: base + day / 2 };
  const args = { timeSpec: { date: "2027-01-02", dayPart: "early_morning" }, purpose: "recap" };
  const insert = db.prepare(`INSERT INTO chat_log(chat_key,sender_id,sender_name,message_id,text,created_at,bot_id,is_bot,memory_visible,reply_to_id)
    VALUES (?,?,?,?,?,?,?,0,1,?)`);
  db.exec("BEGIN");
  for (let i = 0; i < 1650; i++) {
    const minute = i < 600 ? i * 0.6 : 54 + (i - 600) / 15;
    const text = i === 598 ? "不去" : i === 599 ? "取消了" : i % 5 === 0 ? "[表情]" :
      i % 3 === 0 ? "ff0" + "[图片]".repeat(16) : "小组正在讨论下一阶段的活动安排" + i;
    insert.run(chatKey, String(20000010 + (i >= 597 && i < 600 ? i : i % 9)), "测试甲", "m" + i,
      text, base + Math.round(minute * 60000), botId, i === 598 || i === 599 ? "m597" : "");
  }
  db.exec("COMMIT");
  function fact(content, ts, from = "", until = "", start = 0, status = "") {
    const { id } = mem.saveMemory({ scope: chatKey, subject: "测试乙", aboutQQ: requesterId, speakerQQ: requesterId, content, tier: 2 });
    db.prepare("UPDATE memories SET said_at=?,valid_from=?,valid_until=?,event_start_at=?,event_end_at=?,event_status=? WHERE id=?")
      .run(ts, from, until, start, start ? start + 3600000 : 0, status, id);
    return id;
  }
  for (let i = 0; i < 30; i++) fact("常态资料编号" + i, base - day * 10, "2026-12-01");
  const fresh = fact("今天讨论新活动", base + 1000);
  const bridge = createMemoryToolBridge();
  const token = bridge.getOrCreateSessionToken(chatKey);
  const disclosures = [];
  const begin = () => bridge.beginTurn({ ...ctx, onToolDisclosure: d => disclosures.push(d) });
  const turn = begin();
  const call = input => bridge.dispatchToolCall(token, "memory_query_by_date", input).body;
  const wire = call(args);
  const bytes = Buffer.byteLength(JSON.stringify(wire));
  console.log({ bytes, rows: wire.timeline?.length, memories: wire.memories?.length, reason: wire.reason });
  assert.ok(bytes <= 6000 && wire.timeline.length === 45);
  assert.equal(wire.coverage.scannedVisibleMessages, 1650);
  assert.equal(wire.coverage.buckets.length, 24);
  assert.ok(wire.coverage.buckets.every(([, , sampled]) => sampled > 0));
  assert.deepEqual(wire.memories.map(m => m.id), [fresh]);
  assert.ok(wire.timeline.every(r => !r[3].includes("[图片")));
  assert.ok(wire.timeline.some(r => r[3] === "取消了" && r[4] === 598));
  assert.ok(wire.timeline.some(r => r[3] === "不去"));
  const ids = wire.timeline.map(r => r[0]);
  for (let i = 0; i < ids.length; i += 20) {
    const logIds = ids.slice(i,i+20);
    assert.deepEqual(queryEvidence(ctx, { logIds }).logs.map(r => r.id), logIds);
  }
  const last = wire.timeline.at(-1);
  const uid = wire.speakers[last[2]][0];
  assert.ok(disclosures[0].userIds.includes(uid));
  assert.deepEqual(call(args), wire);
  assert.equal(call(args).reason, "duplicate_tool_call_limit");
  for (const { meta } of turn.getTraceRecords()) {
    assert.ok(meta.uids.includes(uid));
    assert.ok(meta.logIds.includes(last[0]));
  }
  assert.equal(turn.getTraceRecords()[1].meta.responseBytes, bytes);
  const again = call({ timeSpec: { date: "2027-01-02" } });
  assert.equal(again.coverage.omittedDuplicateMemories, 1);
  assert.equal(again.memories.length, 0);
  turn.end();

  const exam = fact("测试考试", base - 5 * day, "", "", base + 9 * 3600000, "confirmed");
  const cancelled = fact("测试已取消", base - 6 * day, "", "2027-01-02", base + 10 * 3600000, "cancelled");
  const future = fact("未来考试安排", base - 8 * day, "", "", base + 3 * day + 9 * 3600000, "confirmed");
  const month = fact("月末期限", base - 6 * day, "", "2027-01");
  const schedule = date => queryByDate(ctx, { timeSpec: { date }, purpose: "schedule" }).memories;
  assert.ok(schedule("2027-01-05").some(m => m.id === future && m.eventStatus === "confirmed"));
  const today = schedule("2027-01-02");
  assert.ok(today.some(m => m.id === exam));
  assert.ok(today.some(m => m.id === cancelled && m.lifecycle === "cancelled"));
  assert.ok(schedule("2027-01-31").some(m => m.id === month));
  assert.deepEqual(queryByDate(ctx, args).memories.map(m => m.id), [fresh]);

  const traceCount = () => db.prepare("SELECT count(*) AS n FROM memory_recall_log").get().n;
  for (const action of ["recall", "optOut", "forget"]) {
    mem.clearRecallLogs();
    const next = begin();
    const body = call(args);
    const [id,,ref] = body.timeline.at(-1);
    const target = body.speakers[ref][0];
    const tr = next.getTraceRecords()[0];
    next.end();
    assert.ok(body.timeline.length > 40 && !tr.previews.some(p => p.logId === id));
    assert.ok(mem.recordMemoryTrace(tr));
    assert.equal(traceCount(), 1);
    if (action === "recall") mem.purgeChatLogMessages(chatKey, ["m" + (id - 1)]);
    if (action === "optOut") mem.setNoMemoryUser(target, true);
    if (action === "forget") mem.forgetPerson(target);
    assert.equal(traceCount(), 0, action);
  }

  db.exec("BEGIN");
  for (let i = 0; i < 6002; i++) insert.run(chatKey, requesterId, "测试乙", "p" + i,
    i < 6000 ? "[图片:[图]][表情]" : "后续正文", base + day, botId, "");
  db.exec("COMMIT");
  const timeSpec = { date: "2027-01-03" };
  const page = queryByDate(ctx, { timeSpec });
  const c = page.coverage;
  assert.equal(c.mediaOnlyCount, 6000);
  assert.equal(page.timeline.length, 0);
  assert.ok(c.hasMore && c.nextAfterCreatedAt === base + day);
  const tail = queryByDate(ctx, { timeSpec, afterCreatedAt: c.nextAfterCreatedAt,
    afterLogId: c.nextAfterLogId, snapshotMaxLogId: c.snapshotMaxLogId });
  assert.equal(tail.timeline.length, 2);
  assert.ok(!tail.coverage.hasMore && !tail.coverage.fullCoverage);
  const { messageSignal } = await import("../shared/memory-date-wire.mjs");
  assert.equal(messageSignal("[图片]".repeat(16)).text, "[图片×16]");
  assert.equal(messageSignal("abc" + "[图片]".repeat(16)).length, 3);
  assert.equal(messageSignal("@10000001 [图片:[图]]🎈").length, 0);
  assert.equal(messageSignal("はい").length, 2);
  const wide = begin();
  const whole = call({ timeSpec: { date: "2027-01-02" } });
  assert.ok(whole.memories.some(m => m.id === fresh));
  assert.equal(call(args).coverage.omittedDuplicateMemories, 1);
  db.prepare("UPDATE memories SET content=? WHERE id=?").run("更新活动记录", fresh);
  assert.ok(call({ ...args, budget: 44 }).memories.some(m => m.content === "更新活动记录"));
  wide.end();

  for (let i = 0; i < 100; i++) {
    insert.run(chatKey, String(20001000 + i), "测试乙".repeat(10), "long" + i,
      '文字"🌊'.repeat(40), base + 2 * day + i * 180000, botId, "");
  }
  const pressure = begin();
  const body = call({ timeSpec: { date: "2027-01-04", dayPart: "early_morning" }, budget: 60 });
  assert.ok(Buffer.byteLength(JSON.stringify(body)) <= 6000);
  assert.ok(body.coverage.budgetTrimmed && body.coverage.textTruncated);
  assert.equal(body.timeline.length, body.coverage.sampledMessages);
  assert.equal(body.coverage.buckets.reduce((a,b) => a + b[2], 0), body.timeline.length);
  const trace = pressure.getTraceRecords()[0];
  assert.deepEqual(new Set(trace.meta.logIds), new Set(body.timeline.map(r => r[0])));
  assert.deepEqual(new Set(disclosures.at(-1).userIds), new Set(body.speakers.map(r => r[0])));
  pressure.end();
  await bridge.close();

});
