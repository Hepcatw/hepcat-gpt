import {createHash} from "node:crypto";
import {getDb,getActiveBotId,getForgetVersion,getNoMemoryUserSet,isCurrentFact,groupWikiFacts,readGroupCard} from "./memory.mjs";
import {memoryScopeAllowed} from "./memory-access.mjs";
import {inSavepoint} from "./sqlite-helpers.mjs";
import {resolveFactAuditor,computeWriteEvidenceDigest,verifyDecisionMatchesLiveEvidence} from "./memcore/fact-auditor.mjs";
import {hasSensitiveSecret} from "./memory-v2-helpers.mjs";
import {roster,stats,resolveScopedRelationEndpoints,commitRelation,relationPrompt} from "./relation-evidence.mjs";

const digest=x=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
function target(scope) {
  if(scope==="global") return "";
  if(/^(group|user|private):\d+$/.test(scope)) return scope.replace(/^user:/,"private:");
}
function eligible(m) {
  return m && isCurrentFact(m) && !m.revocation_fence && m.status==="fact" && m.about_qq &&
    m.source!=="diary" && m.memory_scope!=="group" && !hasSensitiveSecret(m.content) &&
    (!m.speaker_qq || m.speaker_qq===m.about_qq || ["command","panel","inline"].includes(m.source));
}
function supports(db,bot,m,all=false) {
  const at=m.said_at||m.created_at,speaker=m.about_qq;
  if(m.wiki) return [{root:"wiki:"+speaker,token:"wiki:"+digest(m.content),speaker,at}];
  // Abstracts without live provenance must not reintroduce a revoked source.
  if(m.source==="abstract" && db.prepare("SELECT 1 FROM memories WHERE bot_id=? AND compressed_into=? LIMIT 1").get(bot,m.id)) return [];
  const rows=db.prepare("SELECT group_no,role,live_log_id,state FROM memory_source_refs WHERE bot_id=? AND memory_id=? AND source_version=?").all(bot,m.id,m.source_version);
  const groups=[...new Set(rows.map(r=>r.group_no))].map(n=>rows.filter(r=>r.group_no===n));
  const valid=groups.filter(g=>g.every(r=>["active","detached_aged"].includes(r.state)));
  if(rows.length&&!valid.length) return [];
  const group=valid[0];
  if(all && valid.length>1) return valid.flatMap((g,i)=>build(g).map(r=>({...r,alternative:i})));
  return build(group);
  function build(group) {
    const logs=group || (m.source_log_id?[{role:"primary",live_log_id:m.source_log_id}]:[]);
    const refs=[],chat=target(m.scope);
    for(const r of logs) {
      if(!r.live_log_id) continue;
      const l=chat
        ? db.prepare("SELECT sender_id,created_at FROM memory_chat_log WHERE bot_id=? AND chat_key=? AND id=?").get(bot,chat,r.live_log_id)
        : db.prepare("SELECT sender_id,created_at FROM memory_chat_log WHERE bot_id=? AND id=?").get(bot,r.live_log_id);
      if(!l) {
        if(!group && !db.prepare("SELECT 1 FROM chat_log WHERE bot_id=? AND id=?").get(bot,r.live_log_id)) continue;
        return [];
      }
      refs.push({root:"l:"+r.live_log_id,log:r.live_log_id,role:r.role,speaker:l.sender_id,at:l.created_at});
    }
    const key="m:"+m.id;
    refs.push({root:refs.length===1?refs[0].root:key,token:key,mem:m.id,version:m.source_version,at,speaker});
    return refs;
  }
}
function legacy(db,bot,p) {
  if(!p?.wiki_card || hasSensitiveSecret(p.wiki_card) || (p.wiki_sources_json && p.wiki_sources_json!=="[]")) return;
  const uid=p.user_id;
  if(db.prepare("SELECT 1 FROM memories WHERE bot_id=? AND (about_qq=? OR speaker_qq=?) LIMIT 1").get(bot,uid,uid)) return;
  const keys=db.prepare(`SELECT chat_key FROM chat_log WHERE bot_id=? AND sender_id=?
    UNION SELECT chat_key FROM memory_relations WHERE bot_id=? AND ? IN (subj_qq,obj_qq,speaker_qq)
    UNION SELECT chat_key FROM chat_sessions WHERE context_bot_id=? AND chat_key IN (?,?)`)
    .all(bot,uid,bot,uid,bot,"private:"+uid,"private:"+uid+":work");
  if(!db.prepare("SELECT 1 FROM memory_chat_log WHERE bot_id=? AND sender_id=? LIMIT 1").get(bot,uid)) return;
  if(keys.length!==1 || !memoryScopeAllowed(keys[0].chat_key)) return;
  return {wiki:true,id:"wiki-"+uid,scope:keys[0].chat_key,about_qq:uid,content:p.wiki_card,said_at:p.wiki_updated_at||p.updated_at};
}
const extra=rows=>rows.map(m=>({sid:m.about_qq,name:m.about_name||"",text:m.content}));
export async function syncRelationsFromMemories(cfg,{chatKey,userId,force=false,maxBatches=Infinity,customSyncFn,factAuditor}={}) {
  const db=getDb(),bot=getActiveBotId(),version=getForgetVersion(),count=stats();
  if(!bot||cfg.botQQ && String(cfg.botQQ)!==bot) return {ok:false,reason:"account_unavailable"};
  const auditor=resolveFactAuditor(cfg,{overrideAuditor:factAuditor}),policy=auditor.policyVersion;
  const stale=()=>getActiveBotId()!==bot||getForgetVersion()!==version||auditor.policyVersion!==policy;
  const read=db.prepare("SELECT * FROM accessible_facts WHERE bot_id=? AND id=?");
  const profile=db.prepare("SELECT * FROM accessible_profiles WHERE bot_id=? AND user_id=?");
  const buckets=new Map();
  const marker=m=>"relation_sync:"+bot+":"+(m.wiki?digest(m.id):m.id);
  const ownerKey=String(cfg.ownerQQ||"").trim();
  const signature=m=>digest([policy,m.content,m.source_version,m.about_qq,m.scope,m.said_at,m.about_name,m.source,m.speaker_qq,m.valid_from,m.valid_until,m.source_log_id]);
  const skipSignature=m=>"skip:"+digest([policy,String(version),ownerKey,m.content,m.source_version,m.about_qq,m.scope,m.said_at,m.about_name,m.source,m.speaker_qq,m.valid_from,m.valid_until,m.source_log_id,m.quote||""]);
  const rejectSignature=m=>"reject:"+digest([policy,String(version),ownerKey,m.content,m.source_version,m.about_qq,m.scope,m.said_at,m.about_name,m.source,m.speaker_qq,m.valid_from,m.valid_until,m.source_log_id]);
  const progress=db.prepare("SELECT value FROM app_meta WHERE key=?");
  const writeMeta=db.prepare("INSERT OR REPLACE INTO app_meta(key,value) VALUES(?,?)");
  function enqueue(m) {
    if(!m || userId && userId!==m.about_qq) return;
    const chat=target(m.scope);
    if(chat===undefined || !memoryScopeAllowed(chat) || chatKey!==undefined && chatKey!==chat ||
      !chat && !cfg.ownerQQ || chat.startsWith("private:") && chat.slice(8)!==m.about_qq && chat!=="private:"+cfg.ownerQQ) return;
    const saved=progress.get(marker(m))?.value;
    if(!force && (saved===signature(m) || saved===skipSignature(m) || saved===rejectSignature(m))) return;
    if(!buckets.has(chat)) buckets.set(chat,[]);
    buckets.get(chat).push(m);
  }
  for(const m of db.prepare("SELECT * FROM accessible_facts WHERE bot_id=? AND obsolete=0 AND status='fact' AND revocation_fence=0 ORDER BY id").iterate(bot))
    if(eligible(m)) enqueue(m);
  for(const p of db.prepare("SELECT * FROM accessible_profiles WHERE bot_id=? AND wiki_card<>'' AND (wiki_sources_json='[]' OR wiki_sources_json='' OR wiki_sources_json IS NULL)").iterate(bot)) enqueue(legacy(db,bot,p));
  let batches=0,processed=0;
  outer:for(const [chat,rows] of buckets) {
    if(batches>=maxBatches) break;
    const base=roster(cfg,chat);
    if(stale()) return {ok:false,reason:"source_changed"};
    const safe=[],skippedRows=[];
    for(const m of rows) {
      if(base.allowed(m.about_qq)&&(!m.speaker_qq||base.allowed(m.speaker_qq))&&!base.unsafe([m.content,m.about_name,m.quote].join(" "))&&supports(db,bot,m).length) safe.push(m);
      else skippedRows.push(m);
    }
    if(skippedRows.length) {
      inSavepoint(db,()=>{
        if(stale()||!memoryScopeAllowed(chat)) return;
        for(const m of skippedRows) writeMeta.run(marker(m),skipSignature(m));
      });
    }
    for(let i=0;i<safe.length;i+=20) {
      if(batches>=maxBatches) break outer;
      if(stale()) return {ok:false,reason:"source_changed"};
      const batch=safe.slice(i,i+20),room=roster(cfg,chat,extra(batch));
      const cards=[];
      if(chat.startsWith("group:")) for(const uid of new Set(batch.map(m=>m.about_qq))) {
        const facts=groupWikiFacts(db,uid,getNoMemoryUserSet(),chat);
        const card=readGroupCard(db,uid,chat,facts);
        if(card.current&&!room.unsafe(card.text)&&!hasSensitiveSecret(card.text)&&facts.every(m=>eligible(m)&&!room.unsafe(m.content))) cards.push([uid,card.text]);
      }
      const prompt=[relationPrompt,"仅补全add，必须为每条关系返回非空source_memory_ids数组，逐一引用以下事实ID，Wiki参考不可作为独立依据。只输出JSON对象。",room.context,
        JSON.stringify([...room.names].slice(0,120).map(([id,ns])=>[id,...[...ns].slice(0,2)])),
        JSON.stringify(cards),JSON.stringify(batch.map(m=>[m.id,m.about_qq,m.about_name,m.content]))].join("\n");
      const snapshots=batch.map(m=>digest(supports(db,bot,m,true)));
      const response=await customSyncFn(prompt,chat);
      if(!Array.isArray(response?.relations) && !Array.isArray(response?.facts)) throw Error("Invalid relation result");
      if(stale()||batch.some((m,i)=>digest(supports(db,bot,m,true))!==snapshots[i])) return {ok:false,reason:"source_changed"};
      batches++;
      const pending=[],auditBuckets=new Map();
      for(const item of response.relations||[]) {
        count.proposed++;
        const ids=item?.source_memory_ids;
        if(!Array.isArray(ids)||!ids.length||ids.length>20||item.op&&item.op!=="add") continue;
        const sources=[...new Set(ids)].map(id=>batch.find(m=>m.id===id));
        if(sources.some(m=>!m)) continue;
        const utterance=JSON.stringify(sources.map(m=>[m.about_qq,m.content]));
        const spk=sources.find(m=>!room.machines.has(m.about_qq))?.about_qq ||
          [String(item.subj_qq||""),String(item.obj_qq||"")].find(id=>room.names.has(id)&&!room.machines.has(id)&&
            sources.every(m=>m.speaker_qq===id && room.machines.has(m.about_qq)));
        const edge=resolveScopedRelationEndpoints(room,item,spk,utterance);
        if(!edge||sources.some(m=>![edge.subjQQ,edge.objQQ].includes(m.about_qq))) continue;
        count.resolved++;
        if(stale()) return {ok:false,reason:"source_changed"};
        const refs=sources.flatMap(m=>supports(db,bot,m,sources.length===1));
        if(!refs.length || refs.some(r=>!room.allowed(r.speaker))) continue;
        const candidateId="rel:"+count.proposed;
        const bKey=[spk,utterance].join("\0");
        if(!auditBuckets.has(bKey)) auditBuckets.set(bKey,{spk,utterance,entries:[]});
        auditBuckets.get(bKey).entries.push({candidateId,item:{...item,quote:""},sources,refs,spk,edge,utterance});
      }
      const flatEntries=[...auditBuckets.values()].flatMap(b=>b.entries);
      const rejectedSourceIds=new Set();
      const approvedSourceIds=new Set();
      for(let off=0;off<flatEntries.length;off+=12) {
        if(stale()) return {ok:false,reason:"source_changed"};
        const chunk=flatEntries.slice(off,off+12);
        const uniform=chunk.every(e=>e.spk===chunk[0].spk&&e.utterance===chunk[0].utterance);
        const res=await auditor.auditWriteFacts({
          botId:bot,scope:chat,operation:"relation",
          speakerQQ:uniform?chunk[0].spk:"",aboutQQ:uniform?chunk[0].spk:"",
          utterance:uniform?chunk[0].utterance:"",forgetVersion:String(version),isAborted:stale,
          claims:chunk.map(e=>({
            candidateId:e.candidateId,operation:"relation",claim:e.edge.claim,status:"fact",
            speakerQQ:e.spk,aboutQQ:e.spk,utterance:e.utterance,
            sourceLogIds:e.refs.filter(x=>x.log).map(x=>x.log),
          })),
        });
        count.audited+=chunk.length;
        const rawDecs=Array.isArray(res?.decisions)?res.decisions:[];
        const hasIds=rawDecs.some(d=>typeof d?.candidateId==="string"&&d.candidateId);
        const byId=new Map();
        if(hasIds) {
          const seen=new Set();
          for(const d of rawDecs) {
            const cid=typeof d?.candidateId==="string"?d.candidateId:"";
            if(!cid) continue;
            byId.set(cid,seen.has(cid)?{decision:"unknown"}:d);
            seen.add(cid);
          }
        }
        for(let pos=0;pos<chunk.length;pos++) {
          const entry=chunk[pos];
          const dec=hasIds?byId.get(entry.candidateId):rawDecs[pos];
          if(!dec||dec.decision==="unknown") return {ok:false,reason:"audit_unavailable",relationStats:count};
          if(dec.decision==="approve") {
            pending.push({...entry,audit:dec,approved:true});
            for(const s of entry.sources) approvedSourceIds.add(s.id);
          } else {
            for(const s of entry.sources) rejectedSourceIds.add(s.id);
          }
        }
      }
      const ok=inSavepoint(db,()=>{
        if(stale()||!memoryScopeAllowed(chat)) return false;
        for(const m of batch) {
          const live=m.wiki?legacy(db,bot,profile.get(bot,m.about_qq)):read.get(bot,m.id);
          if(!live||!m.wiki&&!eligible(live)||signature(m)!==signature(live)) return false;
        }
        const current=roster(cfg,chat,extra(batch));
        for(const x of pending) {
          if(!verifyDecisionMatchesLiveEvidence(x.audit,computeWriteEvidenceDigest({
            candidateId:x.candidateId,botId:bot,scope:chat,operation:"relation",utterance:x.utterance,
            speakerQQ:x.spk,aboutQQ:x.spk,claim:x.edge.claim,sourceLogIds:x.refs.filter(r=>r.log).map(r=>r.log),
            forgetVersion:String(version),policyVersion:policy
          }))) return false;
          if(!x.refs.length||digest(x.refs)!==digest(x.sources.flatMap(m=>supports(db,bot,m,x.sources.length===1)))) return false;
        }
        for(const x of pending) {
          const alternatives=new Set(x.refs.map(r=>r.alternative));
          let accepted=false;
          for(const n of alternatives) {
            const part={...x,refs:x.refs.filter(r=>r.alternative===n)};
            if(commitRelation(current,part,x.sources.some(m=>m.wiki)?"wiki-sync":"memory-sync",accepted?stats():count)) accepted=true;
          }
        }
        for(const m of batch) {
          const val=(rejectedSourceIds.has(m.id)&&!approvedSourceIds.has(m.id))?rejectSignature(m):signature(m);
          writeMeta.run(marker(m),val);
        }
        return true;
      });
      if(!ok) return {ok:false,reason:"source_changed"};
      processed+=batch.length;
    }
  }
  count.rejected=count.proposed-count.inserted-count.updated-count.deduplicated;
  return {ok:true,batches,processed,relations:count.inserted,relationStats:count};
}
