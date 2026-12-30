import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fixture, isolate, peer, bot, root, config } from "./support/sandbox.mjs";

function mcp(f,name,args) {
  const input=JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}})+"\n";
  const r=spawnSync(process.execPath,["tests/support/mcp-fixture.mjs"],{
    input,cwd:root,env:process.platform==="win32"?{...f.env,HEPCAT_IPC_SOCK:""}:f.env,windowsHide:true,encoding:"utf8",timeout:15000,maxBuffer:8*1024*1024,
  });
  assert.equal(r.status,0,r.stderr);
  const {result}=JSON.parse(r.stdout.trim());
  assert.ok(!result.isError,JSON.stringify(result.content).slice(0,400));
  return result.structuredContent;
}

test("panel script and new settings",t=>{
  const html=fs.readFileSync(path.join(root,"app","panel.html"),"utf8");
  const code=html.split('<script type="module">')[1].split("</script>")[0];
  const r=spawnSync(process.execPath,["--input-type=module","--check"],{input:code,encoding:"utf8",windowsHide:true});
  assert.equal(r.status,0,r.stderr);
  for(const id of ["workingMemoryTurns","workingMemoryBatchEnabled","episodicMemoryEnabled","mimicDrafts","mimicReview","mimicRollbackDeltaBtn"]) {
    assert.equal(html.split('id="'+id+'"').length,2);
  }
  const f=fixture(t);
  mcp(f,"qq_config_update",{workingMemoryTurns:80,workingMemoryBatchEnabled:false,episodicMemoryEnabled:false});
  const cfg=JSON.parse(fs.readFileSync(path.join(f.base,"bot-config.json"),"utf8"));
  assert.equal(cfg.workingMemoryTurns,80);
  assert.equal(cfg.workingMemoryBatchEnabled,false);
  assert.equal(cfg.episodicMemoryEnabled,false);
  assert.equal(cfg.dryRun,true);
});

test("style and persona proposals require review and preserve the fixed core",async t=>{
  const options={mimicUserQQ:peer,activePersona:"hage"};
  const {mem,base,env}=await isolate(t,options);
  const cfg={...config,...options};
  const mimic=await import("../shared/mimic.mjs");
  const {saveUserPersona}=await import("../shared/personas.mjs");
  const person=saveUserPersona({id:"hage",name:"哈哥",body:[
    "永远保留这段核心人设","<!-- EVOLVE:FOCUS:START -->","初始焦点","<!-- EVOLVE:FOCUS:END -->",
    "<!-- EVOLVE:FEWSHOT:START -->","初始对话示例","<!-- EVOLVE:FEWSHOT:END -->","不改动的尾注",
  ].join("\n")});
  const read=()=>fs.readFileSync(person.filePath,"utf8");
  const before=read();
  for(let i=0;i<250;i++)mem.appendChatLog({chatKey:"group:123456",senderId:peer,botId:bot,text:"[表情]"});
  for(let i=0;i<32;i++)mem.appendChatLog({chatKey:"group:123456",senderId:peer,botId:bot,text:"开荒走起第"+i+"次"});
  mem.appendChatLog({chatKey:"private:"+peer,senderId:peer,botId:bot,text:"私聊绝密"});
  mem.appendChatLog({chatKey:"group:234567",senderId:peer,botId:bot,text:"不在白名单"});
  const limited={...cfg,allowedGroups:["123456"]};
  const delta="最近爱说开荒走起";
  const generate=async(prompt)=>{
    assert.match(prompt,/开荒走起/);
    assert.doesNotMatch(prompt,/私聊绝密|不在白名单/);
    return delta;
  };
  const first=await mimic.runMimicStyleEvolution(limited,{customSummarizeFn:generate});
  assert.equal(first.pending,true);
  assert.equal(mimic.readMimicStyleDelta(cfg),"");
  assert.equal((await mimic.runMimicStyleEvolution(limited,{customSummarizeFn:generate})).ran,false);
  assert.equal(mimic.reviewMimicCandidate(cfg,{kind:"delta",approve:true,id:"bad"}).ok,false);
  assert.ok(mimic.reviewMimicCandidate(cfg,{kind:"delta",approve:false,id:first.draft.id}).rejected);
  assert.equal(mimic.readMimicStyleDelta(cfg),"");
  const other=await mimic.runMimicStyleEvolution(limited,{customSummarizeFn:generate,force:true});
  assert.ok(mimic.reviewMimicCandidate(cfg,{kind:"delta",approve:true,id:other.draft.id}).approved);
  assert.equal(mimic.readMimicStyleDelta(cfg),delta);
  assert.equal(mimic.readMimicStyleDelta({...cfg,activePersona:"second"}),"");
  assert.ok(mimic.rollbackMimicStyle(cfg).ok);
  assert.equal(mimic.readMimicStyleDelta(cfg),"");

  const genCard=async prompt=>{
    await generate(prompt);
    return JSON.stringify({focus:"- **当前主玩游戏与近期焦点**：最近组织大家开荒，喜欢探索团队配合与组队搭档，常在晚上一起研究策略",
      fewShots:Array.from({length:8},(_,i)=>({user:"来打第"+i+"个本吗",reply:"这就来"}))});
  };
  const card=await mimic.runPersonaCardEvolution(limited,{customSummarizeFn:genCard,force:true});
  assert.equal(card.pending,true,card.reason);
  assert.equal(read(),before);
  const accepted=mimic.reviewMimicCandidate(cfg,{kind:"card",approve:true,id:card.draft.id});
  assert.ok(accepted.backup);
  assert.match(read(),/核心人设[\s\S]*常在晚上[\s\S]*不改动的尾注/);
  assert.ok(mimic.rollbackPersonaFile(cfg.activePersona).ok);
  assert.equal(read(),before);
  const stale=await mimic.runPersonaCardEvolution(limited,{customSummarizeFn:genCard,force:true});
  fs.appendFileSync(person.filePath,"人工补充\n");
  assert.equal(mimic.reviewMimicCandidate(cfg,{kind:"card",approve:true,id:stale.draft.id}).ok,false);
  assert.ok(read().endsWith("人工补充\n"));

  if(process.platform==="win32") {
    const f={base,env};
    const generated=mcp(f,"qq_mimic_evolve",{action:"evolve",force:true});
    assert.equal(generated.pending,true,generated.reason);
    assert.equal(mimic.readMimicStyleDelta(cfg),"");
    const applied=mcp(f,"qq_mimic_evolve",{action:"approve",kind:"delta",candidateId:generated.draft.id});
    assert.ok(applied.approved);
    assert.match(mimic.readMimicStyleDelta(cfg),/团本/);
    assert.equal(mem.getTokenUsageStats().summary.measuredTokens,32);
    assert.equal(mem.getTokenUsageStats().summary.bgTokens,32);
  }
  const race=await mimic.runMimicStyleEvolution(cfg,{force:true,customSummarizeFn:async()=>{
    mem.setNoMemoryUser(peer,true);
    return "旧言论";
  }});
  assert.equal(race.ok,false);
  assert.equal(mimic.getMimicStatus(cfg).pendingCard,null);
  assert.equal(mimic.readMimicStyleDelta(cfg),"");
  mem.setNoMemoryUser(peer,false);
  assert.equal(mimic.readMimicStyleDelta(cfg),"");
});
