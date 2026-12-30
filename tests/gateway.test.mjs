import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fixture, root } from "./support/sandbox.mjs";

function run({env}, job) {
  const r = spawnSync(process.execPath, ["tests/support/gateway-fixture.mjs",job], {
    cwd:root, env, encoding:"utf8", windowsHide:true, timeout:20000, maxBuffer:4*1024*1024,
  });
  if (r.error || r.status !== 0) throw r.error || new Error(job+"\n"+r.stderr+"\n"+r.stdout);
  return JSON.parse(r.stdout.trim());
}

test("restart restores user and delivered assistant, no old bridge scaffolding", t => {
  const f = fixture(t,{dryRun:false});
  const first = run(f,"first");
  assert.equal(first.turns,1);
  const next = run(f,"restart");
  assert.equal(next.turns,2);
  const { input } = next.responses[0];
  assert.deepEqual(input.map(i=>i.role),["developer","user","assistant","user"]);
  assert.equal(input[1].content,"青桔计划837的截止日期是哪天？");
  assert.equal(input[2].content,"周五完成419");
  assert.equal(JSON.stringify(input).match(/QQ_BRIDGE/g).length,1);
  assert.equal(next.usage.measuredTokens,72);
  assert.equal(next.usage.measuredInputTokens,60);
  assert.equal(next.usage.measuredCachedTokens,24);
  assert.equal(next.usage.cacheHitRate,40);
});

test("300 turns, reboots and reconciliation preserve the corrected plan and its history", t => {
  const f=fixture(t,{dryRun:false});
  run(f, "long");
  for(let i=0;i<2;i++){
    if(i===1) {
      const past=run(f,"long-history").responses[0].input.at(-1).content;
      assert.match(past,/变更经过.*周六/);
      assert.match(past,/下周日/);
    }
    const {input}=run(f, "long-restart").responses[0];
    const text = JSON.stringify(input.slice(1));
    assert.match(text,/小桥/);
    assert.match(text,/周日/);
    assert.match(text,/八点/);
    assert.match(text,/东门/);
    assert.doesNotMatch(text,/北门|周六|聊到 10\b/);
    // Reopening the database twice must keep the same first line.
    // The plan question and change-history question add two turns.
    assert.equal(input.length,i===0 ? 22 : 26);
    assert.equal(input[1].content,"中间聊到 290");
    if (i===1) assert.match(input.at(-3).content,/改约经过/);
  }
});

test("interrupted responses keep actual tool usage and never relay stale output", t=>{
  const partial=run(fixture(t,{dryRun:false}),"tool-failed");
  assert.deepEqual(partial.responses.map(r=>r.httpStatus),[200,500]);
  assert.equal(partial.usage.measuredCalls,2);
  assert.equal(partial.usage.measuredTokens,85);
  assert.equal(partial.usage.measuredInputTokens,77,"do not count price multipliers as input tokens");
  assert.equal(partial.outgoing.length,0);
  const forget=run(fixture(t,{dryRun:false}),"forget-during");
  assert.equal(forget.usage.measuredTokens,36);
  assert.equal(forget.usage.silentTokens,36);
  assert.equal(forget.outgoing.length,0);
  assert.equal(forget.logs,0);
});

test("API rejects authentication once, retains 400 fallback and dry run makes no sends", t=>{
  for(const job of ["retry-warm","retry-cold","fallback","dry","batch"]) {
    const result = run(fixture(t,{dryRun:job==="dry"}),job);
    if(job==="dry") {
      assert.equal(result.outgoing.length,0);
      assert.equal(result.usage.measuredCalls,1);
    }
    if(job.startsWith("retry-")) assert.equal(result.failedCalls,1);
    if(job==="fallback") {
      assert.equal(result.usage.measuredCalls,1);
      assert.deepEqual(result.responses.map(a=>a.httpStatus),[400,200]);
    }
    if(job==="batch") assert.equal(result.responses[0].batchLines,1);
  }
});
