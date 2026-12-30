// Read exactly the MCP request provided by the parent. HTTP never leaves this process.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
const base=process.env.HEPCAT_TEST_TEMP;
assert.ok(base && fs.existsSync(path.join(base,".fixture")));
assert.equal(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR,base);
os.homedir=()=>base;
globalThis.fetch = async (url,init={})=>{
  const endpoint=new URL(url).pathname;
  if(endpoint==="/v1/responses"){
    const payload=JSON.parse(init.body);
    assert.equal(payload.store,false);
    assert.equal(payload.tools,undefined);
    assert.doesNotMatch(JSON.stringify(payload),/私聊绝密/);
    return Response.json({output_text:"最近喜欢说走起，爱玩团本",model:"offline",usage:{input_tokens:22,output_tokens:10,total_tokens:32}});
  }
  throw new Error("Network disabled for "+endpoint);
};
await import("../../mcp/server.mjs");
