// Offline Responses API and OneBot stubs.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as wait } from "node:timers/promises";

const base = process.env.HEPCAT_TEST_TEMP;
assert.ok(base && fs.existsSync(path.join(base, ".fixture")), "请运行 run.mjs");
assert.equal(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR, base);
assert.equal(process.env.HEPCAT_DATA_DIR, base);
os.homedir = () => base;
const load = file => import(pathToFileURL(path.join(process.cwd(), file)).href);
const job = process.argv[2];
const bot = "10000001", peer = "10000009";
const answers = [], outgoing = [];
const packets = [];
const manual = job.startsWith("manual-");
const idle = job.startsWith("idle-");
const idleMs = 30 * 60 * 1000;
let clock = Date.now(), holdDebounce = false, pendingDebounce;
const alarms = new Set();

// The idle clock belongs to this subprocess. Keep HTTP timeouts, WebSocket
// events and test deadlines on real time. Drive only the gateway's idle alarm
// and the one intentionally delayed incoming batch in the boundary cases.
if (idle) {
  Date.now = () => clock;
  const schedule = globalThis.setTimeout, cancel = globalThis.clearTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 743) {
      if (!holdDebounce) return schedule(fn, 0, ...args);
      pendingDebounce = { fire: () => fn(...args) };
      return pendingDebounce;
    }
    if ((ms >= idleMs - 1000 && ms <= idleMs) || (fn.name === "check" && [2500,60000].includes(ms))) {
      const alarm = { at:clock + ms, fire:() => fn(...args), unref() { return this; } };
      alarms.add(alarm);
      return alarm;
    }
    return schedule(fn, ms, ...args);
  };
  globalThis.clearTimeout = handle => {
    if (handle && handle === pendingDebounce) pendingDebounce = null;
    else if (!alarms.delete(handle)) cancel(handle);
  };
}
async function advance(ms) {
  clock += ms;
  for (const alarm of [...alarms]) {
    if (alarm.at <= clock && alarms.delete(alarm)) await alarm.fire();
  }
  await new Promise(resolve => setImmediate(resolve));
}
const actions = [];
let releaseManual;
const holdManual = new Promise(resolve => { releaseManual=resolve; });
async function manualReply(session,text,data) {
  const extracting = text.includes("[ROTATION_MEMORY]");
  const pass = packets.filter(p=>p.extracting).length;
  packets.push({session,text,extracting,data});
  if (!extracting && text.includes("未完成新回合")) await holdManual;
  if (!extracting) return job.endsWith("-inline") ? "记好啦<mem:重要|小林吃火锅从来不放香菜>" : "收到消息";
  if (["manual-double","manual-idle-race","manual-rotate-race","manual-message-race","manual-privacy","manual-replaced","idle-reset","idle-race"].includes(job))
    await holdManual;
  if (job === "manual-fail" || job === "idle-fail") return "无效的 JSON";
  if (job === "manual-empty-result") return '{"facts":[]}';
  const fact = pass===0 ? {speaker:peer,quote:"我吃火锅从来不放香菜",text:"小林吃火锅从来不放香菜",tier:3}
    : {speaker:peer,quote:"我打本固定负责治疗",text:"小林打本固定负责治疗",tier:2};
  return JSON.stringify({facts:[fact]});
}
function rotationReply(session, text, data) {
  const extracting = text.includes("[ROTATION_MEMORY]");
  packets.push({session,text,data,extracting});
  if (!extracting) return "收到消息";
  if (job === "rotate-error") return "这不是 JSON";
  return JSON.stringify({facts:[{speaker:peer,quote:"我吃火锅从来不放香菜",text:"小林吃火锅从来不放香菜",tier:3}]});
}
let sock, sent = 0;

