import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { bot, peer, isolate } from "./support/sandbox.mjs";
import { makeBridge } from "./support/bridge.mjs";

test("batched history preserves real Responses input prefixes", async t => {
  const {mem,db,base} = await isolate(t,{workingMemoryTurns:80}, folder=>{
    const old = new DatabaseSync(path.join(folder,"qq-bot.sqlite"));
    old.exec(`CREATE TABLE chat_context (chat_key TEXT NOT NULL,bot_id TEXT NOT NULL,
      reset_after INTEGER NOT NULL DEFAULT 0,through_id INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(chat_key,bot_id));
      INSERT INTO chat_context VALUES('private:99990000','10000001',7,52);`);
    old.close();
  });
  const {getConversationContext,replayBounds} = await import("../shared/conversation-context.mjs");
  const {OpenAiResponsesClient} = await import("../shared/openai-client.mjs");
  const {saveUserPersona} = await import("../shared/personas.mjs");
  const {loadConfig,saveConfig} = await import("../shared/config.mjs");
  const bridge = await makeBridge();
  const dm = "private:"+peer;
  const client = new OpenAiResponsesClient();
  t.after(()=>client.close());
  let payload,answer="";
  globalThis.fetch = async (url,opts)=>{
    assert.equal(url,"http://model.invalid/v1/responses");
    payload=JSON.parse(opts.body);
    return Response.json({output_text:answer});
  };
  const add=(key,text,from=peer,account=bot,messageId="")=>mem.appendChatLog({
    chatKey:key,senderId:from,text,botId:account,messageId,
  });
  const ctx=(key,opts={},source=db)=>getConversationContext(source,{
    chatKey:key,items:[{senderId:peer,text:"测试",messageId:"current"}],
    cfg:{botQQ:bot,workingMemoryTurns:10,...opts}
  }).history;
  const pair=(key,i,account=bot)=>{
    add(key,"问题"+i,peer,account);
    add(key,"答复"+i,account,account);
  };
  await t.test("migration keeps existing positions and opt-in for custom budgets",()=>{
    const row=db.prepare("SELECT * FROM chat_context WHERE chat_key='private:99990000'").get();
    assert.deepEqual([row.reset_after,row.through_id,row.replay_start,row.replay_target],[7,52,0,0]);
    assert.deepEqual(replayBounds({}),{target:10,low:8,high:12});
    assert.equal(loadConfig().workingMemoryBatchEnabled,false);
    assert.deepEqual(replayBounds(loadConfig()),{target:80,low:80,high:80});
    for (const size of [0,1,4,5,8,10,20,80,255,256]) {
      const {low,high}=replayBounds({workingMemoryTurns:size,workingMemoryBatchEnabled:true});
      assert.ok(low>=0 && high<=256 && low+high===2*size && high-low<=4);
    }
  });
  saveUserPersona({id:"default",name:"Bot",body:"A fixed demo persona."});
  await t.test("100 adjacent payloads per mode, no network or provider cache assumed",async()=>{
    async function exercise(batch){
      saveConfig({...loadConfig(),workingMemoryTurns:10,workingMemoryBatchEnabled:batch});
      mem.deleteChatSession(dm);
      const id=await client.createSession();
      let previous, shared=0, chars=0, turns=0, sameTurns=0;
      for(let i=1; i<=112; i++){
        const num=String(i).padStart(3,"0");
        const text=num+"号地图已经通关",messageId=String(1234+i);
        answer="好的，第"+num;
        add(dm,text,peer,bot,messageId);
        const built=await bridge(dm,text,peer,{items:[{senderId:peer,senderName:"demo",text,messageId}]});
        const expected=batch && i>13 ? 8+(i-14)%5 : Math.min(i-1,batch?12:10);
        assert.equal(built.history.length,expected*2,"turn "+i);
        if(expected) assert.equal(built.history[0].content,String(i-expected).padStart(3,"0")+"号地图已经通关");
        if(i===14 || i===20) {
          const again=await bridge(dm,text,peer,{items:[{senderId:peer,senderName:"demo",text,messageId}]});
          assert.deepEqual(again.history,built.history,"a rebuilt request cannot move the cursor");
        }
        const r=await client.prompt(id,built.text,{history:built.history});
        assert.equal(r.text,answer);
        add(dm,r.text,bot);
        assert.deepEqual(payload.input.slice(1,-1),built.history);
        assert.equal(JSON.stringify(payload.input).match(/QQ_BRIDGE/g).length,1);
        if(i>=13){
          assert.equal(payload.prompt_cache_key,previous.prompt_cache_key);
          assert.equal(payload.model,previous.model);
          assert.deepEqual(payload.tools,previous.tools);
          assert.deepEqual(payload.input[0],previous.input[0]);
          let k=1;
          while(k<previous.input.length && JSON.stringify(previous.input[k])===JSON.stringify(payload.input[k])) k++;
          if(k>1)shared++;
          sameTurns+=(k-1)/2;
          turns+=expected;
          chars+=JSON.stringify(payload.input).length;
        }
        previous=payload;
      }
      return {shared,meanTurns:turns/100,meanCommonTurns:sameTurns/100,meanChars:chars/100};
    }
    const fixed=await exercise(false),batched=await exercise(true);
    t.diagnostic(JSON.stringify({fixed,batched}));
    assert.equal(fixed.shared,0);
    assert.equal(batched.shared,80);
    assert.equal(fixed.meanTurns,10);
    assert.equal(batched.meanTurns,10);
    assert.equal(batched.meanCommonTurns,7.6);
    assert.equal(fixed.meanChars,batched.meanChars);
    assert.equal(db.prepare("SELECT count(*) n FROM chat_log WHERE chat_key=?").get(dm).n,448);
  });

  await t.test("account isolation, reopen, deletion, disabled mode and manual reset",()=>{
    const key="private:11000002";
    const other="11000003";
    const opts={episodicMemoryEnabled:false,accounts:{[bot]:{},[other]:{}}};
    for(let i=1;i<=14;i++){
      pair(key,i);ctx(key,opts);
      pair(key,i+100,other);
    }
    const a=ctx(key,opts);
    assert.deepEqual([a[0].content,a.length],["问题6",18]);
    assert.equal(ctx(key,{...opts,botQQ:other})[0].content,"问题105");
    const reopened=new DatabaseSync(path.join(base,"qq-bot.sqlite"));
    try {assert.deepEqual(ctx(key,opts,reopened),a);} finally {reopened.close();}
    db.prepare("UPDATE chat_log SET memory_visible=0 WHERE chat_key=? AND text IN ('问题6','答复6')").run(key);
    assert.equal(ctx(key,opts)[0].content,"问题7");
    const fixed=ctx(key,{...opts,workingMemoryBatchEnabled:false});
    assert.equal(fixed.length,20);
    assert.ok(!fixed.some(r=>r.content==="问题6" || r.content==="答复6"));
    assert.equal(ctx(key,{...opts,workingMemoryTurns:0}).length,0);
    assert.equal(db.prepare("SELECT replay_start FROM chat_context WHERE chat_key=? AND bot_id=?").get(key,bot).replay_start,0);
    ctx(key,opts);
    mem.deleteChatSession(key);
    assert.deepEqual(ctx(key,opts),[]);
    pair(key,15);
    assert.deepEqual(ctx(key,opts).map(r=>r.content),["问题15","答复15"]);
    assert.equal(ctx(key,{...opts,botQQ:other})[0].content,"问题105");
  });
  await t.test("a busy group trims unanswered lines in batches",()=>{
    const key="group:123456";
    for(let i=1;i<=50;i++){
      add(key,"第"+i+"条");
      const h=ctx(key);
      assert.equal(h.length,i<=48 ? i : i-17);
      if(i>=49) assert.match(h[0].content,/第18条/);
    }
    assert.equal(ctx(key,{workingMemoryBatchEnabled:false}).length,40);
  });
  await t.test("non-gateway session history also trims in batches and honors immediate disable",async()=>{
    const id=await client.createSession();
    for(let i=1;i<=14;i++){
      answer="answer "+i;
      await client.prompt(id,"message "+i);
      assert.equal(payload.input.length,2+(i===14?8:i-1)*2);
    }
    assert.equal(payload.input[1].content,"message 6");
    saveConfig({...loadConfig(),workingMemoryTurns:0});
    await client.prompt(id,"no previous messages");
    assert.equal(payload.input.length,2);
    assert.equal(client.sessions.get(id).messages.length,0);
  });
});
