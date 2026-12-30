import test from "node:test";
import assert from "node:assert/strict";
import {isolate,bot,peer} from "./support/sandbox.mjs";
import {makeBridge} from "./support/bridge.mjs";

test("Responses input, usage reporting and text-only history",async t=>{
  const {mem}=await isolate(t);
  const {saveUserPersona}=await import("../shared/personas.mjs");
  const {OpenAiResponsesClient,normalizeOpenAiUsage}=await import("../shared/openai-client.mjs");
  const {saveConfig,loadConfig}=await import("../shared/config.mjs");
  const body="这是未裁剪的人设第一段。\n\n"+"哈哥的口癖与对话示例。".repeat(40)+"\n人设尾部也要原样保留。";
  saveUserPersona({id:"default",name:"哈哥",body});
  const client=new OpenAiResponsesClient();
  t.after(()=>client.close());
  assert.deepEqual(normalizeOpenAiUsage({input_tokens:100,input_tokens_details:{cached_tokens:45,cache_write_tokens:15},
    output_tokens:25,output_tokens_details:{reasoning_tokens:10}}),{
      inputTokens:40,cachedReadTokens:45,cachedWriteTokens:15,outputTokens:25,thoughtTokens:10,totalTokens:125,webSearchCalls:0,
    });
  assert.equal(normalizeOpenAiUsage(null),null);
  assert.equal(normalizeOpenAiUsage({input_tokens:10,input_tokens_details:{cached_tokens:15}}).inputTokens,0);
  const payloads=[],usage=[];
  let outputs=[];
  globalThis.fetch=async(url,options)=>{
    assert.equal(url,"http://model.invalid/v1/responses");
    const payload=JSON.parse(options.body);
    assert.equal(payload.store,false);
    payloads.push(payload);
    const out=outputs.shift();
    if(out?.error) return Response.json({message:"offline failure"},{status:out.error});
    return Response.json(out || {output_text:"好呀",usage:{input_tokens:300,output_tokens:9,total_tokens:309}});
  };
  const session=await client.createSession();
  const bridge=await makeBridge();
  const dm="private:"+peer;
  for(let i=1;i<=80;i++){
    mem.appendChatLog({chatKey:dm,senderId:peer,text:"今天聊到"+i+"，明天接着聊。",botId:bot});
    mem.appendChatLog({chatKey:dm,senderId:bot,text:"行，回头再聊"+i,botId:bot});
  }
  for(const turns of [80,10,0]){
    saveConfig({...loadConfig(),workingMemoryTurns:turns});
    const built=await bridge(dm,"我们刚才聊了什么？");
    const r=await client.prompt(session,built.text,{history:built.history,onStepUsage:e=>usage.push(e)});
    const {input}=payloads.at(-1);
    assert.equal(input.length,2+turns*2);
    assert.equal(input[0].role,"developer");
    assert.ok(input[0].content.includes(body));
    assert.equal(JSON.stringify(input).match(/QQ_BRIDGE/g).length,1);
    if(turns) assert.equal(input[1].content,"今天聊到"+(81-turns)+"，明天接着聊。");
    assert.equal(client.sessions.get(session).messages.length,0);
    assert.equal(r.usage.totalTokens,309);
  }
  assert.equal(usage.length,3);
  const chars=payloads.map(p=>JSON.stringify(p.input).length);
  assert.ok(chars[0]>chars[1] && chars[1]>chars[2]);
  t.diagnostic("80/10/0 turns, request input JSON characters incl. persona "+chars.join("/"));
  outputs=[{output_text:"回答",output:[{type:"web_search_call"}],usage:{input_tokens:20,output_tokens:4}}];
  const web=await client.prompt(session,"测试联网字段",{history:[]});
  assert.equal(web.llmSteps,1);
  assert.equal(web.webSearchCalls,1);
  const tool={output:[{type:"function_call",name:"offline_test",call_id:"x",arguments:"{}"}],usage:{input_tokens:31,output_tokens:4}};
  const last={output_text:"完成",usage:{input_tokens:42,output_tokens:7,input_tokens_details:{cached_tokens:11}}};
  outputs=[tool,last];
  const calls=[];
  const result=await client.prompt(session,"多步请求",{history:[],onStepUsage:e=>calls.push(e)});
  assert.equal(result.llmSteps,2);
  assert.equal(result.usage.totalTokens,84);
  assert.equal(result.usage.cachedReadTokens,11);
  assert.deepEqual(calls.map(x=>x.usage.totalTokens),[35,49]);
  outputs=[tool,{error:500}];
  await assert.rejects(client.prompt(session,"后续失败",{history:[],onStepUsage:e=>calls.push(e)}),/HTTP 500/);
  assert.equal(calls.at(-1).usage.totalTokens,35);
  assert.equal(calls.length,3);
  outputs=[{output_text:"缺失用量"}];
  await client.prompt(session,"请估算",{history:[{role:"user",content:"这里是原话"}],onStepUsage:e=>calls.push(e)});
  assert.equal(calls.at(-1).usage,null);
  assert.match(calls.at(-1).estimateInput,/这里是原话/);
  assert.match(calls.at(-1).estimateInput,/人设尾部/);
  const bg=await client.createSession({isBackground:true});
  await client.prompt(bg,"提炼这条",{history:[{role:"user",content:"绝不进入后台"}],isBackground:true});
  assert.doesNotMatch(JSON.stringify(payloads.at(-1)),/绝不进入后台|人设尾部/);
  mem.recordTokenUsage({backend:"openai",inputTokens:40,cachedReadTokens:45,cachedWriteTokens:15,outputTokens:25,thoughtTokens:10});
  mem.recordTokenUsage({backend:"openai",inputTokens:1000,outputTokens:500,estimated:true});
  const {summary}=mem.getTokenUsageStats();
  assert.equal(summary.measuredTokens,125);
  assert.equal(summary.estimatedTokens,1500);
  assert.equal(summary.cacheHitRate,45);
});