// 进程级模拟，全程不转发到真实 HTTP 服务。
globalThis.fetch = async (url, init = {}) => {
  const endpoint = new URL(url).pathname;
  if (endpoint === "/v1/responses") {
    const payload = JSON.parse(init.body);
    const input = payload.input;
    if (manual || idle) {
      const answer=await manualReply(payload.prompt_cache_key,input.at(-1).content,payload);
      return Response.json({model:payload.model,output_text:answer,
        usage:{input_tokens:70,output_tokens:12,total_tokens:82,input_tokens_details:{cached_tokens:30}}});
    }
    if (job.startsWith("rotate")) {
      const text = rotationReply(payload.prompt_cache_key,input.at(-1).content,payload);
      return Response.json({model:payload.model,output_text:text,
        usage:{input_tokens:70,output_tokens:12,total_tokens:82,input_tokens_details:{cached_tokens:30}}});
    }
    const body = JSON.stringify(input);
    const prompt = input.at(-1).content || "";
    const httpStatus = job === "tool-failed" && answers.length ? 500 : body.includes("FAIL401") ? 401
      : (job === "fallback" && payload.prompt_cache_key ? 400 : 200);
    answers.push({
      roles: input.map(m => m.role), input,
      priorUser: body.includes("青桔计划837"),
      priorAssistant: body.includes("周五完成419"),
      batchLines: prompt.split("\n").filter(s => s.startsWith("- [msg=")).length,
      httpStatus,
    });
    if (httpStatus === 401 || httpStatus === 500) return Response.json({error: {message: "fixture failure"}}, {status:httpStatus});
    if (job === "tool-failed") {
      return Response.json({
        output:[{type:"function_call",name:"generate_image",call_id:"m",arguments:JSON.stringify({prompt:"offline"})}],
        usage:{input_tokens:27,output_tokens:4},
      });
    }
    if (job === "forget-during") {
      const mem = await load("shared/memory.mjs");
      mem.setNoMemoryUser(peer,true);
    }
    if (httpStatus === 400) {
      return Response.json({error:{message:"Unknown parameter: prompt_cache_key"}},{status:400});
    }
    return Response.json({
      model: "gpt-4.1",
      output_text: "周五完成419",
      usage: { input_tokens: 30, output_tokens: 6, total_tokens: 36, input_tokens_details:{cached_tokens:12}, output_tokens_details:{reasoning_tokens:2} },
    });
  }
  if (endpoint === "/v1/images/generations" && job === "tool-failed") {
    assert.equal(path.resolve(os.tmpdir()),path.resolve(base));
    return Response.json({
      data:[{b64_json:Buffer.from("offline placeholder").toString("base64")}],
      usage:{input_tokens:50,input_tokens_details:{image_tokens:20,text_tokens:30},output_tokens:4},
    });
  }
  if (endpoint === "/get_login_info") return Response.json({data:{user_id: Number(bot), nickname:"样本"}});
  if (endpoint === "/get_group_list") return Response.json({data:[]});
  if (endpoint === "/") return new Response("mock");
  if (endpoint.startsWith("/send_")) {
    if (manual || idle) {
      if (/网关已重启就绪/.test(init.body)) return Response.json({data:{message_id:69999}});
      actions.push(init.body);
    }
    if (job.startsWith("rotate")) {
      const req = JSON.parse(init.body);
      // Startup notifications go to the owner, not the test conversation.
      if (String(req.user_id) === "99999999" && /网关已重启就绪/.test(init.body)) return Response.json({data:{message_id:69999}});
      assert.equal(String(req.user_id),peer);
      assert.doesNotMatch(init.body,/ROTATION_MEMORY|小林吃火锅|facts/);
    }
    outgoing.push(endpoint);
    return Response.json({data:{message_id: 70000 + ++sent}});
  }
  throw new Error("未模拟的请求已拦截 " + endpoint);
};
globalThis.WebSocket = class extends EventTarget {
  static OPEN = 1;
  static CLOSED = 3;
  readyState = 1;
  constructor() {
    super();
    sock = this;
    queueMicrotask(() => this.dispatchEvent(new Event("open")));
  }
  close() { this.readyState = 3; }
};

