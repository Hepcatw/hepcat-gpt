import {memoryScopeAllowed} from "../memory-access.mjs";
import {retireDerivedFacts,bumpMemoryVersion} from "../memory-privacy.mjs";
import {indexFtsMemoryRow} from "../memory-search-fts.mjs";
import {writeMemorySourceGroup} from "../memory-provenance.mjs";
import {rowsOf} from "../sqlite-helpers.mjs";
import {LEADING_MEM_TS_RE,hasSensitiveSecret,looksLikeRuleMemory,simpleAliasRequest,sameFact,samePersonFact,stripLeadingMemoryTs} from "../memory-v2-helpers.mjs";

export function createWriter({getDb,resolveWriteBotId,getForgetVersion,isSelfMemoryCandidate,isNoMemoryUser,isFactTier,tierFromImportance,
  strongerTier,parseHistoryArr,formatMemoryTimestamp,enrichMemoryRow}) {
  return saveMemoryLocked;

function saveMemoryLocked({
  scope = "global",
  subject = "",
  content,
  importance = 3,
  tier = null,
  aboutQQ = "",
  aboutName = "",
  source = "tool",
  tags = "",
  status = "fact",
  speakerQQ = "",
  saidAt = 0,
  validFrom = "",
  validUntil = "",
  followUpAt = 0,
  followUpQuestion = "",
  quote = "",
  memoryScope = "",
  eventStartAt = 0,
  eventEndAt = 0,
  originalStartAt = 0,
  eventStatus = "",
  sourceRefs = null,
  sourceLogId = null,
  cueLabel = "",
  isOwner = true,
  expectedForgetVersion = null,
  botId = undefined,
}) {
  const rawContent = String(content || "").trim();
  const hasLeadingTs = LEADING_MEM_TS_RE.test(rawContent);
  const baseContent = rawContent.replace(LEADING_MEM_TS_RE, "").trim();
  if (!baseContent) {
    throw new Error("Memory content cannot be empty");
  }
  if (hasSensitiveSecret(baseContent)) {
    return { ok: false, blocked: true, reason: "包含密码、验证码或密钥等敏感信息，不会写入长期记忆" };
  }
  if ((!isOwner || !["panel","command","tool"].includes(source)) && looksLikeRuleMemory(baseContent) && !simpleAliasRequest(baseContent)) {
    return { ok: false, blocked: true, reason: "规则或指令类内容不会写入长期记忆" };
  }
  if (isSelfMemoryCandidate({ scope, subject, content: baseContent, aboutQQ, aboutName })) {
    return { ok: false, blocked: true, reason: "不会为机器人自身写入长期记忆" };
  }
  const cleanScope = String(scope || "global").trim();
  const db = getDb();
  const activeBotId = resolveWriteBotId(db, botId);
  if (!activeBotId) return { ok: false, blocked: true, reason: "account_unavailable" };
  if (expectedForgetVersion !== null && expectedForgetVersion !== undefined && typeof getForgetVersion === "function" && String(getForgetVersion()) !== String(expectedForgetVersion)) {
    return { ok: false, blocked: true, reason: "forget_version_conflict" };
  }
  if (!memoryScopeAllowed(cleanScope)) return {ok:false,blocked:true,reason:"inactive_scope"};
  const mScope = cleanScope.match(/^(?:user|private):(\d+)(?::work)?$/);
  const targetQQ = String(aboutQQ || (mScope ? mScope[1] : "")).trim();
  if ([targetQQ, mScope?.[1], speakerQQ].some(uid => uid && isNoMemoryUser(uid))) {
    return { ok: false, blocked: true, reason: `用户 ${targetQQ} 已开启「不再记住」` };
  }

  const now = Date.now();
  const safeImp = Math.max(1, Math.min(5, Number(importance) || 3));
  const resolvedTier = tier !== null && tier !== undefined && isFactTier(tier)
    ? Number(tier)
    : tierFromImportance(safeImp);
  const cleanStatus = ["fact", "hearsay", "guess", "joke"].includes(String(status || "").trim())
    ? String(status).trim()
    : "fact";
  const cleanSaidAt = Number.isFinite(Number(saidAt)) && Number(saidAt) > 0 ? Math.round(Number(saidAt)) : now;
  const cleanValidFrom = String(validFrom || "").trim().slice(0, 16);
  const cleanValidUntil = String(validUntil || "").trim().slice(0, 16);
  const cleanFollowUpAt = Number.isFinite(Number(followUpAt)) && Number(followUpAt) > 0 ? Math.round(Number(followUpAt)) : 0;
  const cleanFollowUpQ = String(followUpQuestion || "").trim().slice(0, 120);
  const cleanQuote = String(quote || "").trim().slice(0, 160);
  const cleanMemScope = String(memoryScope || "").trim() === "group" ? "group" : "";
  const cleanEventStartAt = Number.isFinite(Number(eventStartAt)) && Number(eventStartAt) > 0 ? Math.round(Number(eventStartAt)) : 0;
  const cleanEventEndAt = Number.isFinite(Number(eventEndAt)) && Number(eventEndAt) > 0 ? Math.round(Number(eventEndAt)) : 0;
  const cleanOriginalStartAt = Number.isFinite(Number(originalStartAt)) && Number(originalStartAt) > 0 ? Math.round(Number(originalStartAt)) : 0;
  const cleanEventStatus = ["", "planned", "confirmed", "postponed", "cancelled", "happened", "unconfirmed"].includes(String(eventStatus || "").trim())
    ? String(eventStatus || "").trim()
    : "";
  const rawCueLabel = String(cueLabel || "").trim();
  const cleanCueLabel = rawCueLabel && [...rawCueLabel].length <= 16 && !hasSensitiveSecret(rawCueLabel) && !looksLikeRuleMemory(rawCueLabel)
    ? rawCueLabel
    : "";
  const incomingSourceRefs = sourceRefs ?? (sourceLogId != null ? [{logId:sourceLogId,speakerId:speakerQQ}] : null);
  if (incomingSourceRefs !== null && (!Array.isArray(incomingSourceRefs) || !incomingSourceRefs.length))
    throw new Error("Invalid memory source refs");

  const who = String(speakerQQ || "").trim();
  const incomingRow = {
    about_qq: targetQQ,
    about_name: aboutName,
    subject,
    content: baseContent,
    speaker_qq: who,
    memory_scope: cleanMemScope,
  };

  // Anti-resurrection forward fence: never allow a stale observation (saidAt <= revocation_fence)
  // to resurrect a revoked/fenced claim for the same (bot_id, scope, about_qq).
  if (targetQQ && cleanStatus === "fact" && source !== "diary") {
    const fencedRows = db.prepare(
      "SELECT id, content, about_qq, about_name, subject, speaker_qq, memory_scope, revocation_fence FROM memories WHERE bot_id=? AND scope=? AND about_qq=? AND revocation_fence>0",
    ).all(activeBotId, cleanScope, targetQQ);
    if (fencedRows.length) {
      for (const fr of fencedRows) {
        if (cleanSaidAt > Number(fr.revocation_fence)) continue;
        if (sameFact(fr.content, baseContent) || samePersonFact(fr, incomingRow)) {
          return { ok: false, blocked: true, reason: "revocation_fenced", fencedBy: fr.id };
        }
      }
    }
  }

  // Match only the same provenance and validity window. An archived remark,
  // someone else's report or a different appointment cannot refresh this one.
  const candidates = db.prepare(`SELECT * FROM accessible_facts WHERE obsolete=0 AND scope=? AND about_qq=?
    AND status=? AND valid_from=? AND valid_until=? AND source!='diary' AND memory_scope=?
    AND (speaker_qq=? OR (about_qq<>'' AND (speaker_qq='' OR speaker_qq=about_qq) AND (?='' OR ?=about_qq)))
    ORDER BY last_accessed_at DESC,id DESC`);
  let dup;
  if (source !== "diary") {
    for (const prior of rowsOf(candidates,cleanScope,targetQQ,cleanStatus,cleanValidFrom,cleanValidUntil,
        cleanMemScope,who,who,who)) {
      if (!targetQQ && prior.subject !== String(subject || "").trim()) continue;
      if (sameFact(prior.content,baseContent) || samePersonFact(prior,incomingRow)) { dup=prior; break; }
    }
  }
  if (dup) {
    const explicit = ["panel","command"].includes(source) || (source === "tool" && isOwner);
    const protectedFact = !explicit && (dup.tier === 0 || ["command","panel"].includes(dup.source));
    const prev = stripLeadingMemoryTs(dup.content);
    if (!protectedFact && cleanSaidAt>=Number(dup.said_at || 0)) {
      const changed = prev !== baseContent;
      const hist = parseHistoryArr(dup.history_json);
      if (changed && hist.at(-1)?.content !== prev) hist.push({at:now,content:prev});
      const stamped = hasLeadingTs ? rawContent : `[${formatMemoryTimestamp(cleanSaidAt)}] ${baseContent}`;
      const follow = cleanFollowUpAt>0 && (!dup.follow_up_at || dup.follow_up_done);
      const curSourceVer = Math.max(1, Number(dup.source_version) || 1);
      const nextSourceVer = changed ? curSourceVer + 1 : curSourceVer;
      let nextSourceLogId = changed ? 0 : (Number(dup.source_log_id) || 0);
      if (incomingSourceRefs) {
        const grp = writeMemorySourceGroup(db, {
          botId: activeBotId,
          scope: dup.scope || cleanScope,
          memoryId: dup.id,
          sourceVersion: nextSourceVer,
          appendGroup: !changed,
          refs: incomingSourceRefs,
          now,
        });
        if (!grp.ok || !grp.primaryLogId) throw new Error("Invalid memory source group");
        if (changed || nextSourceLogId <= 0) nextSourceLogId = grp.primaryLogId;
      }
      const nextCueLabel = changed ? cleanCueLabel : (cleanCueLabel || String(dup.cue_label || ""));
      db.prepare(`UPDATE memories SET content=?,tier=?,importance=?,history_json=?,
        access_count=access_count+CASE WHEN status='joke' THEN 0 ELSE 1 END,last_accessed_at=?,
        follow_up_at=?,follow_up_question=?,follow_up_done=?,
        follow_up_closed_reason=CASE WHEN ? THEN '' ELSE follow_up_closed_reason END,
        said_at=?,quote=?,source=?,source_version=?,source_log_id=?,cue_label=?
        WHERE id=? AND bot_id=?`).run(changed ? stamped : dup.content,strongerTier(dup.tier,resolvedTier),
          Math.max(dup.importance,safeImp),JSON.stringify(hist.slice(-10)),now,
          follow?cleanFollowUpAt:dup.follow_up_at,follow?cleanFollowUpQ:dup.follow_up_question,
          follow?0:dup.follow_up_done,follow?1:0,cleanSaidAt,changed?cleanQuote:dup.quote,
          ["command","panel"].includes(source) ? source : dup.source,
          nextSourceVer, nextSourceLogId, nextCueLabel, dup.id, activeBotId);
      if (changed) {
        db.prepare("UPDATE memories SET embedding=NULL,embedding_model='',embedding_dim=0 WHERE id=? AND bot_id=?").run(dup.id,activeBotId);
        retireDerivedFacts(db,[dup]);
        if (explicit) bumpMemoryVersion(db);
      }
    }
    const updated = db.prepare("SELECT * FROM memories WHERE id=? AND bot_id=?").get(dup.id,activeBotId);
    try { indexFtsMemoryRow(db, updated); } catch {}
    return { ...enrichMemoryRow(updated,now), deduplicated:true };
  }

  const stampedContent = hasLeadingTs ? rawContent : `[${formatMemoryTimestamp(cleanSaidAt)}] ${baseContent}`;
  const tagStr = Array.isArray(tags) ? tags.join(",") : String(tags || "");
  const res = db
    .prepare(
      `INSERT INTO memories (
         scope, subject, content, created_at, importance, access_count, last_accessed_at, obsolete,
         tier, about_qq, about_name, source, tags,
         status, speaker_qq, said_at, valid_from, valid_until, superseded_by,
         follow_up_at, follow_up_question, follow_up_done, quote, memory_scope, bot_id,
         event_start_at, event_end_at, original_start_at, event_status,
         source_log_id, source_version, cue_label
       ) VALUES (?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?)`,
    )
    .run(
      cleanScope,
      String(subject || ""),
      stampedContent,
      now,
      safeImp,
      now,
      resolvedTier,
      targetQQ,
      String(aboutName || ""),
      String(source || "tool"),
      tagStr,
      cleanStatus,
      String(speakerQQ || "").trim(),
      cleanSaidAt,
      cleanValidFrom,
      cleanValidUntil,
      cleanFollowUpAt,
      cleanFollowUpQ,
      cleanQuote,
      cleanMemScope,
      activeBotId,
      cleanEventStartAt,
      cleanEventEndAt,
      cleanOriginalStartAt,
      cleanEventStatus,
      cleanCueLabel,
    );
  const newMemId = Number(res.lastInsertRowid);
  if (incomingSourceRefs) {
    const grp = writeMemorySourceGroup(db, {
      botId: activeBotId,
      scope: cleanScope,
      memoryId: newMemId,
      sourceVersion: 1,
      groupNo: 1,
      refs: incomingSourceRefs,
      now,
    });
    if (!grp.ok || !grp.primaryLogId) throw new Error("Invalid memory source group");
    db.prepare("UPDATE memories SET source_log_id=? WHERE id=? AND bot_id=?").run(grp.primaryLogId, newMemId, activeBotId);
  }
  const inserted = db.prepare("SELECT * FROM memories WHERE id = ? AND bot_id = ?").get(newMemId, activeBotId);
  if (inserted?.id) {
    try { indexFtsMemoryRow(db, inserted); } catch {}
  }
  return enrichMemoryRow(inserted, now);
}

}
