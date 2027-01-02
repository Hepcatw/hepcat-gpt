import {resolveCandidateEvidence} from "./memory-evidence-anchor.mjs";
import {getDb,getActiveBotId,saveVerifiedRelation,looksLikeRuleMemory} from "./memory.mjs";
import {memoryUserAllowed,memoryScopeAllowed} from "./memory-access.mjs";
import {hasSensitiveSecret} from "./memory-v2-helpers.mjs";
import {matchesIdentityLiteral as mentions} from "./memory-identity.mjs";

import {retireEdge} from "./relation-store.mjs";

export const relationPrompt='可附 "relations":[{"op":"add","subj":"测试甲","subj_qq":"10001","pred":"大学室友","obj":"测试乙","obj_qq":"10002","speaker":"10001","quote":"原话"}]。仅当事人亲口确认的现实关系、其他AI归属。允许反向表述，引用问答填答者原话。pred为2至16字具体短谓词，禁止代词、泛系词、玩笑认亲、玩梗CP、假设、疑问、第三方传闻。已知无变化略过，明确解除或纠正输出{"op":"revoke","id":关系ID,"speaker":"答者QQ","quote":"原话"}，也可用outdated。';
export const stats=()=>({proposed:0,resolved:0,audited:0,inserted:0,updated:0,deduplicated:0,revoked:0,rejected:0});
const clean=x=>typeof x==="string" && !hasSensitiveSecret(x) && !looksLikeRuleMemory(x)?x.trim():"";
const valid=id=>/^\d{5,15}$/.test(id);
export function roster(cfg,chat,extra=[],bots=new Set()) {
  const db=getDb(),bot=getActiveBotId(),owner=String(cfg.ownerQQ||"");
  const privileged=!!owner && (!chat || chat==="private:"+owner);
  const names=new Map(),hidden=new Set(),machines=new Set([...bots,...(cfg.ignoredBotIds||[]).map(String)]);
  const allowed=id=>valid(id)&&id!==bot&&(privileged||id!==owner)&&memoryUserAllowed(id);
  function add(id,label) {
    if(!valid(id)) return;
    const name=clean(label).slice(0,32);
    if(!allowed(id)){ if(name) hidden.add(name);return; }
    if(!names.has(id)) names.set(id,new Set());
    if(name) names.get(id).add(name);
  }
  for(const r of db.prepare("SELECT sender_id,sender_name FROM memory_chat_log WHERE bot_id=? AND chat_key=? GROUP BY sender_id,sender_name ORDER BY max(id) DESC").all(bot,chat)) add(r.sender_id,r.sender_name);
  const factScopes=chat.startsWith("private:")?[chat,"user:"+chat.slice(8)]:chat?[chat]:["global"];
  for(const s of factScopes)
    for(const r of db.prepare("SELECT DISTINCT about_qq,about_name FROM accessible_facts WHERE bot_id=? AND scope=? AND obsolete=0 AND about_qq<>'' AND about_name<>''").all(bot,s))
      add(r.about_qq,r.about_name);
  for(const r of extra) {
    add(r.sid,r.name);
    for(const m of r.text.matchAll(/@(\d{5,15})(?!\d)/g)) add(m[1],"");
  }
  for(const r of db.prepare("SELECT DISTINCT sender_name FROM chat_log WHERE bot_id=? AND chat_key=? AND (sender_id=? OR NOT memory_allowed('',sender_id,''))").all(bot,chat,privileged?"":owner))
    if(r.sender_name) hidden.add(r.sender_name);
  const profiles=db.prepare("SELECT user_id,nickname,alias,handle,evidence_json,is_automated,relationship FROM user_profiles WHERE bot_id=?").all(bot);
  for(const p of profiles) {
    const id=p.user_id;
    if(!allowed(id)) {
      for(const n of [p.nickname,p.alias,p.handle]) if(n) hidden.add(n);
    } else if(names.has(id)) {
      if(p.is_automated || p.relationship==="AI机器人") machines.add(id);
      try {
        const a=JSON.parse(p.evidence_json).alias;
        if(a?.chatKey===chat && a.speaker===id && db.prepare("SELECT 1 FROM memory_chat_log WHERE bot_id=? AND chat_key=? AND id=? AND sender_id=?").get(bot,chat,a.logId,id)) add(id,a.text);
      } catch {}
    }
  }
  const hits=n=>[...names].filter(([,ns])=>[...ns].some(x=>x===n || mentions(x,n))).map(([id])=>id);
  const unique=(n,id)=>{const h=hits(n);return h.length===1&&h[0]===id};
  const unsafe=text=>[...hidden].some(n=>mentions(text,n)) || (!privileged && !!owner && text.includes(owner)) || [...text.matchAll(/@(\d{5,15})(?!\d)/g)].some(m=>!allowed(m[1]));
  const existing=db.prepare("SELECT * FROM accessible_relations WHERE bot_id=? AND chat_key=? AND obsolete=0 ORDER BY id DESC LIMIT 80").all(bot,chat)
    .filter(r=>[r.subj_qq,r.obj_qq,r.speaker_qq].every(id=>!id||allowed(id))&&!unsafe(r.subj_name+r.pred+r.obj_name));
  const context="[已经记得的人物关系] "+JSON.stringify(existing.map(r=>[r.id,r.subj_name,r.subj_qq,r.pred,r.obj_name,r.obj_qq]));
  return {names,hidden,machines,allowed,unique,hits,unsafe,existing,context,bot,chat,privileged};
}

