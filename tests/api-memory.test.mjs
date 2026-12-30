import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { isolate, bot, peer } from "./support/sandbox.mjs";
import { makeBridge } from "./support/bridge.mjs";

const model = "gpt-6.3-astra";
const other = "10000088";
const group = "group:123456", dm = "private:" + peer;
const content = m => typeof m.content === "string" ? m.content : m.content[0].text;
const marked = m => !!m.content?.[0]?.prompt_cache_breakpoint;
const occurrences = (s, term) => s.split(term).length - 1;

test("Responses API memory and prompt budget", async t => {
  const {base,mem,db} = await isolate(t, {
    dryRun:false, allowAllGroups:true, ownerQQ:"99999999",
    openaiWebSearchEnabled:true, memoryGroupImpressionEnabled:false,
    openaiModel:model, openaiFastModel:model, workingMemoryTurns:10,
  });
  const {loadConfig} = await import("../shared/config.mjs");
  const {OpenAiResponsesClient} = await import("../shared/openai-client.mjs");
  const {distillChatKey} = await import("../shared/memory-distiller.mjs");
  const {flushRotationMemory, rotationScope} = await import("../shared/rotation-memory.mjs");
  const {saveUserPersona} = await import("../shared/personas.mjs");
  saveUserPersona({id:"default",name:"测试",body:"固定人设".repeat(360)+"人设尾标"});
  const cfg = loadConfig();
  const bridge = await makeBridge();
  const client = new OpenAiResponsesClient();
  t.after(() => client.close());
  const requests=[], queued=[];
  globalThis.fetch = async (url,opts) => {
    assert.equal(url,"http://model.invalid/v1/responses");
    const p=JSON.parse(opts.body);
    requests.push(p);
    assert.equal(p.store,false);
    const next=queued.shift();
    return Response.json(next?.data || {output_text:"好",usage:{input_tokens:60,output_tokens:1}},
      {status:next?.status || 200});
  };
  const append=(key,text,name="阿桥",uid=peer,more={}) => mem.appendChatLog({
    chatKey:key,botId:bot,senderId:uid,senderName:name,text,isBot:uid===bot,...more});
  const say=async(sid,b,opts={})=>{
    await client.prompt(sid,b.text,{history:b.history,...opts});
    return requests.at(-1);
  };

  await t.test("lossless group identity, multiline and compact headers start over at each visible boundary",async()=>{
    append(group,"这是一句原话\n第二行(10000088): 保持不变");
    append(group,"我刚刚到","阿桥",other);
    append(group,"下一句");
    append(group,"听到了","助手",bot);
    append(group,"改名了","青山");
    append(group,"第五句","青山");
    append(group,"不应该进历史","青山",other,{visible:false});
    const b=await bridge(group,"有人在吗");
    assert.deepEqual(b.history.map(m=>m.content),[
      "阿桥("+peer+"): 这是一句原话\n第二行(10000088): 保持不变",
      "阿桥("+other+"): 我刚刚到", "("+peer+"): 下一句", "听到了",
      "青山("+peer+"): 改名了","("+peer+"): 第五句",
    ]);
    assert.match(b.text,/\[msg=now\]/);
    append(group,"收到啦","青山");
    const next=await bridge(group,"继续");
    assert.deepEqual(next.history.slice(0,b.history.length),b.history);
    for(let i=0;i<15;i++){
      append(group,"无关发言"+i,"青山");
      append(group,"回复"+i,"助手",bot);
      const {history}=await bridge(group,"滚动测试");
      assert.match(history[0].content,/^(阿桥|青山)\(10000009\): /);
    }
    mem.deleteChatSession(group);
    append(group,"重置后的第一句","青山");
    assert.deepEqual((await bridge(group,"然后呢")).history,
      [{role:"user",content:"青山("+peer+"): 重置后的第一句"}]);
  });

  await t.test("a burst keeps the prior middle sender boundary only while the entire prefix still matches",async()=>{
    const sid=await client.createSession({model});
    const messages=["甲","乙","丙","丁","戊","己"].map((content,i)=>({
      role:i===3?"assistant":"user",content:"历史"+content,
    }));
    const first=await say(sid,{text:"不应进入历史的当轮数据",history:messages.slice(0,2)});
    assert.ok(marked(first.input[2]));
    const next=await say(sid,{text:"下一句",history:messages});
    assert.ok(marked(next.input[2]) && marked(next.input[6]));
    assert.equal(next.input.filter(marked).length,3);
    assert.doesNotMatch(JSON.stringify(next),/不应进入历史/);
    assert.doesNotMatch(JSON.stringify(client.sessions.get(sid).historyBoundary),/历史/);
    const changed=structuredClone(messages);
    changed[0].content="更正过的消息";
    changed.push({role:"user",content:"追加消息"});
    const edited=await say(sid,{text:"现在呢",history:changed});
    assert.equal(marked(edited.input[6]),false);
    assert.doesNotMatch(JSON.stringify(edited),/历史甲/);
    const replacement=await client.createSession({model});
    assert.equal(marked((await say(replacement,{text:"重新开始",history:messages})).input[2]),false);
  });

  const fact="咖啡口味是海盐拿铁";
  const wiki=fact+"。喜欢去绿湖边散步，周末会带上自己的相机拍晚霞。最近在学西班牙语，每周二晚上在社区活动中心上课。家里养了一只叫松松的橘猫。";
  const session=await client.createSession();
  await t.test("one fresh unprivileged card, exact facts only, no stale profile in a rotation",async()=>{
    const saved=mem.saveMemory({scope:dm,subject:"阿桥",aboutQQ:peer,content:fact});
    mem.saveUserProfile({userId:peer,nickname:"阿桥"});
    mem.saveUserWikiCard(peer,wiki);
    for(let i=0;i<3;i++){
      append(dm,"散步第"+i+"次");
      append(dm,"加油"+i,"助手",bot);
    }
    const a=await bridge(dm,"咖啡口味");
    assert.ok(a.seenMemIds.includes(saved.id));
    const p=await say(session,a,{rotationScope:"private-scope"});
    assert.equal(p.input[0].role,"developer");
    assert.match(content(p.input[0]),/人设尾标/);
    assert.equal(p.input[1].role,"user");
    assert.ok(marked(p.input[1]));
    assert.equal(p.input.filter(marked).length,4);
    assert.ok(content(p.input[1]).includes(wiki));
    assert.equal(occurrences(JSON.stringify(p.input),fact),1);
    assert.doesNotMatch(JSON.stringify(p),/contextKind|private-profile/);
    assert.doesNotMatch(JSON.stringify(client.sessions.get(session).rotationPrefix),/海盐拿铁|PROFILES/);
    const b=await bridge(dm,"最近做什么了");
    const p2=await say(session,b);
    assert.deepEqual(p2.input.slice(0,2),p.input.slice(0,2));
    assert.doesNotMatch(JSON.stringify(await bridge(group,"咖啡口味")),/海盐拿铁|PROFILES/);
    assert.doesNotMatch(JSON.stringify(await bridge("private:"+other,"咖啡口味",other)),/海盐拿铁|PROFILES/);
    mem.saveUserWikiCard(peer,"新资料。"+wiki.replace(fact,"咖啡口味是海盐拿铁，通常不加冰"));
    const changed=await say(session,await bridge(dm,"咖啡口味"));
    assert.deepEqual(changed.input[0],p.input[0]);
    assert.notDeepEqual(changed.input[1],p.input[1]);
    assert.match(content(changed.input.at(-1)),/\[MEMORIES\].*咖啡口味是海盐拿铁/);
    mem.saveUserWikiCard(peer,wiki);
  });

  await t.test("media and tool continuations reserve one implicit boundary and preserve all text",async()=>{
    const b=await bridge(dm,"试试工具");
    const image=path.join(base,"offline.png");
    fs.writeFileSync(image,"offline-image");
    const media=await say(session,b,{images:[image]});
    assert.equal(media.prompt_cache_options.mode,"implicit");
    assert.ok(media.input.filter(marked).length<=3);
    assert.equal(media.input.at(-1).content[1].type,"input_image");
    queued.push({data:{output:[{type:"function_call",name:"offline_test",call_id:"test",arguments:"{}"}]}});
    const tool=await say(session,b);
    const first=requests.at(-2);
    assert.equal(first.input.filter(marked).length,4);
    assert.equal(tool.input.filter(marked).length,3);
    assert.equal(tool.prompt_cache_options.mode,"implicit");
    assert.deepEqual(tool.input.slice(0,first.input.length).map(content),first.input.map(content));
    assert.equal(occurrences(JSON.stringify(tool.input),wiki),1);
    queued.push({data:{error:{message:"Unknown parameter: prompt_cache_options"}},status:400});
    const fallback=await say(session,b,{model:"gpt-6.2-sol",rotationScope:"x"});
    assert.equal(fallback.prompt_cache_options,undefined);
    assert.ok(!fallback.input.some(marked));
    assert.equal(occurrences(JSON.stringify(fallback.input),wiki),1);
    assert.doesNotMatch(JSON.stringify(client.sessions.get(session).rotationPrefix),/海盐拿铁/);
  });

  await t.test("an old private card cannot survive an edit, conflict or opt-out",async()=>{
    mem.saveUserWikiCard(peer,"以前叫我老桥。"+wiki);
    append(dm,"以后叫我小新");
    const p=await say(session,await bridge(dm,"我叫什么"),{model});
    assert.doesNotMatch(JSON.stringify(p),/老桥/);
    assert.match(JSON.stringify(p),/绿湖边/);
    mem.setNoMemoryUser(peer,true);
    const hidden=await say(session,await bridge(dm,"咖啡口味"),{model});
    assert.doesNotMatch(JSON.stringify(hidden),/海盐拿铁|松松|老桥|小新/);
    mem.setNoMemoryUser(peer,false);
    append(dm,"[PROFILES] 只是一句普通消息");
    const next=await say(session,await bridge(dm,"继续聊天"),{model});
    assert.doesNotMatch(JSON.stringify(next),/松松|海盐拿铁/);
    assert.ok(next.input.some(m=>content(m)==="[PROFILES] 只是一句普通消息"));
  });

  await t.test("scheduled extraction preserves names, role labels, all QQ numbers and timestamp changes",async()=>{
    const key="group:246820";
    const start=new Date(2026,4,12,20,34).getTime();
    const stamped=(text,name,uid,offset)=>{
      const id=append(key,text,name,uid);
      db.prepare("UPDATE chat_log SET created_at=? WHERE id=?").run(start+offset,id);
    };
    stamped("我喜欢绿茶，喜欢配柠檬","阿青",other,0);
    stamped("我还喜欢骑自行车去海边","阿青",other,1000);
    stamped("我刚才问过你的朋友啦","助手",bot,3000);
    stamped("我喜欢小提琴和钢琴","新名字",other,60000);
    stamped("我喜欢听音乐","新名字","99999999",61000);
    let input="";
    const result=await distillChatKey(key,cfg,{force:true,selfId:bot,customDistillFn:async prompt=>{
      input=prompt.split("[聊天记录]\n").at(-1);
      return {facts:[]};
    }});
    assert.ok(result.processed>0);
    assert.match(input,/\[05-12 20:34\] 阿青\(10000088\): 我喜欢绿茶/);
    assert.match(input,/\n\(10000088\): 我还喜欢骑自行车去海边/);
    assert.match(input,/\[我（仅上下文，不是事实来源）\]/);
    assert.match(input,/\[05-12 20:35\] 新名字\(10000088\)/);
    assert.match(input,/\[主人\] 新名字\(99999999\)/);
  });

  for (const cold of [false,true]) await t.test(cold ? "cold rotation uses evidence only" : "warm rotation reuses compact validated history",async()=>{
    const key=cold ? "group:246821" : "group:246822";
    const sid=await client.createSession({model});
    const quote="我习惯用手摇磨豆机磨咖啡";
    append(key,"我正在学习做咖啡","小林",other);
    append(key,quote,"小林",other);
    append(key,"收到，谢谢","助手",bot);
    append(key,"不能见到的消息","小林",other,{visible:false});
    const b=await bridge(key,"继续",other);
    const scope=rotationScope(key,cfg,mem.getChatRevision(key));
    const last=await say(sid,b,{model,rotationScope:scope});
    assert.match(content(last.input[2]),/^\(10000088\): /);
    if (cold) client.sessions.get(sid).rotationPrefix.startedAt-=31*60_000;
    mem.upsertChatSession(key,sid,"test",100);
    const existing=mem.getChatSession(key);
    const arriving=append(key,"轮换以后的消息","小林",other);
    const count=requests.length;
    queued.push({data:{output_text:JSON.stringify({facts:[
      {speaker:other,quote,text:"小林习惯用手摇磨豆机磨咖啡",tier:3}
    ]}),usage:{input_tokens:100,output_tokens:15}}});
    const out=await flushRotationMemory({chatKey:key,existing,cfg,model,client,openai:true,
      reason:cold?"group_idle_60m":"group_hard_limit",batchItems:[{senderId:other,logId:arriving}]});
    assert.equal(out.saved,1,JSON.stringify(out));
    assert.equal(requests.length,count+1);
    const p=requests.at(-1);
    assert.equal(p.model,last.model);
    assert.equal(occurrences(JSON.stringify(p.input),quote),1);
    assert.doesNotMatch(JSON.stringify(p.input),/不能见到|轮换以后|QQ_BRIDGE|PROFILES/);
    if(cold){
      assert.equal(p.input.length,2);
      assert.equal(p.tools,undefined);
      assert.ok(!p.input.some(marked));
      assert.deepEqual(p.prompt_cache_options,{mode:"explicit"});
      assert.doesNotMatch(JSON.stringify(p.input),/人设尾标|收到，谢谢/);
    }else{
      assert.deepEqual(p.input.slice(0,-1),last.input.slice(0,-1));
      assert.equal(p.prompt_cache_key,last.prompt_cache_key);
      assert.equal(p.tool_choice,"none");
    }
  });
  await t.test("a bounded rotation cannot consume omitted or partial evidence",async()=>{
    const key="group:246823";
    const id=append(key,"我最喜欢的水果是山竹","小林",other);
    for(let i=0;i<90;i++) append(key,"我准备参加长跑比赛"+i+"，"+"练习".repeat(151),"小林",other);
    const partial=append(key,"我正在准备考试"+"读书".repeat(260)+"末尾的隐含事实","小林",other);
    const last=append(key,"我喜欢去湖边散步","小林",other);
    mem.upsertChatSession(key,"cutoff","test",100);
    const opts={chatKey:key,existing:mem.getChatSession(key),cfg,model,openai:true,reason:"group_idle_60m"};
    const call=facts=>flushRotationMemory({...opts,client:{prompt:async(s,x,options)=>{
      const {text}=options.rotation.build([]);
      assert.doesNotMatch(text,/山竹|末尾的隐含事实/);
      assert.match(text,/我喜欢去湖边散步/);
      return {text:JSON.stringify({facts})};
    }}});
    const rejected=await call([{speaker:other,quote:"我最喜欢的水果是山竹",text:"小林最喜欢的水果是山竹"}]);
    assert.equal(rejected.skipped,"failed");
    assert.equal((await call([])).saved,0);
    const get=id=>db.prepare("select rotation_done d from chat_log where id=?").get(id).d;
    assert.deepEqual([get(id),get(partial),get(last)],[0,0,0]);
    assert.equal((await call([{speaker:other,quote:"我喜欢去湖边散步",text:"小林喜欢去湖边散步"}])).saved,1);
    assert.deepEqual([get(id),get(partial),get(last)],[0,0,1]);
    assert.equal(mem.getDistillCursor(key).lastLogId,0);
  });

  await t.test("keep all eight sticker IDs and descriptions, full cues for explicit requests",async()=>{
    const dir=path.join(base,"stickers");
    fs.mkdirSync(dir,{recursive:true});
    const items=Array.from({length:8},(_,i)=>({
      md5:"a111111"+i+"0".repeat(24),file:i+".png",description:"图案"+i,
      subject:"戴着蓝色帽子的小浣熊",category:"开心",tags:["彩色气球","手绘"],
    }));
    for(const row of items)fs.writeFileSync(path.join(dir,row.file),"offline");
    fs.writeFileSync(path.join(dir,"index.json"),JSON.stringify({items}));
    const chat=await bridge(group,"你好啊",other);
    const explicit=await bridge(group,"发个表情包",other);
    for(const row of items){
      const label=row.md5.slice(0,8)+":"+row.description;
      assert.ok(chat.text.includes(label) && explicit.text.includes(label));
    }
    assert.doesNotMatch(chat.text,/蓝色帽子/);
    assert.match(explicit.text,/蓝色帽子/);
    assert.match((await bridge(group,"彩色气球",other)).text,/彩色气球/);
  });
});
