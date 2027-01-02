// Shared outbound QQ message sender used by both gateway (direct-reply mode) and MCP qq_send_message.
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { loadConfig, resolveOneBotConnection } from "./config.mjs";
import { mdToPlain, splitForQQ } from "./md-to-plain.mjs";
import { completePendingInlineMemory, enqueuePendingInlineMemory, getActiveBotId, getDb, getForgetVersion, getPendingInlineMemoryById, isNoMemoryUser, listPendingInlineMemories, saveMemory } from "./memory.mjs";
import { inSavepoint } from "./sqlite-helpers.mjs";
import { memoryScopeAllowed } from "./memory-access.mjs";
import {stripAffinityTags} from "./memory-v2-helpers.mjs";
import {liveInlineRefs} from "./memory.mjs";
import {validateMemoryPayload} from "./memory-evidence-anchor.mjs";
import { computeWriteEvidenceDigest, createFactAuditor, resolveAuditConfig, resolveFactAuditor, verifyDecisionMatchesLiveEvidence } from "./memcore/fact-auditor.mjs";
import { buildImageSegment, buildMessageSegments, sendGroupMsg, sendPrivateMsg } from "./onebot.mjs";
import { hasExactStickerCodeword, pickStickerByTag } from "./stickers.mjs";
import {
  extractAngleTagsOutsideCode,
  extractPairedBlocksOutsideCode,
  mapOutsideCode,
  scanCodeSpans,
  splitOutsideCode,
} from "./code-spans.mjs";

const INLINE_MEM_TIER_MAP = {
  "永久": { tier: 0, importance: 5 },
  "核心": { tier: 0, importance: 5 },
  "重要": { tier: 3, importance: 4 },
  "一般": { tier: 2, importance: 3 },
  "小事": { tier: 5, importance: 2 },
  "琐碎": { tier: 1, importance: 1 },
  "短暂": { tier: 4, importance: 1 },
};