async function until(fn, ms = 3000) {
  const deadline = performance.now() + ms;
  while (!fn()) {
    if (performance.now() > deadline) throw new Error("模拟事件超时 " + JSON.stringify({answers, outgoing}));
    await wait(8);
  }
}

async function exerciseIdle({mem,chatKey,group,emit,successful}) {
  const key = job === "idle-work" ? chatKey+":work" : chatKey;
  const db = mem.getDb();
  const current = () => mem.getChatSession(key);
  const logs = () => mem.getRecentChatLog(key,40);
  const extracting = () => packets.filter(p => p.extracting).length;
  const snapshot = () => ({
    session:current()?.conversationId || "", turns:current()?.turnCount || 0,
    fence:mem.getChatResetBoundary(key), cursor:mem.getDistillCursor(key).lastLogId,
    calls:packets.length, sent:actions.length,
    facts:db.prepare("SELECT content FROM memories WHERE obsolete=0 AND source='rotation'").all(),
    inline:db.prepare("SELECT COUNT(*) n FROM memories WHERE obsolete=0 AND source='inline'").get().n,
    events:db.prepare("SELECT source FROM token_usage ORDER BY id").all().map(e=>e.source),
    rows:logs().map(r=>r.text),
    marked:db.prepare("SELECT text FROM chat_log WHERE rotation_done=1").all().map(r=>r.text),
  });
  const statement="我吃火锅从来不放香菜";
  const wake="新消息标记，现在吃火锅我不放什么？";
  const result={packets,actions};
  if (job === "idle-restart") {
    result.before=snapshot();
    assert.equal(alarms.size,0);
    await successful(710,wake);
    result.after=snapshot();
    await advance(idleMs);
    result.final=snapshot();
    return result;
  }
  if (job === "idle-private") await successful(700,"旧会话标记七二一");
  await successful(701,job === "idle-noise" ? "今天吃饭了" : statement);
  const old=current();
  assert.ok(old?.turnCount);
  result.before=snapshot();
  if (job === "idle-seed") return result;
  if (job === "idle-work") {
    await advance(2*idleMs);
    result.after=snapshot();
    return result;
  }
  const checkDeadline = () => {
    assert.equal(alarms.size,1,"exactly one alarm for the committed session");
    assert.equal([...alarms][0].at,current().lastActiveAt+idleMs);
  };
  checkDeadline();
  await advance(idleMs-1);
  assert.equal(extracting(),0);
  assert.equal(current().conversationId,old.conversationId);
  if (job === "idle-group" || job === "idle-group-third-party") {
    // Hold the other person's message in the buffer across the deadline.
    if (job === "idle-group-third-party") holdDebounce = true;
    emit(702,job === "idle-group" ? "我固定每周六去游泳" : "@20000002 你知道哈哥吗",false);
    await until(()=>logs().some(r=>String(r.message_id)==="702"));
    await wait(15);
    assert.equal(packets.length,1);
    checkDeadline();
  }
  if (job.endsWith("-debounce")) {
    holdDebounce=true;
    if (job === "idle-group-name-debounce") emit(703,"哈哥，这句话在到期前已经发出",false);
    else if (job === "idle-group-alias-debounce") emit(703,"小哈，来帮忙",false);
    else emit(703,"这句话在到期前已经发出",group);
    await until(()=>pendingDebounce);
    await advance(1);
    assert.equal(current()?.conversationId,old.conversationId);
    assert.equal(packets.length,1);
    holdDebounce=false;
    pendingDebounce.fire();
    pendingDebounce=null;
    await until(()=>outgoing.length===2);
    assert.equal(current()?.conversationId,old.conversationId);
    assert.equal(current()?.turnCount,2);
    checkDeadline();
    await advance(current().lastActiveAt + idleMs - clock - 1);
    assert.equal(extracting(),0);
  }
  if (job === "idle-late-wake") {
    // Simulate a sleeping process: the next inbound dispatch beats the timer.
    clock++;
    await successful(704,wake);
    await advance(0);
    result.after=snapshot();
    return result;
  }
  if (job === "idle-replaced") mem.upsertChatSession(key,"replacement",old.personaId,1);
  if (job === "idle-quota") mem.incrementDailyDistillBatches(30);
  if (job === "idle-optout") mem.setNoMemoryUser(peer,true);
  const due=advance(1);
  if (job === "idle-reset" || job === "idle-race") {
    await until(()=>extracting()===1);
    emit(705,job === "idle-reset" ? "/reset" : wake);
    await until(()=>logs().some(r=>String(r.message_id)==="705"));
    await wait(15);
    assert.equal(packets.length,2);
    assert.equal(actions.length,1);
    releaseManual();
    await until(()=>actions.length===2);
  }
  await due;
  if (!["idle-race","idle-replaced"].includes(job)) await until(()=>!current());
  result.after=snapshot();
  if (job!=="idle-race") {
    await advance(2*idleMs);
    assert.deepEqual(snapshot(),result.after,"retired or replaced sessions remain untouched");
  }
  if (job==="idle-private" || job==="idle-group") await successful(706,wake);
  result.final=snapshot();
  return result;
}

