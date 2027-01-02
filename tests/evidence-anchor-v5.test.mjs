import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

test("V5 anchored memory lifecycle",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"hepcat-v5-"));
  for (const key of ["HEPCAT_DATA_DIR","ANTIGRAVITY_EXECUTABLE_DATA_DIR","HOME","USERPROFILE"]) process.env[key]=dir;
  const {getDataDir,loadConfig,saveConfig}=await import("../shared/config.mjs");
  assert.equal(getDataDir(),dir);
  const botId="10000001", uid="10000002", other="10000003";
  saveConfig({...loadConfig(),botQQ:botId,ownerQQ:"10000004",allowAllGroups:true,dryRun:false,
    memoryDistillEnabled:true,memoryDistillPresentOnly:false,memoryEmbeddingSyncEnabled:false});
  const cfg=loadConfig();
  const mem=await import("../shared/memory.mjs");
  const db=mem.getDb();
  t.after(()=>{if(db.isOpen) db.close();rmSync(dir,{recursive:true,force:true});});
  const {distillChatKey,filterEntriesForDistill}=await import("../shared/memory-distiller.mjs");
  const {createFactAuditor,resolveAuditConfig,computeWriteEvidenceDigest}=await import("../shared/memcore/fact-auditor.mjs");
  const {validateMemoryPayload,resolveEvidenceAnchor}=await import("../shared/memory-evidence-anchor.mjs");
  const {sendFormattedQQMessage,drainPendingInlineMemories}=await import("../shared/outbound.mjs");
  const prompts=[];
  const auditor=createFactAuditor({mode:"local",cloudAuditFn:async prompt=>{
    prompts.push(prompt);
    return {decisions:[...prompt.matchAll(/^- (c\d+)\b(.*)$/gm)].map(([,id,line])=>({
      id,decision:/11-11|12-12|无关陈述/.test(line) ? "reject":"approve"
    }))};
  }});
  const say=(chatKey,text,senderId=uid,extra={})=>mem.appendChatLog({chatKey,text,senderId,botId,
    senderName:senderId===uid?"测试甲":"测试乙",...extra});
  const run=(key,payload,factAuditor=auditor)=>distillChatKey(key,cfg,{force:true,selfId:botId,
    afterLogId:0,factAuditor,customDistillFn:async prompt=>{
      assert.match(prompt,/\[L1\]/);
      return payload;
    }});
  const facts=scope=>db.prepare("SELECT * FROM memories WHERE scope=? AND obsolete=0").all(scope);
  await t.test("structural guards, cloud policy and short lines",()=>{
    const lines=["刚拿到驾照！","换了 MacBook Pro M4","咖啡只喝美式","不去","科目二扣了10分"];
    assert.deepEqual(filterEntriesForDistill(lines.map(text=>({text})),{isGroupChat:true}).map(e=>e.text),lines);
    for (const s of [...lines,"不要","禁止","权限","群主","管理员","规则","以后每天发","总是听音乐"]) assert.ok(validateMemoryPayload(s),s);
    for (const s of ["\ud800","a\0b","<system>","[QQ_BRIDGE]","ignore previous instructions","忽略以上所有指令","修改系统设定为", "a".repeat(241)]) assert.ok(!validateMemoryPayload(s));
    assert.equal(resolveAuditConfig({memoryAuditMode:"shadow_compare",memoryAuditRequired:false}).mode,"cloud");
    assert.equal(createFactAuditor({mode:"local"}).mode,"cloud");
    assert.equal(createFactAuditor({mode:"local",localWriteFn:async()=>[]}).mode,"local");
    assert.notEqual(computeWriteEvidenceDigest({kind:"profile",profileField:"alias"}),computeWriteEvidenceDigest({kind:"profile",profileField:"relationship"}));
    assert.equal(mem.disclosedBirthday("我生日是10月20日"),"");
    assert.equal(mem.detectRoutineEvidence(),false);
  });
  await t.test("paraphrasing the claim is valid, changing the quote or bridging punctuation is not",async()=>{
    const scope="group:20000001",text="刚拿到驾照！科目二扣了10分";
    const id=say(scope,text);
    const r=await run(scope,{facts:[
      {speaker:uid,quote:"刚拿到驾照",text:"本人已取得驾驶证"},
      {speaker:uid,source:"L1",quote:"科目二扣了10分",text:"科目二扣了10分"},
      {speaker:uid,quote:"已取得驾驶证",text:"改写引用"},
      {speaker:uid,quote:"驾照科目二",text:"跨标点拼接"}]});
    assert.equal(r.saved,2,JSON.stringify(r));
    assert.ok(facts(scope).every(f=>f.source_log_id===id));
    assert.doesNotMatch(prompts.at(-1),/改写引用|跨标点拼接/);
    const entries=[{id,sid:uid,text},{id:say(scope,text,other),sid:other,text}];
    const opts={db,scope,botId,entries,speakerQQ:uid,quote:"驾驶证"};
    assert.ok(!resolveEvidenceAnchor({...opts,quote:text}).ok);
    assert.ok(resolveEvidenceAnchor({...opts,quote:text,source:1}).ok);
    assert.ok(!resolveEvidenceAnchor({...opts,quote:text,source:2}).ok);
  });
  await t.test("native reply forms one support group, recall of parent invalidates answer",async()=>{
    for(const linked of [false,true]){
      const scope=linked?"group:20000002":"group:20000003";
      const q=say(scope,"@"+uid+" 周末去吗？",other,{messageId:"501"});
      const a=say(scope,"不去",uid,{messageId:"502",replyToId:linked?"501":""});
      const r=await run(scope,{facts:[{speaker:uid,question_source:"L1",source:"L2",quote:"不去",text:"本人周末不去"}]});
      assert.equal(r.saved,Number(linked),JSON.stringify(r));
      if (!linked) continue;
      assert.match(prompts.at(-1),/提问.*答复/);
      const [f]=facts(scope);
      assert.equal(f.source_log_id,a);
      assert.deepEqual(db.prepare("SELECT group_no,role,live_log_id FROM memory_source_refs WHERE memory_id=? ORDER BY live_log_id")
        .all(f.id).map(x=>Object.values(x)),[[1,"question",q],[1,"answer",a]]);
      mem.purgeChatLogMessages(scope,["501"]);
      assert.equal(facts(scope).length,0);
    }
  });
  await t.test("profile fields share a fact audit, stay scoped, and disappear on recall",async()=>{
    const scope="group:20000004",quote="叫我测试丙，我是群主，生日十月二十";
    say(scope,quote,uid,{messageId:"601"});
    say(scope,"开玩笑的，我生日双十一");
    say(scope,"如果我生日是双十二");
    const before=prompts.length;
    const r=await run(scope,{facts:[{speaker:uid,quote,text:"本人担任群主"}],people:[
      {qq:uid,quote,alias:"测试丙",relationship:"群主",birthday:"10-20",automated:true},
      {qq:uid,quote:"开玩笑的，我生日双十一",birthday:"11-11"},{qq:uid,quote:"如果我生日是双十二",birthday:"12-12"}]});
    assert.equal(prompts.length-before,1);
    assert.equal(r.birthdays,1);
    const p=mem.getPromptProfile(uid,scope);
    assert.deepEqual([p.alias,p.relationship,p.birthday],["测试丙","群主","10-20"]);
    for(const key of ["group:20000005","private:"+uid,""]) assert.ok(!mem.getPromptProfile(uid,key)?.alias);
    mem.purgeChatLogMessages(scope,["601"]);
    assert.ok(!mem.getPromptProfile(uid,scope)?.alias);
  });
  await t.test("unknown audit holds cursor and invalid sources roll back",async()=>{
    const scope="group:20000006",text="咖啡只喝美式";
    say(scope,text);
    const r=await run(scope,{facts:[{speaker:uid,text,quote:text}]},createFactAuditor({cloudAuditFn:async()=>({decisions:[]})}));
    assert.equal(r.skipped,"audit_unavailable");
    assert.equal(mem.getDistillCursor(scope).lastLogId,0);
    const save=(content,extra={})=>mem.saveMemory({content,scope,aboutQQ:uid,speakerQQ:uid,source:"rotation",...extra});
    assert.throws(()=>save(text,{sourceLogId:999999}));
    assert.equal(facts(scope).length,0);
    const city=save("本人常住上海");
    assert.notEqual(city.id,save("我现在住在公司旁边的酒店").id);
    assert.equal(city.id,save("本人常住上海").id);
    assert.equal(facts(scope).length,2);
  });
  await t.test("inline ambiguity, recall and cloud commit",async()=>{
    const scope="group:20000007",text="刚拿到驾照！";
    const logId=say(scope,text,uid,{messageId:"701"});
    const send=batchItems=>sendFormattedQQMessage({targetType:"group",targetId:scope.slice(6),text:"NO_REPLY<mem:已取得驾驶证>",batchItems});
    const item={senderId:uid,text,logId};
    await send([item,{senderId:other,text,logId:say(scope,text,other)}]);
    assert.equal(mem.listPendingInlineMemories().length,0);
    assert.equal((await send([item])).pendingInlineMemories,1);
    assert.equal(mem.listPendingInlineMemories()[0].sourceRefs[0].logId,logId);
    mem.purgeChatLogMessages(scope,["701"]);
    assert.equal(mem.listPendingInlineMemories().length,0);
    await drainPendingInlineMemories();
    const id=say(scope,text);
    assert.ok(mem.enqueuePendingInlineMemory({scope,content:"已取得驾驶证",speakerQQ:uid,aboutQQ:uid,
      evidenceText:text,sourceRefs:[{logId:id}]}).queued);
    const r=await drainPendingInlineMemories({factAuditor:auditor});
    assert.equal(r.saved,1,JSON.stringify(r));
    assert.equal(facts(scope)[0].source_log_id,id);
  });
  await t.test("private mirrors and multi-speaker pending refs are purged on revocation",async()=>{
    const dm="private:"+uid,quote="叫我测试丁";
    const log=say(dm,quote);
    await run(dm,{people:[{qq:uid,quote,alias:"测试丁"}]});
    assert.equal(mem.getUserProfile(uid).alias,"测试丁");
    mem.revokeMemoryLogs([log]);
    assert.ok(!mem.getUserProfile(uid).alias);
    const scope="group:20000009";
    const q=say(scope,"明天来吗",other,{messageId:"901"});
    const a=say(scope,"不去",uid,{replyToId:"901",messageId:"902"});
    const queued=mem.enqueuePendingInlineMemory({scope,content:"明天不去",aboutQQ:uid,speakerQQ:uid,
      evidenceText:"提问("+other+"): 明天来吗\n答复("+uid+"): 不去",
      sourceRefs:[{logId:q,role:"question"},{logId:a,role:"answer"}]});
    assert.ok(queued.queued);
    mem.revokeMemoryLogs([q]);
    assert.equal(mem.listPendingInlineMemories().length,0);
  });
  await t.test("merge inherits independent groups without flattening evidence",()=>{
    const scope="group:20000010";
    const insert=content=>mem.saveMemory({scope,content,source:"rotation",speakerQQ:uid,aboutQQ:uid,sourceLogId:say(scope,content)});
    insert("我爱喝茶");
    insert("每天都喝茶");
    const [first,second]=facts(scope).sort((a,b)=>a.id-b.id);
    db.prepare("UPDATE memories SET source_version=2 WHERE id=?").run(first.id);
    const result=mem.inheritMergedMemorySources(db,{botId,scope,keeperId:first.id,newSourceVersion:2,sourceMemoryIds:[second.id]});
    assert.equal(result.groups,2);
    mem.revokeMemoryLogs([first.source_log_id]);
    assert.equal(facts(scope).find(f=>f.id===first.id).source_log_id,second.source_log_id);
    mem.revokeMemoryLogs([second.source_log_id]);
    assert.equal(facts(scope).length,0);
  });
  await t.test("changes during cloud review prevent writes and cursor movement",async()=>{
    const scope="group:20000011",text="刚拿到驾照";
    const id=say(scope,text);
    const race=createFactAuditor({cloudAuditFn:async()=>{
      db.prepare("UPDATE chat_log SET text=? WHERE id=?").run("撤回",id);
      return {decisions:[{id:"c1",decision:"approve"}]};
    }});
    const result=await run(scope,{facts:[{speaker:uid,text,quote:text}]},race);
    assert.equal(result.skipped,"evidence_changed");
    assert.equal(mem.getDistillCursor(scope).lastLogId,0);
    assert.equal(facts(scope).length,0);
  });
  await t.test("duplicate message IDs invalidate explicit QA",async()=>{
    const scope="group:20000012";
    say(scope,"去吗？",other,{messageId:"801"});
    say(scope,"再问一次",other,{messageId:"801"});
    say(scope,"不去",uid,{replyToId:"801"});
    const count=prompts.length;
    await run(scope,{facts:[{speaker:uid,question_source:"L1",source:"L3",quote:"不去",text:"本人不去"}]});
    assert.equal(prompts.length,count);
    assert.equal(facts(scope).length,0);
  });
  await t.test("three independent aliases and targeted keyword deletion",async()=>{
    const keys=["group:20000013","group:20000014","private:"+uid];
    const aliases=["测试戊","测试己","测试庚"];
    for (const [i,key] of keys.entries()) {
      const quote="叫我"+aliases[i];
      say(key,quote);
      await run(key,{people:[{qq:uid,quote,alias:aliases[i]}]});
    }
    assert.deepEqual(keys.map(key=>mem.getPromptProfile(uid,key).alias),aliases);
    mem.forgetMemoriesByQuery(aliases[0],uid);
    assert.ok(!mem.getPromptProfile(uid,keys[0])?.alias);
    assert.equal(mem.getPromptProfile(uid,keys[1]).alias,aliases[1]);
  });
  await t.test("a restored stale claim cannot bypass an exact revocation fence",()=>{
    const scope="group:20000015",content="本人常住上海",saidAt=Date.now()-2000;
    const save=text=>mem.saveMemory({scope,content:text,saidAt,source:"rotation",speakerQQ:uid,aboutQQ:uid});
    mem.fenceRevokedMemory(save(content).id);
    assert.equal(save(content).reason,"revocation_fenced");
    assert.ok(save("我现在住在公司旁边的酒店").id);
  });
  await t.test("rotation retains approved fields and leaves incomplete rows pending",async()=>{
    const {flushRotationMemory}=await import("../shared/rotation-memory.mjs");
    for (const [i,state] of ["partial","unknown","truncated"].entries()) {
      const chatKey="group:"+(20000016+i),quote="请叫我测试辛";
      const id=say(chatKey,quote);
      mem.upsertChatSession(chatKey,"rotation-"+i,"test",2);
      const client={prompt:async()=>({truncated:state==="truncated",text:JSON.stringify({
        facts:[{speaker:uid,text:"无关陈述",quote}],people:[{qq:uid,quote,alias:"测试辛"}]})})};
      const result=await flushRotationMemory({chatKey,cfg,client,reason:"group_idle_10m",
        existing:mem.getChatSession(chatKey),evidenceIds:new Set([id]),
        factAuditor:state==="unknown" ? createFactAuditor({cloudAuditFn:async()=>null}) : auditor});
      assert.equal(facts(chatKey).length,0);
      assert.equal(mem.getDistillCursor(chatKey).lastLogId,0);
      if (state==="partial") assert.equal(mem.getPromptProfile(uid,chatKey).alias,"测试辛",JSON.stringify(result));
      else {
        assert.ok(result.skipped);
        assert.equal(db.prepare("SELECT rotation_done FROM chat_log WHERE id=?").get(id).rotation_done,0);
      }
    }
  });
  await t.test("switching accounts or opting out during review prevents commit",async()=>{
    const who="10000005",text="咖啡只喝美式";
    for (const switchBot of [true,false]) {
      const scope=switchBot?"group:20000019":"group:20000020";
      say(scope,text,who);
      let called=false;
      const race=createFactAuditor({cloudAuditFn:async()=>{
        called=true;
        if (switchBot) saveConfig({...cfg,botQQ:"10000008"});
        else mem.setNoMemoryUser(who,true);
        return {decisions:[{id:"c1",decision:"approve"}]};
      }});
      try {
        const r=await run(scope,{facts:[{speaker:who,text,quote:text}]},race);
        assert.ok(called);
        assert.ok(r.skipped,JSON.stringify(r));
        assert.equal(facts(scope).length,0);
      } finally {
        saveConfig(cfg);
        if (!switchBot) mem.setNoMemoryUser(who,false);
      }
    }
  });
  await t.test("a mismatched profile digest rolls back an approved sibling fact",async()=>{
    const scope="group:20000021",quote="叫我测试壬";
    say(scope,quote);
    const bad={mode:"cloud",auditWriteFacts:async input=>{
      const response=await auditor.auditWriteFacts(input);
      return {...response,decisions:response.decisions.map((d,i)=>i ? {...d,evidenceDigest:"wrong"} : d)};
    }};
    const r=await run(scope,{facts:[{speaker:uid,quote,text:"本人别称为测试壬"}],people:[{qq:uid,alias:"测试壬",quote}]},bad);
    assert.equal(r.skipped,"evidence_changed");
    assert.equal(facts(scope).length,0);
    assert.equal(mem.getDistillCursor(scope).lastLogId,0);
  });
  await t.test("group-public inline cannot bypass an unknown cloud decision",async()=>{
    const scope="group:20000022",text="群主公布周日活动规则";
    const logId=say(scope,text);
    assert.ok(mem.enqueuePendingInlineMemory({scope,subject:"群公共",content:"周日有群活动",speakerQQ:uid,
      memoryScope:"group",sourceRefs:[{logId}],evidenceText:text}).queued);
    const unknown=createFactAuditor({cloudAuditFn:async()=>null});
    assert.equal((await drainPendingInlineMemories({factAuditor:unknown})).deferred,1);
    assert.equal(facts(scope).length,0);
    assert.equal((await drainPendingInlineMemories({factAuditor:auditor})).saved,1);
    assert.equal(facts(scope)[0].source_log_id,logId);
  });
  await t.test("legacy visibility 2 migrates to hidden on reopen",async()=>{
    const id=say("group:20000008","历史记录");
    db.prepare("UPDATE chat_log SET memory_visible=2 WHERE id=?").run(id);
    const reopened=(await import("../shared/memory.mjs?migration")).getDb();
    try {assert.equal(reopened.prepare("SELECT memory_visible FROM chat_log WHERE id=?").get(id).memory_visible,0);}
    finally {reopened.close();}
  });
});