function isSignedInt(s) {
  const str = String(s || "");
  if (!str) return false;
  let i = str[0] === "-" ? 1 : 0;
  if (i >= str.length) return false;
  for (; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function stripBareTagOutsideCode(text, tagName) {
  const str = String(text ?? "");
  const { tags } = extractAngleTagsOutsideCode(str, [tagName], { allowBare: true, strip: false });
  const bare = tags.filter((t) => !t.hasPayload);
  if (bare.length === 0) return str;
  const out = [];
  let pos = 0;
  for (const t of bare) {
    if (t.start > pos) out.push(str.slice(pos, t.start));
    pos = t.end;
  }
  if (pos < str.length) out.push(str.slice(pos));
  return out.join("");
}

function stripStickerCodewords(segment, stickerTags) {
  const s = String(segment || "");
  if (!s.includes(":")) return s;
  const out = [];
  let cursor = 0;
  let i = 0;
  while (i < s.length) {
    if (s[i] !== ":") { i += 1; continue; }
    let j = i + 1;
    let valid = true;
    while (j < s.length && s[j] !== ":" && j - i - 1 <= 16) {
      const ch = s[j];
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "：") {
        valid = false;
        break;
      }
      j += 1;
    }
    const len = j - i - 1;
    if (valid && len >= 1 && len <= 16 && j < s.length && s[j] === ":") {
      const code = s.slice(i + 1, j);
      if (hasExactStickerCodeword(code)) {
        stickerTags.push(code);
        if (i > cursor) out.push(s.slice(cursor, i));
        cursor = j + 1;
        i = j + 1;
        continue;
      }
    }
    i += 1;
  }
  if (cursor === 0) return s;
  if (cursor < s.length) out.push(s.slice(cursor));
  return out.join("");
}

function protectLiteralMentionsInSpan(spanText, literalAtTokens) {
  const s = String(spanText || "");
  const out = [];
  let cursor = 0;
  let i = 0;
  while (i < s.length) {
    if (s[i] === "[" && s.slice(i, i + 7).toLowerCase() === "[cq:at,") {
      const match = s.slice(i, i + 7);
      const token = `\uE000HPAT${literalAtTokens.length}\uE001`;
      literalAtTokens.push(match);
      if (i > cursor) out.push(s.slice(cursor, i));
      out.push(token);
      i += 7;
      cursor = i;
      continue;
    }
    if (s[i] === "@" && i + 5 < s.length) {
      const c1 = s.charCodeAt(i + 1);
      if (c1 >= 49 && c1 <= 57) {
        let j = i + 2;
        while (j < s.length && j - (i + 1) < 15) {
          const cd = s.charCodeAt(j);
          if (cd < 48 || cd > 57) break;
          j += 1;
        }
        const digitCount = j - (i + 1);
        if (digitCount >= 5 && digitCount <= 15) {
          const token = `\uE000HPAT${literalAtTokens.length}\uE001`;
          literalAtTokens.push("@");
          if (i > cursor) out.push(s.slice(cursor, i));
          out.push(token);
          i += 1;
          cursor = i;
          continue;
        }
      }
    }
    i += 1;
  }
  if (cursor === 0) return s;
  if (cursor < s.length) out.push(s.slice(cursor));
  return out.join("");
}

function restoreLiteralMentions(text, literalAtTokens) {
  let s = String(text || "");
  if (!s.includes("\uE000HPAT")) return s;
  const out = [];
  let pos = 0;
  while (pos < s.length) {
    const start = s.indexOf("\uE000HPAT", pos);
    if (start === -1) break;
    const end = s.indexOf("\uE001", start + 5);
    if (end === -1) break;
    const idxStr = s.slice(start + 5, end);
    if (isSignedInt(idxStr) && Number(idxStr) >= 0 && Number(idxStr) < literalAtTokens.length) {
      if (start > pos) out.push(s.slice(pos, start));
      out.push(literalAtTokens[Number(idxStr)] ?? "");
      pos = end + 1;
      continue;
    }
    out.push(s.slice(pos, start + 5));
    pos = start + 5;
  }
  if (pos === 0) return s;
  if (pos < s.length) out.push(s.slice(pos));
  return out.join("");
}

export function stripInlineMemoryTags(rawText) {
  const memories = [];
  const { tags, strippedText } = extractAngleTagsOutsideCode(rawText, ["mem"], { allowBare: false, strip: true });
  for (const tag of tags) {
    const raw = String(tag.payload || "").trim();
    if (!raw) continue;
    const segs = raw.split("|").map((s) => s.trim()).filter(Boolean);
    let tier = 2;
    let importance = 3;
    let subject = "";
    let content = "";

    if (segs.length >= 3 && INLINE_MEM_TIER_MAP[segs[0]]) {
      ({ tier, importance } = INLINE_MEM_TIER_MAP[segs[0]]);
      subject = segs[1];
      content = segs.slice(2).join(" | ");
    } else if (segs.length >= 2 && INLINE_MEM_TIER_MAP[segs[0]]) {
      ({ tier, importance } = INLINE_MEM_TIER_MAP[segs[0]]);
      content = segs.slice(1).join(" | ");
    } else if (segs.length >= 2) {
      subject = segs[0];
      content = segs.slice(1).join(" | ");
    } else {
      content = raw;
    }

    const contentCheck = content.replace(/[\s.…·\-_,，。!?！？]+/g, "");
    if (content && contentCheck.length >= 2 && !/^(?:内容|事实|记忆|示例|placeholder|content)$/i.test(contentCheck) && content.length <= 240) {
      memories.push({ tier, importance, subject: subject.slice(0, 32), content });
    }
  }
  return { cleaned: strippedText.trim(), memories };
}

export function checkTargetAllowed(cfg, targetType, targetId) {
  if (targetType === "group") {
    if (!cfg.allowAllGroups && !cfg.allowedGroups.includes(String(targetId))) {
      return { ok: false, reason: `Group ${targetId} is not in allowedGroups.` };
    }
    return { ok: true };
  }
  if (targetType === "private") {
    if (cfg.ownerQQ && String(targetId) === String(cfg.ownerQQ)) {
      return { ok: true };
    }
    if (!cfg.allowPrivateNonOwner) {
      return { ok: false, reason: `Private chat to non-owner ${targetId} is disabled.` };
    }
    return { ok: true };
  }
  return { ok: false, reason: `Invalid targetType: ${targetType}` };
}

export async function sendSegmentsToTarget(conn, targetType, targetId, segments) {
  if (targetType === "group") {
    return sendGroupMsg(conn, targetId, segments);
  }
  return sendPrivateMsg(conn, targetId, segments);
}

function inferReplyTargetForBubble(bubbleText, batchItems = [], usedReplyIds = new Set()) {
  if (!Array.isArray(batchItems) || batchItems.length === 0) return undefined;
  const candidates=batchItems.filter(it=>it?.messageId && !it.isBot && !it.is_bot);
  const mentions=[...bubbleText.matchAll(/@([^\s，。！？、,:：!?]+)/gu)].map(m=>m[1]);
  if (mentions.length>1) return;
  const hits=mentions.length ? candidates.filter(it=>mentions.includes(String(it.senderName)) || mentions.includes(String(it.senderId))) : candidates;
  if (hits.length===1 && !usedReplyIds.has(String(hits[0].messageId))) return String(hits[0].messageId);
}

export async function sendFormattedQQMessage({
  targetType,
  targetId,
  text,
  replyToMessageId,
  atUserId,
  batchItems = [],
  onSentSegments,
  avoidGroupAts = null,
  isOwner = false,
  preserveStickers = false,
  allowInlineMemory = true,
  literalWork = false,
  canSendLiteralWork = false,
  requesterId = "",
  forcedStickerPath = "",
}) {
  const cleanType = String(targetType || "").trim();
  const cleanId = String(targetId || "").trim();
  const { cleaned: strippedText, memories: inlineMemories } = literalWork
    ? { cleaned: String(text ?? ""), memories: [] }
    : stripInlineMemoryTags(stripAffinityTags(text));
  const rawText = strippedText.trim();
  if (!cleanId) throw new Error("targetId is required");

  const cfg = loadConfig();
  if (cfg.paused) return { ok: false, blocked: true, reason: "paused", sentCount: 0, deliveredText: "", messageIds: [] };
  const gate = checkTargetAllowed(cfg, cleanType, cleanId);
  if (!gate.ok) return { ok: false, blocked: true, reason: gate.reason };
  const ownerQQ = String(cfg.ownerQQ || "").trim();
  const cleanRequester = String(requesterId || "").trim();
  const allowedOwnerPrivateWork = Boolean(isOwner && cleanType === "private" && cleanId === ownerQQ);
  const allowedNonOwnerPrivateWork = Boolean(
    canSendLiteralWork && !isOwner && cleanType === "private" && cleanId
    && (!cleanRequester || cleanRequester === cleanId)
    && gate.ok
  );
  if (literalWork && (cfg.paused || !(allowedOwnerPrivateWork || allowedNonOwnerPrivateWork))) {
    return { ok: false, blocked: true, reason: "Work output requires an active authorized private work session." };
  }

  // Persist inline <mem:...> tags silently FIRST so silent / <react:...> / NO_REPLY turns never lose memories.
  // Queue only ledger-backed observations. Delivery never waits on cloud inference.
  let savedInlineMemories = 0;
  let pendingInlineMemories = 0;
  if (allowInlineMemory && inlineMemories.length > 0 && !cfg.dryRun && !batchItems?.some(item => isNoMemoryUser(item.senderId))) {
    const scope = cleanType === "private" ? `private:${cleanId}` : `group:${cleanId}`;
    const forgetVersionAtStart = typeof getForgetVersion === "function" ? getForgetVersion() : null;
    const resolveGroupMemAuthor = (mem) => {
      if (!Array.isArray(batchItems) || batchItems.length === 0) return { aboutQQ: "", aboutName: "", rejected: true };
      const uniqueSenders = [...new Map(
        batchItems
          .filter(isHumanBatchItem)
          .map((it) => [String(it.senderId).trim(), String(it.senderName || "").trim()]),
      ).entries()];
      const subj = String(mem?.subject || "").trim();
      const body = String(mem?.content || "").trim();
      const danglingTA = /^(?:ta(?![a-z0-9_-])|本人)/iu.test(body);
      if (subj) {
        if (/^(?:群公共|group)$/i.test(subj)) {
          if (danglingTA) return { aboutQQ: "", aboutName: "", rejected: true };
          return { aboutQQ: "", aboutName: "", memoryScope: "group", rejected: false };
        }
        // Match explicit subject strictly and uniquely by QQ first, then exact sender name.
        const qqMatch = uniqueSenders.filter(([sid]) => sid === subj);
        if (qqMatch.length === 1) {
          return { aboutQQ: qqMatch[0][0], aboutName: qqMatch[0][1], rejected: false };
        }
        const nameMatches = uniqueSenders.filter(([, sname]) => sname && sname === subj);
        if (nameMatches.length === 1) {
          return { aboutQQ: nameMatches[0][0], aboutName: nameMatches[0][1], rejected: false };
        }
        // Explicit subject failed to resolve uniquely: never silently attribute to a different speaker or drop QQ.
        return { aboutQQ: "", aboutName: "", rejected: true };
      }
      if (uniqueSenders.length === 1) {
        return { aboutQQ: uniqueSenders[0][0], aboutName: uniqueSenders[0][1], rejected: false };
      }
      // Multi-speaker batch without explicit subject: refuse unattributed personal / dangling TA facts.
      return { aboutQQ: "", aboutName: "", rejected: true };
    };
    const botQQ = String(cfg?.botQQ || "").trim();
    const isHumanBatchItem = (it) => {
      if (!it || it.isBot || it.is_bot || !it.text) return false;
      const sid = String(it.senderId || "").trim();
      if (!/^\d{5,15}$/.test(sid)) return false;
      if (sid === botQQ || it.isAutomated || (Array.isArray(cfg.ignoredBotIds) && cfg.ignoredBotIds.some(id=>String(id)===sid))) return false;
      if (typeof isNoMemoryUser === "function" && isNoMemoryUser(sid)) return false;
      return true;
    };
    for (const mem of inlineMemories.slice(0, 3)) {
      if (!validateMemoryPayload(mem.content)) continue;
      const target = cleanType === "private"
        ? { aboutQQ: cleanId, aboutName: isOwner ? "老大" : "", rejected: false }
        : resolveGroupMemAuthor(mem);
      if (target.rejected) continue;
      if (!target.aboutQQ && target.memoryScope !== "group") continue;
      if (!target.aboutQQ && /^(?:ta(?![a-z0-9_-])|本人)/iu.test(String(mem.content || "").trim())) continue;
      const items=batchItems.filter(it=>isHumanBatchItem(it) && (!target.aboutQQ || String(it.senderId)===target.aboutQQ));
      if (new Set(items.map(it=>String(it.senderId))).size!==1 || items.some(it=>!it.logId)) continue;
      const speakerQQ=String(items[0].senderId);
      const evidenceText=items.map(it=>it.text).join("\n");
      const sourceRefs=items.map(it=>({logId:it.logId,speakerId:speakerQQ,quote:it.text}));
      const resolvedSubject = target.memoryScope === "group"
        ? "群公共"
        : (target.aboutName || mem.subject || (cleanType === "private" && isOwner ? "老大" : ""));
      const ownerQQ = String(cfg?.ownerQQ || "").trim();
      const effectiveIsOwner = Boolean(isOwner) && Boolean(
        ownerQQ && (
          speakerQQ === ownerQQ
          || target.aboutQQ === ownerQQ
          || scope === `private:${ownerQQ}`
        )
      );
      try {
        const q = enqueuePendingInlineMemory({
          scope,
          subject: resolvedSubject,
          aboutQQ: target.aboutQQ,
          aboutName: target.aboutName,
          speakerQQ,
          memoryScope: target.memoryScope || "",
          content: mem.content,
          importance: mem.importance,
          tier: mem.tier,
          evidenceText, sourceRefs,
          isOwner: effectiveIsOwner,
          forgetVersion: forgetVersionAtStart ?? "",
        });
        if (q?.ok && q.queued) pendingInlineMemories += 1;
      } catch {}
    }
    if (pendingInlineMemories > 0) {
      queueMicrotask(() => { drainPendingInlineMemories().catch(() => {}); });
    }
  }

  // Foreground <affinity .../> execution has been retired; affinity changes now run exclusively
  // in background distiller / owner manual commands. Keep affinityChangesApplied=0 for caller parity.
  const affinityChangesApplied = 0;

  const hasForcedSticker = !literalWork && Boolean(forcedStickerPath && fs.existsSync(forcedStickerPath));
  const isSilentText = !rawText || rawText === "NO_REPLY" || (!literalWork && /^NO_REPLY\b/.test(rawText));

  const noDelivery = () => ({
    ok: true, dryRun: Boolean(cfg.dryRun), targetType: cleanType, targetId: cleanId,
    sentCount: 0, savedInlineMemories, ...(pendingInlineMemories > 0 ? { pendingInlineMemories } : {}), affinityChangesApplied, messageIds: [], results: [],
  });

  const voiceProbe = !literalWork ? extractPairedBlocksOutsideCode(rawText, "voice", { strip: true }) : null;
  const isSingleVoiceOnly = Boolean(
    voiceProbe
    && voiceProbe.blocks.length === 1
    && voiceProbe.strippedText.trim() === ""
    && voiceProbe.blocks[0].content.length > 0
    && !voiceProbe.blocks[0].content.includes("<")
    && !voiceProbe.blocks[0].content.includes(">")
    && !voiceProbe.blocks[0].content.includes("\n")
  );

  const parts = isSilentText
    ? []
    : (!literalWork && cfg.splitReplies !== false
      ? splitOutsideCode(rawText, "|||").map((p) => p.trim()).filter((p) => p && p !== "NO_REPLY")
      : [rawText]);

  if (!parts.length && !hasForcedSticker) return noDelivery();

  const stickerProb = Number.isFinite(Number(cfg.stickerSendProbability))
    ? Math.max(0, Math.min(100, Number(cfg.stickerSendProbability)))
    : 25;

  const actions = [];
  const usedReplyIds = new Set();
  let defaultReplyUsed = false;

  for (let i = 0; i < parts.length; i++) {
    let part = parts[i];
    if (literalWork) {
      // Send only text segments. Keep Markdown, separators and protocol
      // examples intact, splitting solely to stay within QQ's text limit.
      for (const chunk of splitForQQ(part, 3800)) {
        actions.push({ kind: "text", segments: buildMessageSegments({ text: chunk }) });
      }
      continue;
    }
    // Extract explicit <reply:messageId> if model specified which message this bubble answers
    let explicitReplyId;
    const replyScan = extractAngleTagsOutsideCode(part, ["reply"], { allowBare: false, strip: true });
    for (const tag of replyScan.tags) {
      if (isSignedInt(tag.payload)) explicitReplyId ??= tag.payload;
    }
    part = replyScan.strippedText.trim();

    const stickerTags = [];
    const stickerScan = extractAngleTagsOutsideCode(part, ["sticker"], { allowBare: false, strip: true });
    for (const tag of stickerScan.tags) {
      const cleanTag = String(tag.payload || "").trim();
      if (cleanTag) stickerTags.push(cleanTag);
    }
    part = stickerScan.strippedText.trim();

    part = mapOutsideCode(part, (seg) => stripStickerCodewords(seg, stickerTags)).trim();

    part = stripBareTagOutsideCode(part, "voice").trim();
    const literalAtTokens = [];
    if (part && cleanType === "group" && (part.includes("`") || part.includes("~"))) {
      // Protect `@QQ` / `[CQ:at,...]` inside code spans before mdToPlain strips backticks
      const spans = scanCodeSpans(part);
      if (spans.length > 0) {
        const pieces = [];
        let cursor = 0;
        for (const sp of spans) {
          if (sp.start > cursor) pieces.push(part.slice(cursor, sp.start));
          pieces.push(protectLiteralMentionsInSpan(part.slice(sp.start, sp.end), literalAtTokens));
          cursor = sp.end;
        }
        if (cursor < part.length) pieces.push(part.slice(cursor));
        part = pieces.join("");
      }
    }
    if (part) {
      part = mdToPlain(part);
    }

    if (part) {
      let bubbleReplyId = explicitReplyId || inferReplyTargetForBubble(part, batchItems, usedReplyIds);
      if (!bubbleReplyId && batchItems.length<=1 && !defaultReplyUsed && replyToMessageId && !usedReplyIds.has(String(replyToMessageId))) {
        // Only attach default replyToMessageId to the first bubble that doesn't address another speaker
        if (parts.length === 1 || i === 0) {
          bubbleReplyId = String(replyToMessageId);
          defaultReplyUsed = true;
        }
      }
      if (bubbleReplyId) usedReplyIds.add(String(bubbleReplyId));

      const chunks = splitForQQ(part, 3800);
      for (let c = 0; c < chunks.length; c++) {
        const useReply = c === 0 ? bubbleReplyId : undefined;
        const segments = buildMessageSegments({
          text: chunks[c],
          replyToMessageId: useReply,
          // When replyToMessageId is present, QQ already renders the quote + notifies sender;
          // avoid prepending a redundant/mismatched @user text prefix.
          atUserId: !useReply && i === 0 && c === 0 && cleanType === "group" ? atUserId : undefined,
          parseMentions: cleanType === "group",
        });
        if (literalAtTokens.length > 0) {
          for (const seg of segments) {
            if (seg.type === "text" && typeof seg.data?.text === "string" && seg.data.text.includes("\uE000HPAT")) {
              seg.data.text = restoreLiteralMentions(seg.data.text, literalAtTokens);
            }
          }
        }
        actions.push({
          kind: "text",
          segments,
        });
      }
    }
    const isStickerOnlyBubble = !part && stickerTags.length > 0;
    if (!hasForcedSticker) {
      for (const tag of stickerTags) {
        // Pure sticker reply or explicit user sticker request bypasses random drop probability
        if (!isStickerOnlyBubble && !preserveStickers && Math.random() * 100 >= stickerProb) continue;
        const picked = pickStickerByTag(tag);
        if (picked) actions.push({ kind: "sticker", url: picked.url, segments: buildImageSegment(picked.url) });
      }
    }
  }

  if (hasForcedSticker) {
    const forcedUrl = pathToFileURL(forcedStickerPath).href;
    actions.push({ kind: "sticker", url: forcedUrl, segments: buildImageSegment(forcedUrl) });
  }

  // Act on the actual QQ segments after Markdown/CQ parsing. Preserve
  // literal code, reply anchors and genuine targets. Do not guess a new @.
  let filtered = false;
  if (cleanType === "group" && avoidGroupAts?.size) {
    for (let i=actions.length-1; i>=0; i--) {
      const a = actions[i];
      if (a.kind !== "text") continue;
      const kept = a.segments.filter(s=>s.type!=="at" || !avoidGroupAts.has(String(s.data?.qq)));
      if (kept.length===a.segments.length) continue;
      filtered = true;
      if (kept.some(s=>s.type==="at" || (s.type==="text" && s.data?.text?.trim()))) a.segments = kept;
      else actions.splice(i,1);
    }
  }
  if (!actions.length) return noDelivery();

  if (cfg.dryRun) {
    return { ok: true, dryRun: true, savedInlineMemories, affinityChangesApplied: 0, messageIds: [], wouldSend: { targetType: cleanType, targetId: cleanId, actions } };
  }

  const results = [];
  let sendError = null;
  let stopped = "";
  for (let i = 0; i < actions.length; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 420));
    try {
      // The config may change while formatting or waiting between bubbles.
      const live = loadConfig();
      const access = checkTargetAllowed(live, cleanType, cleanId);
      stopped = live.paused ? "paused" : live.dryRun ? "dryRun"
        : live.botQQ !== cfg.botQQ ? "accountChanged"
        : !access.ok ? access.reason
        : literalWork && (isOwner ? String(live.ownerQQ || "").trim() !== cleanId : !allowedNonOwnerPrivateWork) ? "ownerChanged" : "";
      if (stopped) break;
      if (!literalWork && cleanType==="private" && cleanId===String(live.ownerQQ) &&
          actions.length===1 && isSingleVoiceOnly &&
          actions[i].segments.length===1 && actions[i].segments[0].type==="text") {
        const {phoneVoice}=await import("./phone-voice.mjs");
        const record=await phoneVoice(actions[i].segments[0].data.text).catch(()=>null);
        const fresh=loadConfig();
        if(fresh.paused || fresh.dryRun || fresh.botQQ!==cfg.botQQ || String(fresh.ownerQQ)!==cleanId){stopped="configChanged";break;}
        if(record){
          results.push(await sendSegmentsToTarget(resolveOneBotConnection(fresh),cleanType,cleanId,record));
          try { onSentSegments?.(actions[i].segments); } catch {}
          continue;
        }
      }
      results.push(await sendSegmentsToTarget(resolveOneBotConnection(live), cleanType, cleanId, actions[i].segments));
      // A failed bubble must never be used as evidence that the bot replied.
      try { onSentSegments?.(actions[i].segments); } catch {}
    } catch (err) {
      sendError = err;
      break;
    }
  }
  // A suppressed mention must not re-enter history as the bot's own words.
  const deliveredText = actions.slice(0,results.length).map(a=>a.segments
    .map(s=>s.type==="at" ? "@"+s.data.qq : s.type==="text" ? s.data.text : "").join("").trim())
    .filter(Boolean).join(" ");
  const filteredGroupText = filtered ? deliveredText : undefined;
  const messageIds = results
    .map((r) => String(r?.data?.message_id ?? r?.message_id ?? "").trim())
    .filter(Boolean);
  if (stopped && !results.length) {
    return { ok: false, blocked: true, reason: stopped, dryRun: stopped === "dryRun",
      sentCount: 0, messageIds, results, deliveredText, savedInlineMemories };
  }
  if (sendError || stopped) {
    if (results.length > 0) {
      return {
        ok: true,
        partial: true,
        deliveredText,
        ...(stopped && { reason: stopped }),
        ...(literalWork && { partialWorkText: actions.slice(0, results.length)
          .flatMap(a => a.segments).map(s => s.data.text).join("") }),
        filteredGroupText,
        dryRun: false,
        targetType: cleanType,
        targetId: cleanId,
        sentCount: results.length,
        savedInlineMemories,
        affinityChangesApplied,
        messageIds,
        results,
        error: stopped || sendError?.message || String(sendError),
      };
    }
    throw sendError;
  }
  return { ok: true, dryRun: false, targetType: cleanType, targetId: cleanId, sentCount: results.length, savedInlineMemories, ...(pendingInlineMemories > 0 ? { pendingInlineMemories } : {}), affinityChangesApplied, messageIds, results, filteredGroupText, deliveredText };
}

