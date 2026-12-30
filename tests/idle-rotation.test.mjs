import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import test from "node:test";
import {fixture,peer,root} from "./support/sandbox.mjs";

function textOf({content}) {
  return Array.isArray(content) ? content.map(part=>part.text || "").join("") : content;
}

const skip = new Set(["work","noise","replaced","restart","inline","quota","optout"]);

// Use separate processes for gateway singletons. The restart test deliberately
// reuses one synthetic DB across two consecutive gateway processes.
function gateway(t,job) {
  const {env} = fixture(t,{
    ownerQQ:job.startsWith("group") || job==="non-owner" ? "99999999" : peer,
    dryRun:false,openaiModel:"gpt-6.3-astra",openaiWebSearchEnabled:true,
    memoryDistillEnabled:true,memoryDistillDailyBatches:30,memoryGroupImpressionEnabled:false,
    episodicMemoryEnabled:true,workingMemoryTurns:10,requireMentionInGroup:true,
    groupChimeInProbability:0,groupFollowUpReplies:0,groupDebounceMs:743,
    botName:"哈哥",botAliases:"小哈",
    privateDebounceMs:job.endsWith("-debounce") ? 743 : 0,
  });
  const run = name => {
    const proc=spawnSync(process.execPath,["tests/support/gateway-fixture.mjs","idle-"+name],
      {cwd:root,env,encoding:"utf8",windowsHide:true,maxBuffer:4*1024*1024,timeout:12000});
    if (proc.status!==0) throw proc.error || Error(proc.stderr.slice(-3200));
    return JSON.parse(proc.stdout);
  };
  if (job==="restart") run("seed");
  const d=run(job);
  assert.doesNotMatch([...d.actions,...d.after.rows].join("\n"),/ROTATION_MEMORY|小林吃火锅从来不放|"facts"|无效的 JSON/);
  const calls=d.packets.filter(p=>p.extracting);
  const count=skip.has(job) ? 0 : 1;
  assert.equal(calls.length,count);
  assert.equal(d.after.events.filter(source=>source==="rotation_memory").length,count);
  if (count) {
    const {data,text}=calls[0];
    assert.equal(data.store,false);
    assert.equal(data.prompt_cache_key,undefined);
    assert.equal(data.tools,undefined);
    assert.deepEqual(data.input.map(m=>m.role),["developer","user"]);
    assert.notEqual(data.input[0].content,d.packets[0].data.input[0].content);
    assert.match(text,/\[ROTATION_MEMORY\]/);
    assert.equal(text.match(/我吃火锅从来不放香菜/g)?.length,1);
    assert.doesNotMatch(JSON.stringify(data.input),/收到消息|我固定每周六去游泳|新消息标记|\/reset|\[MEMORIES\]/);
  }
  if (job!=="reset") assert.deepEqual(d.after.fence,d.before.fence);
  if (count && job!=="fail") {
    assert.equal(d.after.facts.length,1);
    assert.match(d.after.facts[0].content,/吃火锅从来不放香菜/);
  } else assert.equal(d.after.facts.length,0);
  return d;
}

for (const job of ["private","non-owner","group","private-debounce","group-debounce","group-name-debounce","group-alias-debounce","group-third-party","noise","fail","inline","quota","optout"]) {
  test("idle 30m retires the ordinary session without resetting context: "+job,t=>{
    const {before,after,final,packets}=gateway(t,job);
    assert.equal(after.session,"");
    assert.equal(after.sent,before.sent+(job.endsWith("-debounce") ? 1 : 0));
    assert.equal(after.calls,after.sent+(skip.has(job) ? 0 : 1));
    if (job==="inline") assert.equal(after.inline,1);
    if (job==="optout") assert.doesNotMatch(after.rows.join(" "),/我吃火锅从来不放香菜/);
    else assert.ok(before.rows.every(row=>after.rows.includes(row)));
    if (job==="fail" || job==="quota" || job==="optout") {
      assert.equal(after.cursor,0);
      assert.deepEqual(after.marked,[]);
    }
    if (job==="group") {
      assert.match(after.rows.join(" "),/我固定每周六去游泳/);
      assert.doesNotMatch(after.marked.join(" "),/我固定每周六去游泳/);
    }
    if (job==="private" || job==="group") {
      assert.equal(final.turns,1);
      assert.notEqual(final.session,before.session);
      assert.equal(final.calls,after.calls+1);
      assert.equal(final.sent,after.sent+1);
      assert.equal(after.cursor,0);
      assert.match(after.marked.join(" "),/不放香菜/);
      const next=packets.at(-1);
      assert.equal(next.session,final.session);
      assert.match(next.text,/新消息标记/);
      assert.match(next.text,/\[MEMORIES\].*小林吃火锅从来不放香菜/);
      assert.doesNotMatch(JSON.stringify(next),/ROTATION_MEMORY|"facts"/);
      if (job==="private") {
        const history=next.data.input.slice(1,-1);
        assert.ok(history.some(m=>m.role==="user" && textOf(m).includes("旧会话标记七二一")));
        assert.ok(history.some(m=>m.role==="assistant" && textOf(m).includes("收到消息")));
      }
    }
  });
}

for (const job of ["work","replaced","restart","late-wake","race","reset"]) {
  test("idle rotation excludes stale sessions and serializes simultaneous arrivals: "+job,t=>{
    const {before,after,packets,actions,final}=gateway(t,job);
    if (job==="work") return assert.deepEqual(after,before);
    if (job==="replaced") {
      assert.equal(after.session,"replacement");
      assert.equal(after.calls,1);
      return;
    }
    if (job==="reset") {
      assert.match(actions.at(-1),/沿用本轮自动整理/);
      assert.ok(after.fence.reset_after>0);
      assert.equal(after.session,"");
      assert.equal(after.calls,2);
      return;
    }
    assert.notEqual(after.session,before.session);
    assert.equal(after.turns,1);
    assert.match(packets.at(-1).text,/新消息标记/);
    if (job==="restart") {
      assert.equal(packets.length,1);
      assert.match(JSON.stringify(packets[0].data.input.slice(1,-1)),/我吃火锅从来不放香菜/);
      assert.equal(final.session,"");
      assert.equal(final.calls,1);
    } else {
      assert.deepEqual(packets.map(p=>p.extracting),[false,true,false]);
      assert.match(packets.at(-1).text,/\[MEMORIES\].*小林吃火锅从来不放香菜/);
    }
  });
}