async function gateway() {
  const trace = [];
  console.log = (...parts) => trace.push(parts.join(" "));
  const mem = await load("shared/memory.mjs");
  if (job.startsWith("manual-work") || job === "idle-work") mem.setAppMeta("owner_private_modes",JSON.stringify({[peer]:"work"}));
  if (job === "idle-restart") clock = mem.getChatSession("private:"+peer).lastActiveAt + idleMs;
  await load("sidecars/gateway/gateway.mjs");
  await until(() => sock);
  const group = job === "batch" || job==="manual-group" || job==="manual-group-owner" || job.startsWith("manual-rotate-") || job.startsWith("idle-group");
  const chatKey = group ? "group:123456" : "private:" + peer;
  const emit = (id, text, mention = false) => {
    const evt = {
      self_id:Number(bot), user_id:manual && group && text==="/reset" && job!=="manual-group-owner"
        ? 99999999 : Number(peer), sender:{nickname:"小林"},
      post_type:"message", message_type:group ? "group" : "private",
      group_id:group ? 123456 : undefined, message_id:id,
      message:[...(mention ? [{type:"at",data:{qq:bot}}] : []), {type:"text",data:{text}}],
    };
    sock.dispatchEvent(new MessageEvent("message",{data:JSON.stringify(evt)}));
  };
  async function successful(id, text) {
    const before = outgoing.length;
    emit(id, text, (manual || idle) && group);
    await until(() => outgoing.length > before);
    await wait(15);
  }
  try {
    if (idle) return await exerciseIdle({mem,chatKey,group,emit,successful});
    if (manual) {
      const db = mem.getDb();
      const key = job.startsWith("manual-work") ? chatKey+":work" : chatKey;
      const current = () => mem.getChatSession(key);
      const extracting = () => packets.filter(p=>p.extracting).length;
      const command = id => emit(id,"/reset",group);
      const confirmed = () => actions.filter(raw=>/已重置当前会话|当前会话已为空|账号或会话已变化/.test(raw)).length;
      const first = "我吃火锅从来不放香菜";
      const after = "这条是重置后才到的新消息";
      let old="", recent="", afterReset=null;
      if (job==="manual-cold") {
        mem.appendChatLog({chatKey:key,botId:bot,senderId:peer,senderName:"小林",text:first});
        mem.upsertChatSession(key,"offline-old","sample",3);
      } else if (job!=="manual-none") {
        await successful(801,job==="manual-noise"?"今天吃饭了":first);
        assert.ok(current()?.turnCount);
        old=current().conversationId;
        if (["manual-basic","manual-group","manual-message-race"].includes(job)) await successful(802,"旧会话标记七二一");
      }
      if (job==="manual-optout") mem.setNoMemoryUser(peer,true);
      if (job==="manual-quota") mem.incrementDailyDistillBatches(30);
      if (job==="manual-delete") mem.deleteChatSession(key);
      if (job.startsWith("manual-rotate-")) {
        const s=current();
        mem.upsertChatSession(key,s.conversationId,s.personaId,100,s.lastActiveAt);
        emit(803,job==="manual-rotate-new" ? "我打本固定负责治疗" : "已经到了下一轮",true);
        if (job==="manual-rotate-race") await until(()=>extracting()===1);
        else {
          await until(()=>current()?.turnCount===1 && current().conversationId!==old && outgoing.length>=2);
          recent=current().conversationId;
        }
      }
      let advancing;
      if (job==="manual-idle-race" || job==="manual-idle-done") {
        advancing=advance(600000);
        if (job==="manual-idle-race") await until(()=>extracting()===1);
        else {
          await advancing;
          assert.equal(current(),null);
          assert.equal(extracting(),1);
        }
      }
      if (job==="manual-inflight" || job==="manual-work-busy") {
        emit(803,"未完成新回合，请等一下");
        await until(()=>packets.length===2);
      }
      command(804);
      if (job==="manual-work-busy") {
        await until(()=>confirmed()===1,1200);
        assert.equal(current(),null);
      }
      if (["manual-double","manual-message-race","manual-privacy","manual-replaced"].includes(job))
        await until(()=>extracting()===1);
      if (job==="manual-double") command(805);
      if (job==="manual-message-race") emit(806,after);
      if (job==="manual-privacy") mem.setNoMemoryUser(peer,true);
      if (job==="manual-replaced") mem.upsertChatSession(key,"replacement","other",1);
      await wait(40);
      releaseManual();
      if (advancing) await advancing;
      await until(()=>confirmed()>=(job==="manual-double"?2:1),5000);
      if (job==="manual-repeat") {
        command(805);
        await until(()=>confirmed()===2);
      }
      if (job==="manual-message-race") await until(()=>current()?.turnCount===1 && outgoing.length===4);
      afterReset=current()?.conversationId || "";
      const fence=mem.getChatResetBoundary(key);
      if (job==="manual-basic" || job==="manual-group" || job==="manual-fail") {
        await successful(807,"我吃火锅时不放什么？");
        assert.notEqual(old,current().conversationId);
        assert.equal(current().turnCount,1);
      }
      if (job==="manual-idle-skip") await advance(600000);
      await wait(25);
      const events=db.prepare("SELECT source,cached_read_tokens FROM token_usage ORDER BY id").all();
      const facts=db.prepare("SELECT source,content FROM memories WHERE obsolete=0").all();
      const rows=mem.getRecentChatLog(key,35);
      return {packets,events,facts,actions,old,recent,afterReset,fence,cursor:mem.getDistillCursor(key),
        completed:db.prepare("SELECT id FROM chat_log WHERE chat_key=? AND rotation_done=1").all(key).map(r=>r.id),
        resetId:rows.find(r=>String(r.message_id)==="804")?.id,
        lateId:rows.find(r=>String(r.message_id)==="806")?.id,
        leak:rows.some(r=>/ROTATION_MEMORY|"facts"|小林吃火锅从来不放/.test(r.text))};
    }
    if (job === "rotate" || job === "rotate-error") {
      await successful(601,"我吃火锅从来不放香菜");
      await successful(602,"我刚买了一个鸳鸯锅");
      const old=mem.getChatSession(chatKey);
      // Simulate the same policy decision as turn 100 without sleeping.
      mem.upsertChatSession(chatKey,old.conversationId,old.personaId,100,old.lastActiveAt);
      await successful(603,"新消息标记，现在吃火锅我不放什么？");
      const next=mem.getChatSession(chatKey);
      await successful(604,"谢谢，准备开饭了");
      const events=mem.getDb().prepare("SELECT source,cached_read_tokens FROM token_usage ORDER BY id").all();
      const facts=mem.getDb().prepare("SELECT source,content FROM memories WHERE obsolete=0").all();
      const cursor=mem.getDistillCursor(chatKey);
      const accounted=mem.getDb().prepare("SELECT message_id FROM chat_log WHERE chat_key=? AND rotation_done=1 ORDER BY id").all(chatKey).map(r=>String(r.message_id));
      const logRows=mem.getRecentChatLog(chatKey,20);
      return {packets,events,facts,outgoing:outgoing.length,turns:[old.turnCount,next.turnCount,mem.getChatSession(chatKey).turnCount],
        changed:old.conversationId!==next.conversationId,unchanged:next.conversationId===mem.getChatSession(chatKey).conversationId,
        consumedNew:cursor.lastLogId>=logRows.find(r=>String(r.message_id)==="603").id, through:cursor.lastLogId,accounted,
        leaked:logRows.some(r=>/ROTATION_MEMORY|小林吃火锅|\"facts\"/.test(r.text))};
    }
    if (job === "long") {
      mem.saveMemory({scope:chatKey,subject:"小桥",aboutQQ:peer,content:"下周六晚上八点打本"});
      for (let i=0; i<300; i++) {
        mem.appendChatLog({chatKey,botId:bot,senderId:peer,text:["叫我小桥","下周六晚上八点打本","改成周日","见面地点定在北门","见面地点改成东门"][i] || "中间聊到 "+i});
        mem.appendChatLog({chatKey,botId:bot,senderId:bot,text:"回应 "+i});
      }
    }
    if (job === "long-history") {
      const prior=mem.listAllMemories().find(m=>m.content.includes("下周六"));
      assert.ok(mem.reviseMemory(prior.id,{content:"下周日晚上八点打本"}).ok);
      await successful(501,"打本的改约经过还记得吗？");
    }
    if (job === "long-restart") await successful(500,"还记得我们几点打本、在哪见吗？");
    if (job === "first" || job === "retry-warm") await successful(100, "青桔计划837的截止日期是哪天？");
    if (job === "restart") await successful(101, "刚才说的是哪天来着？");
    if (job === "fallback") await successful(107,"请帮我看看周末怎么安排？");
    if (job === "dry") {
      emit(108, "我可以约周六上午吗？");
      await until(() => trace.some(line=>line.includes("Relayed direct reply")));
    }
    if (job === "tool-failed" || job === "forget-during") {
      emit(300,"安排一个测试");
      await until(() => mem.getTokenUsageStats().summary.measuredCalls >= 1);
      await wait(20);
    }
    if (job === "retry-warm" || job === "retry-cold") {
      emit(102, "请处理一下这个问题 FAIL401");
      await until(() => trace.some(line => line.includes("Failed to dispatch private")));
    }
    if (group) {
      emit(200, "请帮忙看下今天的计划", true);
      emit(201, "稍后我们再聊这件事");
      emit(202, "这个话题下次再说吧");
      await until(() => answers.length > 0);
      await wait(20);
    }
    const s = mem.getChatSession(chatKey);
    return {
      turns:s?.turnCount, seen:s?.seenState?.logIds?.length ?? 0,
      logs:mem.getRecentChatLog(chatKey, 50).length,
      usage:mem.getTokenUsageStats().summary, responses:answers, failedCalls:answers.filter(x=>x.httpStatus>=400).length, outgoing,
    };
  } catch (e) {
    console.error(trace.slice(-15));
    throw e;
  }
}

const result = await gateway();
process.stdout.write(JSON.stringify(result) + "\n", () => process.exit(0));