export function resolveScopedRelationEndpoints(room,r,spk,text) {
  const {names,machines,hits,unique,allowed,unsafe,privileged}=room;
  const pred=clean(r.pred);
  if(!allowed(spk)||machines.has(spk)||[...pred].length<2||[...pred].length>16||
    unsafe(text)||unsafe([r.subj,r.obj,pred].join(" "))||hasSensitiveSecret(text)) return;
  function bind(raw,label) {
    let id=String(raw||"").trim();
    const n=clean(label);
    if(!n || n.length>32) return;
    const ids=hits(n);
    if(!id && ids.length===1) id=ids[0];
    if(!id) return !ids.length && ![...room.hidden].some(name=>mentions(name,n)) && mentions(text,n) && !/^\d+$/.test(n)?{id,n}:null;
    if(!allowed(id)||!names.has(id)) return;
    const aliases=[...names.get(id)];
    const tagged=[...text.matchAll(/@(\d{5,15})(?!\d)/g)].some(m=>m[1]===id);
    if(id!==spk && !tagged && ![...aliases,n].some(x=>unique(x,id)&&mentions(text,x))) return;
    if(ids.length && !ids.includes(id)) return;
    return {id,n:aliases[0] || (tagged?id:n)};
  }
  const a=bind(r.subj_qq,r.subj),b=bind(r.obj_qq,r.obj);
  if(!a||!b||a.id===b.id||(!privileged && a.id!==spk && b.id!==spk)) return;
  const machine=machines.has(a.id)||machines.has(b.id);
  return {chatKey:room.chat,botId:room.bot,subjQQ:a.id,subjName:a.n,objQQ:b.id,objName:b.n,pred,speakerQQ:spk,
    claim:"【关系】"+a.n+"("+a.id+") "+pred+" "+b.n+"("+b.id+")，声明者"+spk+(machine?"，仅核准AI归属":"")};
}

export function prepareDaily(room,result,entries,groups,count,anchor=(item,uid)=>
    resolveCandidateEvidence({db:getDb(),botId:room.bot,scope:room.chat,entries},item,uid)) {
  const out=[];
  for(const item of result.relations||[]) {
    count.proposed++;
    const spk=String(item?.speaker||""),q=clean(item?.quote);
    if(!q||!room.allowed(spk)||room.machines.has(spk)) continue;
    let resolvedItem=item;
    let proof=anchor(resolvedItem,spk);
    if (proof?.ok && !Object.hasOwn(resolvedItem,"question_source") && proof.replyToId) {
      const aIdx=entries.findIndex(e=>Number(e?.logId ?? e?.id)===proof.logId);
      const pHits=entries.map((e,idx)=>({e,idx})).filter(({e})=>String(e?.messageId ?? e?.message_id ?? "")===String(proof.replyToId));
      if (aIdx>=0 && pHits.length===1 && pHits[0].idx<aIdx) {
        const qaItem={...resolvedItem,question_source:"L"+(pHits[0].idx+1),source:"L"+(aIdx+1)};
        const qaProof=anchor(qaItem,spk);
        if (qaProof?.ok) {
          resolvedItem=qaItem;
          proof=qaProof;
        }
      }
    }
    if (!proof?.ok || room.unsafe(proof.utterance) || proof.sourceRefs.some(r=>!room.allowed(r.speakerId))) continue;
    const row=entries.find(e=>Number(e?.logId ?? e?.id)===proof.logId);
    const utterance=proof.utterance;
    const refs=proof.sourceRefs.map(r=>({log:r.logId,at:r.saidAt,root:"l:"+r.logId,speaker:r.speakerId,role:r.role}));
    const op=resolvedItem.op||"add";
    const old=room.existing.find(x=>x.id===Number(resolvedItem.id));
    const rev=["revoke","outdated"].includes(op);
    if(rev && (!old||old.manual_locked||![old.subj_qq,old.obj_qq].includes(spk))) continue;
    const edge=rev?null:resolveScopedRelationEndpoints(room,resolvedItem,spk,utterance);
    if(!rev && (!edge||op!=="add")) continue;
    const entry={item:resolvedItem,edge,op,old:rev?old:null,refs,utterance,sourceLogIds:refs.map(x=>x.log),spk};
    out.push(entry);
    count.resolved++;
    if(rev) continue;
    const key=[spk,spk,utterance].join("\0");
    if(!groups.has(key)) groups.set(key,{speakerQQ:spk,aboutQQ:spk,speakerName:row.name,utterance,items:[]});
    groups.get(key).items.push({kind:"relation",candidateId:"rel:"+count.proposed,content:edge.claim,status:"fact",sourceLogIds:entry.sourceLogIds,entry});
  }
  return out;
}

export function commitRelation(room,x,source,count) {
  if(!x.approved || room.bot!==getActiveBotId() || !memoryScopeAllowed(room.chat)) return;
  const db=getDb();
  if(x.old) {
    const live=room.existing.find(r=>r.id===x.old.id);
    if(!live || live.manual_locked || JSON.stringify(live)!==JSON.stringify(x.old)) return;
    retireEdge(db,room.bot,live.id,Math.max(...x.refs.map(r=>Number(r.at)||0))||Date.now());
    db.prepare("INSERT INTO app_meta(key,value) VALUES(?,'1') ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1").run("memory_rev:"+room.bot+":"+room.chat);
    count.revoked++;
    return true;
  }
  const edge=resolveScopedRelationEndpoints(room,x.item,x.spk,x.utterance);
  if(!edge || edge.claim!==x.edge.claim) return;
  const saved=saveVerifiedRelation({...edge,quote:x.item.quote||""},{bot:room.bot,chat:room.chat,source,refs:x.refs,unique:room.unique});
  if(saved.ok) count[!saved.deduplicated?"inserted":saved.updated?"updated":"deduplicated"]++;
  return saved.ok;
}
