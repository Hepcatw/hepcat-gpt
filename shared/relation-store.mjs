const columns = {source:"TEXT NOT NULL DEFAULT 'manual'",source_log_id:0,source_memory_id:0,
  source_version:1,revocation_fence:0,manual_locked:0,updated_at:0};
export function needsRelations(db) {
  const names = new Set(db.prepare("PRAGMA table_info(memory_relations)").all().map(r=>r.name));
  if (Object.keys(columns).some(k=>!names.has(k))) return true;
  const objs = db.prepare("SELECT name, sql FROM sqlite_schema WHERE name IN ('memory_relation_refs','relation_logs','relation_mems','relation_groups','idx_chat_roster_cover','relation_wiki_changed','relation_wiki_deleted')").all();
  if (objs.length !== 7) return true;
  for (const o of objs) {
    if ((o.name === "relation_wiki_changed" || o.name === "relation_wiki_deleted")
        && !String(o.sql || "").includes("x.source_version=memory_relations.source_version")) {
      return true;
    }
  }
  return false;
}
export function installRelations(db,add) {
  for(const [k,v] of Object.entries(columns)) add("memory_relations",k,typeof v==="string"?v:"INTEGER NOT NULL DEFAULT "+v);
    db.exec(`CREATE TABLE IF NOT EXISTS memory_relation_refs(
    bot_id TEXT NOT NULL,chat_key TEXT NOT NULL,relation_id INTEGER NOT NULL,
    source_version INTEGER NOT NULL DEFAULT 1, group_no INTEGER NOT NULL DEFAULT 1,
    ref_kind TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'primary',live_log_id INTEGER,memory_id INTEGER,
    memory_source_version INTEGER NOT NULL DEFAULT 0,origin_key TEXT NOT NULL DEFAULT '',
    source_token TEXT NOT NULL DEFAULT '',speaker_id TEXT NOT NULL DEFAULT '',said_at INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'active',created_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(bot_id,chat_key,relation_id,source_version,group_no,ref_kind,role,source_token));
    CREATE INDEX IF NOT EXISTS relation_logs ON memory_relation_refs(bot_id,live_log_id);
    CREATE INDEX IF NOT EXISTS relation_mems ON memory_relation_refs(bot_id,memory_id);
    CREATE INDEX IF NOT EXISTS relation_groups ON memory_relation_refs(bot_id,relation_id,source_version,state);
    CREATE INDEX IF NOT EXISTS idx_chat_roster_cover ON chat_log(bot_id,chat_key,is_bot,memory_visible,sender_id,sender_name,id);`);
  // An unreferenced historic card is itself the source. Its removal must
  // invalidate the edge even when no underlying memory was edited.
  for(const [name,event,guard] of [
    ["relation_wiki_changed","UPDATE OF wiki_card,wiki_sources_json","OLD.wiki_card<>NEW.wiki_card OR OLD.wiki_sources_json<>NEW.wiki_sources_json"],
    ["relation_wiki_deleted","DELETE","1"]
  ]) db.exec(`DROP TRIGGER IF EXISTS ${name};
    CREATE TRIGGER ${name} AFTER ${event} ON user_profiles
    WHEN OLD.wiki_card<>'' AND (${guard}) BEGIN
    UPDATE memory_relation_refs SET state='revoked' WHERE bot_id=OLD.bot_id AND speaker_id=OLD.user_id AND source_token LIKE 'wiki:%';
    UPDATE memory_relations SET obsolete=1,quote='',source_log_id=0,source_memory_id=0,
      revocation_fence=CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
      WHERE bot_id=OLD.bot_id AND manual_locked=0 AND obsolete=0 AND id IN (
        SELECT relation_id FROM memory_relation_refs WHERE bot_id=OLD.bot_id AND speaker_id=OLD.user_id AND source_token LIKE 'wiki:%')
      AND NOT EXISTS (SELECT 1 FROM memory_relation_refs x WHERE x.bot_id=OLD.bot_id AND x.relation_id=memory_relations.id AND x.source_version=memory_relations.source_version
        GROUP BY x.group_no HAVING min(x.state IN ('active','detached_aged'))=1);
    DELETE FROM memory_relation_refs WHERE bot_id=OLD.bot_id AND (relation_id,group_no) IN
      (SELECT relation_id,group_no FROM memory_relation_refs WHERE bot_id=OLD.bot_id AND speaker_id=OLD.user_id AND source_token LIKE 'wiki:%');
    END`);

}
export function retireEdge(db,bot,id,at=Date.now(),lock=false,erase=true) {
  if(erase) db.prepare("DELETE FROM memory_relation_refs WHERE bot_id=? AND relation_id=?").run(bot,id);
  return db.prepare(`UPDATE memory_relations SET obsolete=1,revocation_fence=max(revocation_fence,?),
    manual_locked=max(manual_locked,?),quote='',source_log_id=0,source_memory_id=0,updated_at=?
    WHERE bot_id=? AND id=? RETURNING chat_key`).get(at,+lock,Date.now(),bot,id);
}
export function changeSupport(db,bot,kind,ids,action="revoke",at=Date.now(),replacement=0) {
  if(!ids?.size && !ids?.length) return 0;
  const field=kind==="log"?"live_log_id":kind==="speaker"?"speaker_id":"memory_id";
  const affected=new Set();
  const where="bot_id=? AND "+field+"=?"+(action==="forget"?"":" AND state IN ('active','detached_aged')");
  const find=db.prepare("SELECT DISTINCT relation_id FROM memory_relation_refs WHERE "+where);
  const update= replacement ? "memory_id=?, memory_source_version=1" :
    action==="age" ? "live_log_id=NULL,state='detached_aged'" : "state='revoked',live_log_id=NULL";
  const apply=db.prepare("UPDATE memory_relation_refs SET "+update+" WHERE "+where);
  for(const id of ids) {
    const args=[bot,id];
    for(const r of find.all(...args)) affected.add(r.relation_id);
    apply.run(...(replacement?[replacement]:[]),...args);
  }
  for(const id of affected) {
    const r=db.prepare("SELECT * FROM memory_relations WHERE bot_id=? AND id=?").get(bot,id);
    if(!r || r.obsolete && action!=="forget") continue;
    const next=db.prepare(`SELECT group_no,max(live_log_id) l,max(memory_id) m,coalesce(max(CASE WHEN role<>'question' THEN speaker_id END),max(speaker_id)) s
      FROM memory_relation_refs WHERE bot_id=? AND relation_id=? AND source_version=?
      GROUP BY group_no HAVING min(state IN ('active','detached_aged'))=1 ORDER BY max(said_at) DESC LIMIT 1`).get(bot,id,r.source_version);
    if(action==="forget" || (!next && !r.manual_locked)) retireEdge(db,bot,id,at,false,action==="forget");
    else db.prepare(`UPDATE memory_relations SET quote='',source_log_id=?,source_memory_id=?,speaker_qq=?,updated_at=? WHERE bot_id=? AND id=?`)
      .run(next?.l||0,next?.m||0,next?.s||"",Date.now(),bot,id);
    db.prepare("INSERT INTO app_meta(key,value) VALUES(?,'1') ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1").run("memory_rev:"+bot+":"+r.chat_key);
  }
  return affected.size;
}

