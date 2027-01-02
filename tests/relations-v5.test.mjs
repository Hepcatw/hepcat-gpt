import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("V5 scoped relation integration",async t=>{
  const base=fs.mkdtempSync(path.join(os.tmpdir(),"relations-v5-"));
  const bot="10000001",a="20000001",b="20000002",c="20000003",ai="20000004",owner="20000005";
  const group="group:90000001",other="group:90000002";
  const cfg={botQQ:bot,ownerQQ:owner,allowAllGroups:true,allowedGroups:["90000001","90000002"],
    ignoredBotIds:[ai],allowPrivateNonOwner:true,dryRun:true,agentBackend:"acp"};
  fs.writeFileSync(path.join(base,"bot-config.json"),JSON.stringify(cfg));
  Object.assign(process.env,{HEPCAT_DATA_DIR:base,ANTIGRAVITY_EXECUTABLE_DATA_DIR:base,HOME:base,USERPROFILE:base,HEPCAT_SILENT_START:"1"});
  os.homedir=()=>base;
  globalThis.fetch=async()=>{throw Error("offline")};
  const m=await import("../shared/memory.mjs"),db=m.getDb();
  t.after(()=>{db.close();fs.rmSync(base,{recursive:true,force:true})});
  const {distillChatKey}=await import("../shared/memory-distiller.mjs");
  const {syncRelationsFromMemories:sync}=await import("../shared/relation-sync.mjs");
  const {roster,resolveScopedRelationEndpoints:resolve}=await import("../shared/relation-evidence.mjs");
  const label={[a]:"测试甲",[b]:"测试乙同学",[c]:"测试丙",[ai]:"小雪bot",[owner]:"测试主人"};
  let seq=0;
  const say=(id,text,key=group,replyToId="")=>m.appendChatLog({chatKey:key,senderId:id,senderName:label[id],text,messageId:String(++seq),replyToId});
  const edge={subj:"测试甲",subj_qq:a,pred:"室友",obj:"测试乙",obj_qq:b,speaker:a};
  const {createFactAuditor}=await import("../shared/memcore/fact-auditor.mjs");
  const auditor=createFactAuditor({localWriteFn:async(_,claims)=>claims.map((_,i)=>i+1),localRevisionFn:async()=>true});
  const run=(relations,factAuditor=auditor)=>distillChatKey(group,cfg,{selfId:bot,force:true,afterLogId:0,factAuditor,
    customDistillFn:async()=>({facts:[],relations})});
  const active=()=>m.listRelations({chatKey:group});
  const refs=id=>db.prepare("SELECT * FROM memory_relation_refs WHERE relation_id=?").all(id);
  const raw=id=>db.prepare("SELECT * FROM memory_relations WHERE id=?").get(id);
  function pad(){
    say(a,"今天我们一起去图书馆整理实验室报告和材料");
    say(c,"明天午后我们要继续准备课程设计说明书");
    say(a,"月底还有一次所有成员参加的集体讨论");
  }
  say(a,"本学期选课已经登记");
  say(b,"今天提前过来登记本学期选课情况");
  say(ai,"自动通知");
  say(owner,"管理消息");
  await t.test("scope, bot, ambiguity and speaker authority",()=>{
    const room=roster(cfg,group);
    assert.equal(resolve(room,edge,a,"测试乙和我住一个寝室").objQQ,b);
    assert.equal(resolve(room,edge,a,"@"+b+" 一起住宿").objQQ,b);
    assert.equal(resolve(room,{...edge,obj:"小雪bot",obj_qq:ai,pred:"领养的AI"},a,"小雪bot是我养的AI").objQQ,ai);
    assert.ok(!resolve(room,{...edge,obj_qq:"20000009"},a,"测试乙是同学"));
    assert.ok(!resolve(room,{...edge,obj_qq:owner},a,"测试主人"));
    assert.ok(!resolve(room,{...edge,obj_qq:"",obj:"测试主人"},a,"测试主人"));
    assert.ok(!resolve(room,{...edge,pred:"是"},a,"测试乙"));
  });
  await t.test("daily, independent groups, reanchor and purge",async()=>{
    const q="我和测试乙是大学室友，不过他今天没来上课";
    pad();say(a,q);const one=String(seq);
    const result=await run([{...edge,quote:q}]);
    assert.equal(result.relations,1,JSON.stringify(result));
    const id=active()[0].id;
    pad();const q2="测试乙和我大学期间住一个寝室";const l=say(a,q2),two=String(seq);
    assert.equal((await run([{...edge,quote:q2}])).relationStats.updated,1);
    assert.equal(refs(id).length,2);
    m.purgeChatLogMessages(group,[one]);
    assert.equal(raw(id).source_log_id,l);
    m.purgeChatLogMessages(group,[two]);
    assert.ok(raw(id).revocation_fence);
    assert.equal(raw(id).quote,"");
    assert.equal(active().length,0);
  });
  await t.test("reverse subject, audit rejection and correction",async()=>{
    pad();
    const quote="测试乙是我亲姐，今天我们一起出门";
    say(a,quote);
    const reverse={...edge,subj:"测试乙",subj_qq:b,obj:"测试甲",obj_qq:a,pred:"亲姐姐",quote};
    const rr=await run([reverse]);assert.equal(rr.relations,1,JSON.stringify(rr));
    const id=active()[0].id;
    pad();const no="之前测试乙是亲姐姐的说法是误会，现在正式澄清";
    say(a,no);
    assert.equal((await run([{op:"revoke",id,speaker:a,quote:no}])).relationStats.revoked,1);
    pad();
    const proposals=["测试乙不是我的室友","如果测试乙是我室友就好了","测试乙和我组CP只是玩笑","测试乙是我的室友吗"].map(quote=>{
      say(a,quote);return {...edge,quote};
    });
    const gossip="测试甲和测试乙是一对情侣";say(c,gossip);
    const res=await run([...proposals,{...edge,speaker:c,quote:gossip}],{mode:"cloud",
      auditWriteFacts:async({claims})=>({decisions:claims.map(()=>({decision:"reject"}))})});
    assert.equal(res.relations,0);
    assert.ok(res.relationStats.audited>0);
    assert.ok(res.relationStats.resolved<5);
  });
  const save=(scope,content,status="fact")=>m.saveMemory({scope,aboutQQ:a,aboutName:"测试甲",content,status,speakerQQ:a,source:"inline",tier:2}).id;
  await t.test("joint reply, source lineage, recall and log aging",async()=>{
    pad();
    const question=say(c,"测试甲，测试乙是你的高中同学吗？");
    const parent=String(seq);
    const answer=say(a,"是的",group,parent);
    const r=await run([{...edge,pred:"高中同学",quote:"是的"}]);
    assert.equal(r.relations,1,JSON.stringify(r));
    const id=active()[0].id;
    assert.deepEqual(refs(id).map(x=>x.live_log_id).sort(),[question,answer].sort());
    m.purgeChatLogMessages(group,[parent]);
    assert.equal(raw(id).obsolete,1);
    pad();
    const q="测试乙和我一起在同一个实验室读研究生";
    const log=say(a,q),mid=String(seq);
    const candidate={...edge,pred:"实验室同门",quote:q};
    assert.equal((await run([candidate])).relations,1);
    const rel=active()[0].id;
    const memory=m.saveMemory({scope:group,content:q,aboutQQ:a,speakerQQ:a,aboutName:label[a],source:"self-distill",sourceRefs:[{logId:log,speakerId:a}]});
    const opts={chatKey:group,force:true,factAuditor:auditor,customSyncFn:async()=>({relations:[{...candidate,source_memory_ids:[memory.id]}]})};
    const syncResult=await sync(cfg,opts);
    assert.ok(syncResult.relationStats.updated,JSON.stringify(syncResult));
    assert.equal(new Set(refs(rel).map(x=>x.group_no)).size,1);
    assert.ok(refs(rel).some(x=>x.memory_id===memory.id));
    m.recordRecallLog({whereKey:group,query:"实验室",hits:[{logIds:[log]}],shownIds:[memory.id]});
    m.purgeChatLogMessages(group,[mid]);
    assert.equal(raw(rel).obsolete,1);
    assert.equal(raw(rel).quote,"");
    assert.equal(db.prepare("SELECT count(*) n FROM memory_recall_log WHERE bot_id=? AND where_key=?").get(bot,group).n,0);
    assert.equal((await sync(cfg,opts)).relations,0);
    pad();
    const text="之前每周都和测试乙一起打球，固定搭档";
    say(a,text);
    const res=await run([{...edge,pred:"固定搭档",quote:text}]);
    assert.equal(res.relations,1,JSON.stringify(res));
    const keep=active()[0].id;
    m.clearChatLogs({chatKey:group});
    assert.equal(raw(keep).source_log_id,0);
    assert.equal(raw(keep).quote,"");
    assert.equal(raw(keep).obsolete,0);
    assert.equal(refs(keep)[0].state,"detached_aged");
    say(b,"今天登记新学期报到信息");
  });
  await t.test("compression keeps support and edits invalidate old versions",async()=>{
    const lOld=say(a,"测试甲和外部丁是大学同班校友",other);
    const lMore=say(a,"测试甲参加大学校友活动",other);
    const old=m.saveMemory({scope:other,aboutQQ:a,aboutName:"测试甲",content:"测试甲和外部丁是大学同班校友",status:"fact",speakerQQ:a,source:"inline",tier:2,sourceLogId:lOld}).id;
    const more=m.saveMemory({scope:other,aboutQQ:a,aboutName:"测试甲",content:"测试甲参加大学校友活动",status:"fact",speakerQQ:a,source:"inline",tier:2,sourceLogId:lMore}).id;
    const opts={chatKey:other,customSyncFn:async()=>({relations:[{...edge,obj:"外部丁",obj_qq:"",pred:"同班校友",source_memory_ids:[old]}]}),factAuditor:auditor};
    const res=await sync(cfg,opts);
    assert.equal(res.relations,1,JSON.stringify(res));
    const id=m.listRelations({chatKey:other})[0].id;
    const items=db.prepare("SELECT * FROM memories WHERE id IN (?,?)").all(old,more);
    const compressed=m.commitCompressionCluster({cluster:{scope:other,ids:[old,more],items,aboutQQ:a},abstractText:"测试甲与外部丁是大学校友"});
    assert.ok(compressed.ok,JSON.stringify(compressed));
    assert.ok(refs(id).some(r=>r.memory_id===compressed.id));
    assert.equal(raw(id).obsolete,0);
    m.updateMemoryContent(compressed.id,"测试甲参加社团活动");
    assert.equal(raw(id).obsolete,1);
    m.deleteRelation(active()[0].id);
  });
  await t.test("scoped historical sync and manual suppression",async()=>{
    const dm="private:"+a;
    const ids=new Map([[group,save(group,"测试甲与外部甲是实验室同门")],[other,save(other,"测试甲与外部乙是羽毛球搭子")],[dm,save(dm,"测试甲与外部丙是高中同学")]]);
    for(const status of ["joke","guess","hearsay"]) save(group,"不可信声明"+status,status);
    m.saveUserWikiCard(a,"混合卡片禁止传递给单群模型");
    const fn=async(prompt,key)=>{
      assert.ok(!prompt.includes("混合卡片")&&!prompt.includes("不可信声明"));
      const obj=key===group?"外部甲":key===other?"外部乙":"外部丙";
      for(const n of ["外部甲","外部乙","外部丙"]) assert.equal(prompt.includes(n),obj===n);
      return {relations:[{...edge,obj,obj_qq:"",pred:key===group?"实验室同门":key===other?"羽毛球搭子":"高中同学",source_memory_ids:[ids.get(key)]}]};
    };
    const opts={customSyncFn:fn,factAuditor:auditor};
    const res=await sync(cfg,opts);
    assert.equal(res.relations,3,JSON.stringify(res));
    assert.equal((await sync(cfg,opts)).processed,0);
    assert.equal(active().length,1);
    const id=active()[0].id;
    m.updateRelation(id,{subjName:"人工甲",pred:"实验室同门",objName:"外部甲"});
    assert.equal(raw(id).manual_locked,1);
    m.deleteRelation(id);
    await sync(cfg,{...opts,force:true});
    assert.equal(active().length,0);
    m.forgetMemoriesByQuery("羽毛球搭子",a);
    assert.equal(m.listRelations({chatKey:other}).length,0);
    m.setNoMemoryUser(a,true);
    assert.equal(m.listRelations({chatKey:dm}).length,0);
    m.setNoMemoryUser(a,false);
  });
  await t.test("legacy card, account filter, known ambiguity and forgotten person",async()=>{
    const u="20000006",key="group:90000001";
    say(u,"登记入群信息",key);
    m.saveUserWikiCard(u,"测试己和外部庚是社团成员");
    const item={subj:"测试己",subj_qq:u,pred:"社团成员",obj:"外部庚",obj_qq:"",source_memory_ids:["wiki-"+u]};
    const opts={force:true,userId:u,customSyncFn:async()=>({relations:[item]}),factAuditor:auditor};
    assert.equal((await sync(cfg,opts)).relations,1);
    const r=active()[0];
    assert.equal(r.source,"wiki-sync");
    db.prepare("INSERT INTO memory_relations(bot_id,chat_key,subj_name,pred,obj_name,created_at) VALUES(?,?,?,?,?,?)")
      .run("10000002",key,"测试己","社团成员","外部庚",Date.now());
    assert.equal(active().length,1);
    say(u,"第二个讨论组",other);
    assert.equal((await sync(cfg,opts)).batches,0);
    m.forgetPerson(u);
    assert.equal(active().length,0);
    assert.equal(refs(r.id).length,0);
    assert.equal(db.prepare("SELECT count(*) n FROM memory_relations WHERE bot_id='10000002' AND obsolete=0").get().n,1);
  });
  await t.test("real digest, combined audit, unknown cursor and identity projection",async()=>{
    const {queryPerson}=await import("../shared/memory-readonly-query.mjs");
    say(b,"新学期准备");
    pad();
    const q="我和测试乙是固定双排搭子";
    say(a,q);
    const item={...edge,pred:"固定双排搭子",quote:q};
    const cursor=m.getDistillCursor(group).lastLogId;
    assert.equal((await run([item],{mode:"cloud",auditWriteFacts:async()=>({decisions:[{decision:"unknown"}]})})).skipped,"audit_unavailable");
    assert.equal(m.getDistillCursor(group).lastLogId,cursor);
    const batches=[];
    const factAuditor=createFactAuditor({localWriteFn:async(u,claims)=>{
      batches.push(claims);return claims.map((_,i)=>i+1);
    }});
    const r=await distillChatKey(group,cfg,{selfId:bot,force:true,afterLogId:0,factAuditor,
      customDistillFn:async()=>({facts:[{text:q,speaker:a,about_qq:a,status:"fact",quote:q}],relations:[item]})});
    assert.equal(r.relations,1,JSON.stringify(r));
    assert.equal(batches.length,1);
    assert.equal(batches[0].length,2);
    const personIdOnly=queryPerson({db,botId:bot,chatKey:group,requesterId:a,ownerQQ:owner},{personRef:b,purpose:"identity"});
    assert.equal(personIdOnly.relations,undefined);
    const person=queryPerson({db,botId:bot,chatKey:group,requesterId:a,ownerQQ:owner},{personRef:b,purpose:"intro"});
    assert.ok(person.relations.some(row=>row.objQQ===b));
    const id=active()[0].id;
    m.setNoMemoryUser(b,true);
    assert.equal(raw(id).obsolete,1);
    assert.equal(refs(id).length,0);
    m.setNoMemoryUser(b,false);
  });
  await t.test("scheduled isolated transport and rotation",async()=>{
    const {createScheduledTasks}=await import("../sidecars/gateway/lib/tasks.mjs");
    const {saveConfig,loadConfig}=await import("../shared/config.mjs");
    const {flushRotationMemory}=await import("../shared/rotation-memory.mjs");
    const {registerDefaultFactAuditorProvider}=await import("../shared/memcore/fact-auditor.mjs");
    const key="private:"+c;
    const memory=m.saveMemory({scope:key,content:"测试丙的固定同桌是外部壬",aboutQQ:c,aboutName:label[c],speakerQQ:c,source:"inline"});
    assert.ok(memory.id);
    const openaiFile=new URL("../shared/openai-client.mjs",import.meta.url);
    for(const mode of fs.existsSync(openaiFile)?["acp","openai"]:["acp"]) {
      process.env.HEPCAT_BACKEND=mode;
      process.env.OPENAI_API_KEY="offline";
      saveConfig({...loadConfig(),agentBackend:mode,dryRun:false,memoryDistillEnabled:true,openaiBaseUrl:"https://offline.invalid/v1"});
      const current=loadConfig();
      let calls=0;
      const client=mode==="openai"?new (await import(openaiFile)).OpenAiResponsesClient():{
        createSession:async opts=>{assert.ok(opts.isBackground);return "isolated"},
        prompt:async(s,p,opts)=>{assert.ok(opts.isBackground);assert.ok(p.includes("source_memory_ids"));calls++;return {text:'{"relations":[]}'}}
      };
      globalThis.fetch=async(url,options)=>{
        assert.ok(String(url).endsWith("/responses"));
        const data=JSON.parse(options.body);
        assert.equal(data.store,false);
        assert.ok(JSON.stringify(data.input).includes("source_memory_ids"));
        calls++;
        return Response.json({status:"completed",output_text:'{"relations":[]}'});
      };
      const tasks=createScheduledTasks({getAcpClient:opts=>{assert.ok(opts.isBackground);return client},log:()=>{},getSelfId:()=>bot});
      const res=await tasks.runRelationSync(current,{force:true,chatKey:key});
      assert.equal(res.batches,1,JSON.stringify(res));
      assert.equal(calls,1);
      registerDefaultFactAuditorProvider(()=>auditor);
      const quote="我和外部壬是固定同桌，平时一起做作业";
      say(c,quote,key);say(c,"下周一起去图书馆参加讨论",key);say(c,"我最喜欢阅读自然科学杂志",key);
      m.upsertChatSession(key,"rotation","demo",5);
      const out=await flushRotationMemory({chatKey:key,cfg:current,openai:mode==="openai",reason:"private_idle_3h",existing:m.getChatSession(key),
        client:{prompt:async(s,text,options)=>{
          const prompt=mode==="openai"?options.rotation.build([]).text:text;
          assert.ok(prompt.includes("relations"));
          return {text:JSON.stringify({facts:[],relations:[{speaker:c,quote,pred:"固定同桌",obj:"外部壬"}]})};
        }}});
      assert.equal(out.relationStats?.inserted,1,JSON.stringify(out));
      m.clearChatLogs({chatKey:key});
      db.prepare("DELETE FROM memory_relation_refs WHERE chat_key=?").run(key);
      db.prepare("DELETE FROM memory_relations WHERE chat_key=?").run(key);
    }
    registerDefaultFactAuditorProvider(null);
  });
  await t.test("audit fixes: 2-char prefix no-strongGap, cross-slice roster, aged pre-v5 log, batched audit, panel keyword retire",async()=>{
    const g="group:90000003",u1="20000011",u2="20000012";
    const cfg3={...cfg,allowedGroups:["90000001","90000002","90000003"]};
    m.appendChatLog({chatKey:g,senderId:u1,senderName:"我是达人",text:"初次报到",messageId:"9901"});
    m.appendChatLog({chatKey:g,senderId:u2,senderName:"测试戊成员",text:"这是什么？我是路过看看",messageId:"9902"});
    let llmCalls=0;
    const noTrigger=await distillChatKey(g,{...cfg3,memoryDistillMinMessages:200},{selfId:bot,force:false,afterLogId:0,
      factAuditor:auditor,customDistillFn:async()=>{llmCalls++;return {facts:[],relations:[]}}});
    assert.equal(llmCalls,0,JSON.stringify(noTrigger));
    // Aged pre-v5 source_log_id (deleted from chat_log) + cross-slice accessible_facts roster + batched auditWriteFacts
    m.clearChatLogs({chatKey:g});
    const mPeer=m.saveMemory({scope:g,aboutQQ:u2,aboutName:"测试戊",content:"测试戊在准备考研",status:"fact",speakerQQ:u2,source:"inline",tier:2});
    assert.ok(mPeer.id);
    const mMain=m.saveMemory({scope:g,aboutQQ:u1,aboutName:"测试丁",content:"测试丁和测试戊是考研自习搭子，也是同系师兄妹",status:"fact",speakerQQ:u1,source:"self-distill",tier:2});
    db.prepare("UPDATE memories SET source_log_id=888888 WHERE id=?").run(mMain.id);
    let auditCalls=0;
    const batchedAuditor=createFactAuditor({localWriteFn:async(_,claims)=>{auditCalls++;return claims.map((_,i)=>i+1)}});
    const sr=await sync(cfg3,{chatKey:g,factAuditor:batchedAuditor,customSyncFn:async()=>({relations:[
      {subj:"测试丁",subj_qq:u1,pred:"考研自习搭子",obj:"测试戊",obj_qq:"",source_memory_ids:[mMain.id]},
      {subj:"测试丁",subj_qq:u1,pred:"同系师兄妹",obj:"测试戊",obj_qq:"",source_memory_ids:[mMain.id]},
    ]})});
    assert.equal(sr.relations,2,JSON.stringify(sr));
    assert.equal(auditCalls,1,"same-utterance relations in sync should batch into 1 auditWriteFacts call");
    const synced=m.listRelations({chatKey:g});
    assert.ok(synced.every(r=>r.obj_qq===u2),"cross-slice accessible_facts member should resolve obj_qq even after chat_log clear");
    // Panel relation (source='panel') retired on keyword invalidation
    const pr=m.savePanelRelation({chatKey:g,subjName:"测试丁",subjQQ:u1,pred:"围棋对手",objName:"外部癸"});
    assert.ok(pr.ok);
    const pm=m.saveMemory({scope:g,aboutQQ:u1,aboutName:"测试丁",content:"测试丁围棋对手外部癸",status:"fact",speakerQQ:u1,source:"panel",tier:2});
    m.updateMemoryContent(pm.id,"测试丁现在只下象棋");
    assert.equal(raw(pr.id).obsolete,1,"panel relation should retire when matching panel fact is invalidated");
  });
});