let pendingDrainInFlight = null;
let pendingDrainRequested = false;
let pendingDrainFollowUpOpts = null;
let pendingInlineAuditorFactory = null;

/**
 * Allows the gateway / task runner to supply a configured unified fact auditor factory
 * for automatic pending inline memory draining.
 */
export function registerPendingInlineAuditorFactory(factoryFn) {
  pendingInlineAuditorFactory = typeof factoryFn === "function" ? factoryFn : null;
}

function computeLiveIsOwner(row, liveOwnerQQ) {
  return Boolean(row?.is_owner) && Boolean(
    liveOwnerQQ && (
      String(row.speaker_qq || "") === liveOwnerQQ
      || String(row.about_qq || "") === liveOwnerQQ
      || row.scope === `private:${liveOwnerQQ}`
    )
  );
}

function normalizeInlineScore(raw, fallback) {
  if (raw === null || raw === undefined || raw === "" || typeof raw === "boolean") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Asynchronously verifies and commits queued personal inline memories grouped strictly by
 * identical (bot_id, scope, about_qq, evidence_text) — never mixing claims across different evidence pools.
 * Rechecks account, scope, opt-out, and forgetVersion immediately before commit.
 */
export async function drainPendingInlineMemories(opts = {}) {
  const { factAuditor = null, verifyFn = null, cfg = null, limit = 24, pendingTtlMs = 24 * 3600_000 } = opts;
  if (pendingDrainInFlight) {
    pendingDrainRequested = true;
    if (factAuditor || verifyFn || cfg) pendingDrainFollowUpOpts = opts;
    return pendingDrainInFlight;
  }
  const MAX_DRAIN_PASSES = 8;
  pendingDrainInFlight = (async () => {
    let totalProcessed = 0, totalSaved = 0, totalRejected = 0, totalStale = 0, totalDeferred = 0;
    let activeOpts = opts;
    for (let pass = 0; pass < MAX_DRAIN_PASSES; pass += 1) {
      pendingDrainRequested = false;
      const curFactAuditor = activeOpts.factAuditor ?? null;
      const curVerifyFn = activeOpts.verifyFn ?? null;
      const curCfg = activeOpts.cfg ?? null;
      const curLimit = activeOpts.limit ?? limit;
      const curTtlMs = activeOpts.pendingTtlMs ?? pendingTtlMs;

      const bot = getActiveBotId();
      if (!bot) break;
      const rows = listPendingInlineMemories({ limit: curLimit, botId: bot });
      if (!rows.length) break;

      const effectiveCfg = curCfg || loadConfig();
      const auditCfg = resolveAuditConfig(effectiveCfg);
      const mockAuditor = (!curFactAuditor && typeof curVerifyFn === "function" && process.env.HEPCAT_TEST_TEMP)
        ? createFactAuditor({ mode: "local", localWriteFn: curVerifyFn, useProvider: false })
        : null;
      const auditor = curFactAuditor || mockAuditor || pendingInlineAuditorFactory?.(effectiveCfg) || resolveFactAuditor(effectiveCfg);
      // Re-reads live row inside SQLite writer lock, verifies status === 'pending', checks TTL, live permissions,
      // unchanged fields, recomputes live evidenceDigest from liveRow, atomically claims status 'pending'->'done',
      // and commits saveMemory in the exact same savepoint.
      const commitVerifiedPendingRow = (origRow, { decisionObj = null, policyVersion = "" } = {}) => {
        const db = getDb();
        return inSavepoint(db, () => {
          const liveRow = getPendingInlineMemoryById(origRow.id, { botId: origRow.bot_id });
          if (!liveRow || liveRow.status !== "pending") return { outcome: "skipped_not_pending" };
          const nowCommit = Date.now();
          if (curTtlMs > 0 && nowCommit - (Number(liveRow.created_at) || 0) > curTtlMs) {
            completePendingInlineMemory(liveRow.id, "stale", { botId: origRow.bot_id, expectedStatus: "pending" });
            return { outcome: "stale" };
          }
          const liveOwnerQQ = String(loadConfig()?.ownerQQ || "").trim();
          const liveIsOwner = computeLiveIsOwner(liveRow, liveOwnerQQ);
          const sourceRefs = liveInlineRefs(db, liveRow);
          if (!sourceRefs || liveRow.source_refs_json !== origRow.source_refs_json || !decisionObj ||
            getActiveBotId() !== liveRow.bot_id
            || !memoryScopeAllowed(liveRow.scope)
            || (liveRow.about_qq && isNoMemoryUser(liveRow.about_qq))
            || (liveRow.speaker_qq && isNoMemoryUser(liveRow.speaker_qq))
            || (liveRow.forget_version && String(getForgetVersion()) !== String(liveRow.forget_version))
            || Boolean(liveRow.is_owner) !== liveIsOwner
            || liveRow.id !== origRow.id
            || liveRow.bot_id !== origRow.bot_id
            || liveRow.scope !== origRow.scope
            || String(liveRow.subject ?? "") !== String(origRow.subject ?? "")
            || liveRow.content !== origRow.content
            || Number(liveRow.importance) !== Number(origRow.importance)
            || Number(liveRow.tier) !== Number(origRow.tier)
            || String(liveRow.about_qq ?? "") !== String(origRow.about_qq ?? "")
            || String(liveRow.about_name ?? "") !== String(origRow.about_name ?? "")
            || String(liveRow.speaker_qq ?? "") !== String(origRow.speaker_qq ?? "")
            || String(liveRow.memory_scope ?? "") !== String(origRow.memory_scope ?? "")
            || Boolean(liveRow.is_owner) !== Boolean(origRow.is_owner)
            || String(liveRow.evidence_text ?? "") !== String(origRow.evidence_text ?? "")
            || String(liveRow.forget_version ?? "") !== String(origRow.forget_version ?? "")
            || Number(liveRow.created_at) !== Number(origRow.created_at)
          ) {
            completePendingInlineMemory(liveRow.id, "stale", { botId: origRow.bot_id, expectedStatus: "pending" });
            return { outcome: "stale" };
          }
          if (decisionObj) {
            const liveDigest = computeWriteEvidenceDigest({
              botId: liveRow.bot_id,
              scope: liveRow.scope,
              operation: "inline",
              speakerQQ: liveRow.speaker_qq,
              aboutQQ: liveRow.about_qq,
              utterance: liveRow.evidence_text,
              sourceLogIds: sourceRefs.map(ref => ref.logId),
              claim: liveRow.content,
              candidateId: `pending:${liveRow.id}`,
              forgetVersion: String(liveRow.forget_version ? getForgetVersion() : ""),
              subject: String(liveRow.subject || ""),
              importance: normalizeInlineScore(liveRow.importance, 3),
              tier: normalizeInlineScore(liveRow.tier, 2),
              aboutName: String(liveRow.about_name || ""),
              memoryScope: String(liveRow.memory_scope || ""),
              isOwner: liveIsOwner,
              policyVersion,
            });
            if (!verifyDecisionMatchesLiveEvidence(decisionObj, liveDigest)) {
              completePendingInlineMemory(liveRow.id, "stale", { botId: origRow.bot_id, expectedStatus: "pending" });
              return { outcome: "stale" };
            }
          }
          const claimed = completePendingInlineMemory(liveRow.id, "done", { botId: origRow.bot_id, expectedStatus: "pending" });
          if (!claimed) return { outcome: "skipped_not_pending" };
          const res = saveMemory({
            scope: liveRow.scope,
            subject: liveRow.subject || (liveRow.memory_scope === "group" ? "群公共" : ""),
            content: liveRow.content,
            importance: liveRow.importance,
            tier: liveRow.tier,
            aboutQQ: liveRow.about_qq,
            aboutName: liveRow.about_name,
            speakerQQ: liveRow.speaker_qq,
            memoryScope: liveRow.memory_scope,
            source: "inline",
            sourceRefs,
            saidAt: sourceRefs.at(-1).saidAt,
            quote: sourceRefs.at(-1).quote,
            isOwner: liveIsOwner,
            expectedForgetVersion: liveRow.forget_version || null,
            botId: liveRow.bot_id,
          });
          if (!res || res.blocked) {
            completePendingInlineMemory(liveRow.id, "rejected", { botId: origRow.bot_id, expectedStatus: "done" });
            return { outcome: "rejected" };
          }
          return { outcome: "saved" };
        });
      };

      // Group strictly by (bot_id, scope, speaker_qq, about_qq, about_name, memory_scope, evidence_text, forget_version)
      const groups = new Map();
      const preAuditNow = Date.now();
      const preAuditOwnerQQ = String(loadConfig()?.ownerQQ || "").trim();
      let saved = 0, rejected = 0, stale = 0, deferred = 0;
      for (const row of rows) {
        // Pre-audit TTL & liveIsOwner enforcement before sending to ANY model!
        const liveIsOwner = computeLiveIsOwner(row, preAuditOwnerQQ);
        if (
          !liveInlineRefs(getDb(), row)
          || (curTtlMs > 0 && preAuditNow - (Number(row.created_at) || 0) > curTtlMs)
          || Boolean(row.is_owner) !== liveIsOwner
        ) {
          if (completePendingInlineMemory(row.id, "stale", { botId: row.bot_id, expectedStatus: "pending" })) stale += 1;
          continue;
        }
        const gKey = [
          row.bot_id, row.scope, row.speaker_qq, row.about_qq, row.about_name,
          row.memory_scope, row.evidence_text, row.forget_version, row.source_refs_json,
        ].join("\x1f");
        if (!groups.has(gKey)) groups.set(gKey, []);
        groups.get(gKey).push(row);
      }

      for (const group of groups.values()) {
        const first = group[0];
        if (getActiveBotId() !== first.bot_id || !memoryScopeAllowed(first.scope)
            || (first.about_qq && isNoMemoryUser(first.about_qq))
            || (first.speaker_qq && isNoMemoryUser(first.speaker_qq))
            || (first.forget_version && String(getForgetVersion()) !== String(first.forget_version))) {
          for (const r of group) {
            if (completePendingInlineMemory(r.id, "stale", { botId: first.bot_id, expectedStatus: "pending" })) stale += 1;
          }
          continue;
        }

        if (auditor && typeof auditor.auditWriteFacts === "function") {
          const policyVersion = auditor.policyVersion || auditCfg.policyVersion;
          const groupOwnerQQ = String(loadConfig()?.ownerQQ || "").trim();
          const wRes = await auditor.auditWriteFacts({
            botId: first.bot_id,
            scope: first.scope,
            operation: "inline",
            speakerQQ: first.speaker_qq,
            aboutQQ: first.about_qq,
            speakerName: first.about_name || (first.memory_scope === "group" ? String(first.subject || "群成员") : ""),
            utterance: first.evidence_text,
            forgetVersion: String(first.forget_version || ""),
            isAborted: () => (
              getActiveBotId() !== first.bot_id || !memoryScopeAllowed(first.scope)
              || (first.about_qq && isNoMemoryUser(first.about_qq))
              || (first.speaker_qq && isNoMemoryUser(first.speaker_qq))
              || (first.forget_version && String(getForgetVersion()) !== String(first.forget_version))
            ),
            claims: group.map(r => ({
              candidateId: `pending:${r.id}`,
              claim: r.content,
              sourceLogIds: r.sourceRefs.map(ref => ref.logId),
              operation: "inline",
              subject: String(r.subject || ""),
              importance: normalizeInlineScore(r.importance, 3),
              tier: normalizeInlineScore(r.tier, 2),
              aboutName: String(r.about_name || ""),
              memoryScope: String(r.memory_scope || ""),
              isOwner: computeLiveIsOwner(r, groupOwnerQQ),
            })),
          });
          const rawDecs = Array.isArray(wRes?.decisions) ? wRes.decisions : [];
          const hasIds = rawDecs.some(d => typeof d?.candidateId === "string" && d.candidateId);
          const decById = new Map();
          if (hasIds) {
            const seen = new Set();
            for (const d of rawDecs) {
              const cid = typeof d?.candidateId === "string" ? d.candidateId : "";
              if (!cid) continue;
              decById.set(cid, seen.has(cid) ? { decision: "unknown" } : d);
              seen.add(cid);
            }
          }
          const nowMs = Date.now();
          for (let i = 0; i < group.length; i++) {
            const r = group[i];
            const dec = hasIds ? decById.get(`pending:${r.id}`) : rawDecs[i];
            if (dec?.decision === "reject") {
              if (completePendingInlineMemory(r.id, "rejected", { botId: first.bot_id, expectedStatus: "pending" })) rejected += 1;
              continue;
            }
            if (dec?.decision !== "approve") {
              const liveCheck = getPendingInlineMemoryById(r.id, { botId: first.bot_id });
              if (!liveCheck || liveCheck.status !== "pending") continue;
              if (curTtlMs > 0 && nowMs - (Number(liveCheck.created_at) || 0) > curTtlMs) {
                if (completePendingInlineMemory(r.id, "stale", { botId: first.bot_id, expectedStatus: "pending" })) stale += 1;
              } else {
                deferred += 1;
              }
              continue;
            }
            try {
              const tx = commitVerifiedPendingRow(r, { decisionObj: dec, policyVersion });
              if (tx.outcome === "saved") saved += 1;
              else if (tx.outcome === "stale") stale += 1;
              else if (tx.outcome === "rejected") rejected += 1;
            } catch {
              if (completePendingInlineMemory(r.id, "rejected", { botId: first.bot_id, expectedStatus: "pending" })) rejected += 1;
            }
          }
          continue;
        }

        deferred += group.length;
      }

      totalProcessed += rows.length;
      totalSaved += saved;
      totalRejected += rejected;
      totalStale += stale;
      totalDeferred += deferred;

      const madeProgress = (saved + rejected + stale) > 0;
      const hitLimit = rows.length >= curLimit;
      if (pendingDrainRequested || (hitLimit && madeProgress)) {
        if (pendingDrainFollowUpOpts) {
          activeOpts = pendingDrainFollowUpOpts;
          pendingDrainFollowUpOpts = null;
        }
        if (pass + 1 >= MAX_DRAIN_PASSES) {
          pendingDrainRequested = true;
          break;
        }
        continue;
      }
      break;
    }
    return { processed: totalProcessed, saved: totalSaved, rejected: totalRejected, stale: totalStale, deferred: totalDeferred };
  })();
  try {
    return await pendingDrainInFlight;
  } finally {
    const shouldFollowUp = pendingDrainRequested;
    const nextOpts = pendingDrainFollowUpOpts || opts;
    pendingDrainInFlight = null;
    pendingDrainRequested = false;
    pendingDrainFollowUpOpts = null;
    if (shouldFollowUp) {
      queueMicrotask(() => { drainPendingInlineMemories(nextOpts).catch(() => {}); });
    }
  }
}
