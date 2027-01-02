import {activeAccountId, memoryScopeAllowed, memoryUserAllowed} from "./memory-access.mjs";
import {hasSensitiveSecret, looksLikeRuleMemory} from "./memory-v2-helpers.mjs";
import {isBlockedUser} from "./safety-guard.mjs";

export function validateMemoryPayload(value, {maxLength = 240} = {}) {
  return typeof value === "string" && !!value.trim() && value.isWellFormed()
    && value.length <= maxLength && !/[\x00-\x08\x0b-\x1f\x7f]/.test(value)
    && !looksLikeRuleMemory(value) && !hasSensitiveSecret(value);
}

const fail = reason => ({ok:false, reason});
const norm = s => typeof s === "string" ? s.normalize("NFC").replaceAll("\r\n", "\n").replaceAll("\r", "\n")
  .replace(/^\[\d{4}-\d\d-\d\d \d\d:\d\d\] ?/,"") : "";
const sender = e => String(e?.sid ?? e?.speakerId ?? e?.senderId ?? e?.sender_id ?? "");
const lineId = e => Number(e?.logId ?? e?.id);
function select({entries=[],entriesByLine}, source, quote) {
  const lines = entriesByLine || new Map(entries.map((e,i)=>[i+1,e]));
  if (source != null) {
    if (typeof source!=="string" && typeof source!=="number") return;
    const match = /^(?:#|L|#L)?([1-9]\d*)$/.exec(String(source).trim());
    if (!match) return;
    const n = Number(match[1]);
    const lookup = key => lines instanceof Map ? lines.get(key) : lines[key];
    return lookup(n) ?? lookup("L"+n) ?? lookup(String(n));
  }
  const rows = entries.length ? entries : lines instanceof Map ? [...lines.values()] : Object.values(lines);
  const hits = rows.filter(e=>norm(e.text).includes(quote));
  if (hits.length===1) return hits[0];
}

export function resolveEvidenceAnchor(opts) {
  const {db,botId,scope,source,speakerQQ} = opts;
  const quote = norm(opts.quote);
  if (!validateMemoryPayload(quote,{maxLength:1200})) return fail("invalid_quote");
  const e = select(opts,source,quote);
  const uid = sender(e);
  if (!e || uid!==String(speakerQQ) || !/^\d{5,15}$/.test(uid) || uid===botId ||
      e.isBotRow || e.isBot || e.is_bot || e.isAutomated || e.automated || e.is_automated ||
      (e.botId && e.botId!==botId) || (e.bot_id && e.bot_id!==botId) ||
      (e.chatKey && e.chatKey!==scope) || (e.chat_key && e.chat_key!==scope) ||
      !Number.isSafeInteger(lineId(e)) || !norm(e.text).includes(quote)) return fail("ambiguous_or_invalid_source");
  if (!db || !botId || activeAccountId(db)!==botId || !/^(group|private):\d{5,15}$/.test(scope)
      || (scope.startsWith("private:") && scope!=="private:"+uid) || !memoryScopeAllowed(scope)
      || !memoryUserAllowed(uid) || isBlockedUser(uid)) return fail("not_allowed");
  const at=e.ts ?? e.created_at ?? e.saidAt;
  const mid=e.messageId ?? e.message_id;
  const reply=e.replyToId ?? e.reply_to_id;
  const r = db.prepare('SELECT * FROM memory_chat_log WHERE bot_id=? AND chat_key=? AND id=? AND sender_id=? AND is_bot=0')
    .get(botId,scope,lineId(e),uid);
  if (!r || norm(r.text)!==norm(e.text) || !norm(r.text).includes(quote)
      || !validateMemoryPayload(norm(r.text),{maxLength:Infinity}) || hasSensitiveSecret(r.sender_name) || looksLikeRuleMemory(r.sender_name)
      || (at!=null && Number(at)!==r.created_at) || (mid!=null && String(mid)!==String(r.message_id))
      || (reply!=null && String(reply)!==String(r.reply_to_id))
      || db.prepare("SELECT 1 FROM user_profiles WHERE bot_id=? AND user_id=? AND (is_automated=1 OR relationship='AI机器人')").get(botId,uid))
    return fail("missing_or_changed");
  return {ok:true,logId:r.id,messageId:r.message_id,replyToId:r.reply_to_id,speakerId:uid,
    saidAt:r.created_at,rowText:r.text,quote};
}

const day = ms => Math.floor((ms+28800000)/86400000);
function isEmailLocalChar(ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57)
    || (c >= 65 && c <= 90)
    || (c >= 97 && c <= 122)
    || ch === "." || ch === "_" || ch === "%" || ch === "+" || ch === "-";
}
function extractMentionIds(text) {
  const s = String(text || "");
  const ids = [];
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] !== "@") continue;
    const prev = i > 0 ? s[i - 1] : "";
    if (isEmailLocalChar(prev)) continue;
    let j = i + 1;
    while (j < s.length && s[j] >= "0" && s[j] <= "9") j += 1;
    const len = j - (i + 1);
    if (len >= 5 && len <= 15) {
      const next = j < s.length ? s[j] : "";
      const nextIsWord = (next >= "0" && next <= "9")
        || (next >= "a" && next <= "z")
        || (next >= "A" && next <= "Z")
        || next === "_";
      if (!nextIsWord) ids.push(s.slice(i + 1, j));
    }
  }
  return ids;
}
const addressed = (text, id) => extractMentionIds(text).every(m => m === id);
const ref = (a,role) => ({logId:a.logId,role,speakerId:a.speakerId,saidAt:a.saidAt});

export function resolveQaEvidencePair(opts) {
  const {db,botId,scope,questionRef,answerRef,answerSpeakerQQ,answerQuote} = opts;
  if (questionRef==null || answerRef==null) return fail("missing_pair");
  const parent = select(opts,questionRef);
  const q = resolveEvidenceAnchor({...opts,source:questionRef,speakerQQ:sender(parent),quote:parent?.text});
  const a = resolveEvidenceAnchor({...opts,source:answerRef,speakerQQ:answerSpeakerQQ,quote:answerQuote});
  if (!q.ok || !a.ok || !q.messageId || q.messageId==="0" || q.messageId!==a.replyToId ||
      q.speakerId===a.speakerId || q.logId>=a.logId || q.saidAt<=0 || a.saidAt<q.saidAt ||
      a.saidAt-q.saidAt>180000 || day(q.saidAt)!==day(a.saidAt) ||
      !addressed(q.rowText,a.speakerId) || !addressed(a.rowText,q.speakerId) ||
      db.prepare("SELECT count(*) n FROM chat_log WHERE bot_id=? AND chat_key=? AND message_id=?")
        .get(botId,scope,q.messageId).n!==1) return fail("invalid_reply");
  return {...a,utterance:"提问("+q.speakerId+"): "+q.rowText+"\n答复("+a.speakerId+"): "+a.rowText,
    sourceRefs:[ref(q,"question"),ref(a,"answer")]};
}

export function resolveCandidateEvidence(opts,item,speakerQQ) {
  if (!item || typeof item!=="object") return fail("invalid_candidate");
  const {source,quote,question_source} = item;
  if (Object.hasOwn(item,"question_source")) return resolveQaEvidencePair({...opts,
    questionRef:question_source,answerRef:source,answerQuote:quote,answerSpeakerQQ:speakerQQ});
  const a = resolveEvidenceAnchor({...opts,source,quote,speakerQQ});
  return a.ok ? {...a,utterance:a.rowText,sourceRefs:[ref(a,"primary")]} : a;
}
