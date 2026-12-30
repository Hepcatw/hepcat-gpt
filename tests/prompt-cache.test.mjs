import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {isolate,bot,peer} from "./support/sandbox.mjs";
import {makeBridge} from "./support/bridge.mjs";

test("Responses cache boundaries and compatibility retries",async t=>{
  const model="gpt-6.3-astra";
  const {base,mem}=await isolate(t,{openaiModel:model,openaiFastModel:model,openaiWebSearchEnabled:true,workingMemoryTurns:10});
  const {OpenAiResponsesClient}=await import("../shared/openai-client.mjs");
  const {saveUserPersona}=await import("../shared/personas.mjs");
  saveUserPersona({id:"default",name:"demo",body:"完整人设片段。".repeat(260)+"末尾标记"});
  const client=new OpenAiResponsesClient();
  t.after(()=>client.close());
  const requests=[],pending=[];
  globalThis.fetch=async(url,opts)=>{
    assert.equal(url,"http://model.invalid/v1/responses");
    const p=JSON.parse(opts.body);
    requests.push(p);
    assert.equal(p.store,false);
    const step=pending.shift();
    return Response.json(step?.data||{output_text:"ok",usage:{input_tokens:24,output_tokens:1}}, {status:step?.status||200});
  };
  const marked=m=>Array.isArray(m.content)&&m.content.some(c=>c.prompt_cache_breakpoint?.mode==="explicit");
  const bit=m=>({role:m.role,content:typeof m.content==="string"?m.content:m.content[0].text});
  function historicalPrefixes(req){
    const prefixes=[];
    for(let i=1;i<req.input.length-1;i++){
      if(marked(req.input[i]))prefixes.push(JSON.stringify(req.input.slice(0,i+1).map(bit)));
    }
    return prefixes;
  }
  const dm="private:"+peer;
  const bridge=await makeBridge();
  await t.test("100 transitions compare matching explicit endpoints, not remote cache hits",async()=>{
    const session=await client.createSession();
    let previous,matched=0;
    for(let i=1;i<=112;i++){
      const item={senderId:peer,senderName:"demo",messageId:String(i),text:i+"号地图已经通关"};
      mem.appendChatLog({chatKey:dm,botId:bot,...item});
      const built=await bridge(dm,item.text,peer,{items:[item]});
      const snapshot=structuredClone(built.history);
      const reply=await client.prompt(session,built.text,{history:built.history});
      const req=requests.at(-1);
      assert.deepEqual(req.prompt_cache_options,{mode:"explicit"});
      assert.ok(marked(req.input[0]));
      assert.match(bit(req.input[0]).content,/末尾标记/);
      assert.equal(req.input.at(-1).content,built.text);
      assert.ok(req.input.filter(marked).length<=3);
      assert.deepEqual(req.input.slice(1,-1).map(bit),snapshot);
      assert.deepEqual(built.history,snapshot);
      if(i>=13){
        assert.equal(req.prompt_cache_key,previous.prompt_cache_key);
        assert.deepEqual(req.input[0],previous.input[0]);
        assert.deepEqual(req.tools,previous.tools);
        const before=historicalPrefixes(previous);
        const now=historicalPrefixes(req);
        if(now.includes(before.at(-1))) matched++;
      }
      previous=req;
      mem.appendChatLog({chatKey:dm,botId:bot,senderId:bot,isBot:true,text:reply.text});
    }
    assert.equal(matched,80);
    t.diagnostic("matching historical breakpoints 80/100, fixed developer 100/100");
    assert.equal(client.sessions.get(session).messages.length,0);
  });
  const history=Array.from({length:6},(_,i)=>({role:i%2?"assistant":"user",content:"message "+i}));
  const session=await client.createSession();
  await t.test("one-shot jobs have no writes, older models keep their payload shape",async()=>{
    const bg=await client.createSession({isBackground:true});
    await client.prompt(bg,"独立提取",{history});
    const request=requests.at(-1);
    assert.deepEqual(request.prompt_cache_options,{mode:"explicit"});
    assert.equal(request.input.length,2);
    assert.ok(!request.input.some(marked));
    assert.equal(request.prompt_cache_key,undefined);
    assert.doesNotMatch(JSON.stringify(request),/末尾标记|message 1/);
    for(const old of ["gpt-4.1","gpt-5.5","o3","third-party"]){
      await client.prompt(session,"旧接口",{model:old,history});
      assert.equal(requests.at(-1).prompt_cache_options,undefined);
      assert.deepEqual(requests.at(-1).input.slice(1,-1),history);
    }
    await client.prompt(session,"兼容版",{model:"gpt-5.6-sol",history});
    assert.ok(requests.at(-1).input.some(marked));
  });
  await t.test("media stays intact and tool results reuse the marked prefix",async()=>{
    const imagePath=path.join(base,"demo.png");
    fs.writeFileSync(imagePath,"synthetic media");
    await client.prompt(session,"图片",{history,images:[imagePath]});
    const media=requests.at(-1);
    assert.equal(media.prompt_cache_options.mode,"implicit");
    assert.equal(media.input.at(-1).content[1].type,"input_image");
    assert.ok(!marked(media.input.at(-1)));
    pending.push({data:{output:[{type:"function_call",name:"offline_test",call_id:"abcdef",arguments:"{}"}],usage:{input_tokens:20,output_tokens:2}}});
    const answer=await client.prompt(session,"工具",{history});
    assert.equal(answer.llmSteps,2);
    const [first,last]=requests.slice(-2);
    assert.deepEqual(last.input.slice(0,first.input.length),first.input);
    assert.equal(last.input.at(-1).type,"function_call_output");
    assert.equal(last.prompt_cache_options.mode,"implicit");
    assert.equal(last.input.filter(marked).length,3);
  });
  await t.test("retry only on incompatible requests, never double count or drop persona",async()=>{
    const samples=[];
    const unsupported="gpt-6.2-sol";
    const call=()=>client.prompt(session,"请求",{model:unsupported,history,onStepUsage:s=>samples.push(s)});
    pending.push({data:{error:{message:"Unknown parameter: prompt_cache_options"}},status:400});
    await call();
    const [markedReq,fallback]=requests.slice(-2);
    assert.ok(markedReq.input.some(marked));
    assert.equal(fallback.prompt_cache_options,undefined);
    assert.deepEqual(fallback.input,markedReq.input.map(bit));
    assert.equal(fallback.prompt_cache_key,markedReq.prompt_cache_key);
    assert.equal(samples.length,1);
    await call();
    assert.equal(requests.at(-1).prompt_cache_options,undefined);
    const typed="gpt-6.1-sol";
    pending.push({data:{error:{message:"invalid input[0].content[0].prompt_cache_breakpoint"}},status:422});
    await client.prompt(session,"请求",{model:typed,history});
    assert.ok(!requests.at(-1).input.some(marked));
    pending.push({data:{error:{message:"developer role rejected"}},status:400});
    await client.prompt(session,"请求",{model,history});
    assert.ok(requests.at(-2).input.some(marked),"a rejection on one model must not disable another");
    assert.match(requests.at(-1).instructions,/末尾标记/);
    assert.deepEqual(requests.at(-1).input.slice(0,-1),history);
    const n=requests.length;
    pending.push({data:{error:{message:"prompt_cache_options temporary error"}},status:500});
    await assert.rejects(client.prompt(session,"失败",{history}),/HTTP 500/);
    assert.equal(requests.length,n+1);
    await client.prompt(session,"继续",{history});
    assert.ok(requests.at(-1).input.some(marked));
  });
});