export function storeEdge(db,{bot,chat,s,p,o,sid,oid,speaker,quote,source,refs,unique},changed) {
  const now=Date.now(),auto=!!refs;
  const rows=db.prepare("SELECT * FROM memory_relations WHERE bot_id=? AND chat_key=? AND pred=? ORDER BY id DESC").all(bot,chat,p);
  const same=(id,name,old,label)=>id && old ? id===old : name===label || Boolean(id && !old && unique?.(label,id));
  const matches=rows.filter(r=>same(sid,s,r.subj_qq,r.subj_name)&&same(oid,o,r.obj_qq,r.obj_name));
  if(auto) {
    if(!refs.length) return {ok:false,reason:"missing_refs"};
    for(const r of matches) {
      if(r.manual_locked) return {ok:false,reason:"manual_locked"};
      if(r.revocation_fence && refs.some(x=>!x.at || x.at<=r.revocation_fence)) return {ok:false,reason:"revocation_fenced"};
    }
  }
  const prev=matches.find(r=>!r.obsolete && (!auto ||
    ((!sid || r.subj_qq || unique?.(r.subj_name,sid)) && (!oid || r.obj_qq || unique?.(r.obj_name,oid)))));
  if(auto && prev && ((!sid&&prev.subj_qq)||(!oid&&prev.obj_qq))) return {ok:false,reason:"unresolved_identity"};
  const version=prev?.source_version || 1+Math.max(0,...matches.map(r=>r.source_version));
  const first=refs?.find(x=>x.log&&x.role==="answer")||refs?.find(x=>x.log),mem=refs?.find(x=>x.mem);
  const values=[s,sid||prev?.subj_qq||"",o,oid||prev?.obj_qq||"",speaker,quote.slice(0,160),source,first?.log||0,mem?.mem||0,+!auto,now];
  let id=prev?.id;
  if(id) {
    if(!auto) db.prepare("DELETE FROM memory_relation_refs WHERE bot_id=? AND relation_id=?").run(bot,id);
    db.prepare(`UPDATE memory_relations SET subj_name=?,subj_qq=?,obj_name=?,obj_qq=?,speaker_qq=?,quote=?,source=?,
      source_log_id=?,source_memory_id=?,manual_locked=?,updated_at=? WHERE bot_id=? AND id=?`).run(...values,bot,id);
  } else id=Number(db.prepare(`INSERT INTO memory_relations(subj_name,subj_qq,obj_name,obj_qq,speaker_qq,quote,source,
    source_log_id,source_memory_id,manual_locked,updated_at,bot_id,chat_key,pred,source_version,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(...values,bot,chat,p,version,now).lastInsertRowid);
  let added=0;
  if(auto) {
    const groups=db.prepare("SELECT group_no,origin_key,state FROM memory_relation_refs WHERE bot_id=? AND relation_id=? AND source_version=?").all(bot,id,version);
    const roots=[...new Set(refs.map(x=>x.root))].sort().join("|");
    const nums=[...new Set(groups.map(x=>x.group_no))];
    const group=nums.find(n=>{
      const g=groups.filter(x=>x.group_no===n);
      return !g.some(x=>x.state==="revoked") && [...new Set(g.map(x=>x.origin_key))].sort().join("|")===roots;
    }) || Math.max(0,...nums)+1;
    for(const x of refs) added+=db.prepare(`INSERT OR IGNORE INTO memory_relation_refs
      (bot_id,chat_key,relation_id,source_version,group_no,ref_kind,role,live_log_id,memory_id,memory_source_version,origin_key,source_token,speaker_id,said_at,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(bot,chat,id,version,group,x.log?"log":"memory",x.role||"primary",
      x.log||null,x.mem||null,x.version||0,x.root,x.token||x.root,x.speaker||speaker,x.at,now).changes;
  }
  if(!prev || added || !auto || prev.subj_name!==s || prev.obj_name!==o) changed();
  return {ok:true,id,deduplicated:!!prev,updated:!!prev && (added>0 || prev.subj_name!==s || prev.obj_name!==o)};
}
