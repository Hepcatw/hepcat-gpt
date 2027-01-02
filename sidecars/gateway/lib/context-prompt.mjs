// Recent context dedup, quote/forward/media extraction, and V5 on-demand bridge prompt builder.
import { MAX_INLINE_AUDIO_BYTES, MAX_INLINE_VIDEO_BYTES, downloadInboundAudios, downloadInboundImages, downloadInboundVideos } from "../../../shared/media.mjs";
import { isOpenAiBackend, loadConfig, matchesBotWakeName, resolveOneBotConnection } from "../../../shared/config.mjs";
import { formatShanghaiNowLine, shanghaiParts } from "../../../shared/shanghai-time.mjs";
import { buildLayer2Revision, selectLayer2Cue } from "../../../shared/memory-layer2-cues.mjs";
import { groupOpeningInstructions } from "../../../shared/workspace.mjs";
import { truncateText as safeTruncate } from "../../../shared/md-to-plain.mjs";
import { readMimicStyleDelta } from "../../../shared/mimic.mjs";
import { pickStickerCandidatesForPrompt, preserveReplyStickers } from "../../../shared/stickers.mjs";
import { getConversationContext, recentReplayRows } from "../../../shared/conversation-context.mjs";
import { memoryScopeAllowed } from "../../../shared/memory-access.mjs";
import { quoteAuthorRows } from "./affinity-evidence.mjs";
import {
  getPromptImpression,
  getActiveBotId,
  getDb,
  getNoMemoryUserSet,
  getRecentChatLog,
} from "../../../shared/memory.mjs";
import {
  extractEventTextAndMentions,
  getForwardMsg,
  getMsg,
} from "../../../shared/onebot.mjs";
import { checkInboundSafety, getBlockedUserEntry, isBlockedUser } from "../../../shared/safety-guard.mjs";

function normalizePokeBaseText(raw) {
  const s = String(raw || "").trim();
  if (!s.startsWith("[") || !s.endsWith("]")) return s;
  const xPos = s.lastIndexOf(" x");
  if (xPos <= 0) return s;
  const numPart = s.slice(xPos + 2, -1);
  if (!numPart) return s;
  for (let i = 0; i < numPart.length; i += 1) {
    const ch = numPart[i];
    if (ch < "0" || ch > "9") return s;
  }
  return `${s.slice(0, xPos)}]`;
}

export function createContextPromptBuilder(ctx) {
  const {
    getSelfId,
    resolveContextBudgets,
    isValidNameMention = null,
    convSeenLogIds,
    convSeenMemIds,
    convSeenProfiles,
    convSeenExtras,
    restartNotifiedChats,
    GATEWAY_STARTED_TIME_STR,
    MAX_RECENT_CONTEXT_LINES,
    MAX_MSG_CHARS,
    OWNER_MSG_CHARS,
  } = ctx;

  function getSeenSet(convId) {
    if (!convId) return null;
    let set = convSeenLogIds.get(convId);
    if (!set) {
      set = new Set();
      convSeenLogIds.set(convId, set);
    }
    return set;
  }

  function getSeenMemSet(convId) {
    if (!convId) return null;
    let set = convSeenMemIds.get(convId);
    if (!set) {
      set = new Set();
      convSeenMemIds.set(convId, set);
    }
    return set;
  }

  function getSeenProfileMap(convId) {
    if (!convId) return null;
    let map = convSeenProfiles.get(convId);
    if (!map) {
      map = new Map();
      convSeenProfiles.set(convId, map);
    }
    return map;
  }

  function getSeenExtraMap(convId) {
    if (!convId || !convSeenExtras) return null;
    let map = convSeenExtras.get(convId);
    if (!map) {
      map = new Map();
      convSeenExtras.set(convId, map);
    }
    return map;
  }

  function formatRecentTimestamp(ts, nowMs = Date.now()) {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return "";
    const ms = n < 1e12 ? n * 1000 : n;
    const dParts = shanghaiParts(new Date(ms));
    const nowParts = shanghaiParts(new Date(nowMs));
    const hhmm = `${dParts.hour}:${dParts.minute}`;
    const sameDay = dParts.year === nowParts.year
      && dParts.month === nowParts.month
      && dParts.day === nowParts.day;
    if (sameDay) return `[${hhmm}] `;
    return `[${dParts.month}-${dParts.day} ${hhmm}] `;
  }

  function collectRecentContextLines(chatKey, items, convId, ownerQQ = "", maxHistory = MAX_RECENT_CONTEXT_LINES, { includeMsgIdsTail = 0 } = {}) {
    try {
      if (maxHistory <= 0) return { lines: [], logIds: [] };
      const recent = recentReplayRows(getDb(), {
        chatKey, cfg: loadConfig(), selfId: getSelfId(), count: Math.max(30, maxHistory + 12),
      });
      if (!recent || recent.length === 0) return { lines: [], logIds: [] };

      const batchMsgIds = new Set(items.map((it) => String(it.messageId || "")).filter(Boolean));
      const batchSigs = new Set();
      for (const it of items) {
        const rawT = String(it.text || "").trim();
        if (rawT) {
          batchSigs.add(`${it.senderId}::${rawT}`);
          const baseT = normalizePokeBaseText(rawT);
          if (baseT !== rawT) batchSigs.add(`${it.senderId}::${baseT}`);
        }
        const explicitBase = String(it.basePokeText || "").trim();
        if (explicitBase) batchSigs.add(`${it.senderId}::${explicitBase}`);
      }
      const seen = convId ? getSeenSet(convId) : null;

      // Exclude rows belonging to the current batch (walk backwards from tail)
      const preceding = [];
      const currentBatchLogIds = [];
      for (let i = recent.length - 1; i >= 0; i--) {
        const r = recent[i];
        const mid = String(r.message_id || "");
        const rowText = String(r.text || "").trim();
        const sig = `${r.sender_id}::${rowText}`;
        const baseSig = `${r.sender_id}::${normalizePokeBaseText(rowText)}`;
        const isCurrentBatch = (mid && batchMsgIds.has(mid))
          || (preceding.length === 0 && (batchSigs.has(sig) || batchSigs.has(baseSig)));
        if (isCurrentBatch) {
          currentBatchLogIds.push(r.id);
          continue;
        }
        preceding.unshift(r);
      }

      // Take up to previous maxHistory messages, skipping slash commands, blocked users, unsafe lines & image-only placeholders
      const lastTen = preceding
        .map((r) => ({
          ...r,
          _cleanText: String(r.text || "").replace(/\[图片(?::[^\]]*)?\]/g, "").replace(/\s+/g, " ").trim(),
        }))
        .filter((r) => {
          if (!r._cleanText || r._cleanText.startsWith("/")) return false;
          const isBossRow = ownerQQ && String(r.sender_id) === String(ownerQQ);
          if (!isBossRow && isBlockedUser(r.sender_id)) return false;
          if (checkInboundSafety(r._cleanText).blocked) return false;
          return true;
        })
        .slice(-maxHistory);

      const unseen = lastTen.filter((r) => !seen || !seen.has(r.id));
      const nowMs = Date.now();
      const tailStartIdx = includeMsgIdsTail > 0 ? Math.max(0, unseen.length - includeMsgIdsTail) : unseen.length;
      const evidenceLogIds = [];
      const lines = unseen.map((r, idx) => {
        const sid = String(r.sender_id || "");
        const isBot = Boolean(r.is_bot) || sid === "bot" || (getSelfId() && sid === String(getSelfId()));
        const isBoss = ownerQQ && sid === String(ownerQQ);
        const roleTag = isBot ? "[我] " : (isBoss ? "[老大] " : "");
        const timeTag = formatRecentTimestamp(r.created_at, nowMs);
        const mid = !isBot && idx >= tailStartIdx && r.message_id ? `[msg=${r.message_id}] ` : "";
        const preview = safeTruncate(r._cleanText, 120);
        if (!isBot && preview === r._cleanText) evidenceLogIds.push(r.id);
        return `  · ${timeTag}${mid}${roleTag}${r.sender_name || r.sender_id}: ${preview}`;
      });

      const allTrackedIds = [...unseen.map((r) => r.id), ...currentBatchLogIds];
      return { lines, logIds: allTrackedIds, evidenceLogIds };
    } catch {
      return { lines: [], logIds: [] };
    }
  }

  async function extractForwardLines(conn, forwardId, maxNodes = 12, maxChars = 800, maxImages = 3, maxVideos = 1, maxAudios = 2) {
    try {
      const res = await getForwardMsg(conn, forwardId);
      const rawNodes = Array.isArray(res?.messages)
        ? res.messages
        : (Array.isArray(res?.message) ? res.message : (Array.isArray(res) ? res : []));
      if (rawNodes.length === 0) return { lines: [], images: [], videos: [], audios: [] };
      const lines = [];
      const images = [];
      const videos = [];
      const audios = [];
      let totalChars = 0;
      const excluded = getNoMemoryUserSet();
      for (let i = 0; i < rawNodes.length && lines.length < maxNodes; i++) {
        const node = rawNodes[i];
        const nd = node?.data && typeof node.data === "object" ? node.data : node;
        const senderIds = [nd?.sender?.user_id, nd?.sender?.uin, nd?.user_id, nd?.uin,
          node?.sender?.user_id, node?.user_id, node?.uin].filter(Boolean).map(id => String(id).trim());
        if (senderIds.some(id => isBlockedUser(id) || excluded.has(id))) continue;
        const senderName = String(nd?.sender?.nickname || nd?.nickname || nd?.name || senderIds[0] || "群友")
          .replace(/\s+/g, " ").trim();
        if (checkInboundSafety(senderName).blocked) continue;
        const fakeEvt = Array.isArray(nd?.content)
          ? { message: nd.content }
          : (Array.isArray(nd?.message) ? { message: nd.message } : { raw_message: String(nd?.content || nd?.raw_message || nd?.message || "") });
        const parsed = extractEventTextAndMentions(fakeEvt, getSelfId());
        const lineText = String(parsed.text || "").replace(/\s+/g, " ").trim();
        if (checkInboundSafety(lineText).blocked) continue;
        if (i === 0 && /^⚠️\s*DeepSeek\s*外审拦截/.test(lineText)) return { lines: [], images: [], videos: [], audios: [] };
        if (images.length < maxImages && Array.isArray(parsed.images)) {
          for (const img of parsed.images) {
            if (images.length >= maxImages) break;
            images.push({ ...img, _nodeAuthorUids: senderIds });
          }
        }
        if (videos.length < maxVideos && Array.isArray(parsed.videos)) {
          for (const vid of parsed.videos) {
            if (videos.length >= maxVideos) break;
            videos.push(vid);
          }
        }
        if (audios.length < maxAudios && Array.isArray(parsed.audios)) {
          for (const aud of parsed.audios) {
            if (audios.length >= maxAudios) break;
            audios.push(aud);
          }
        }
        if (!lineText) continue;
        const row = `  · ${senderName}: ${safeTruncate(lineText, 140)}`;
        if (totalChars + row.length > maxChars) break;
        lines.push(row);
        totalChars += row.length;
      }
      return { lines, images, videos, audios };
    } catch {
      return { lines: [], images: [], videos: [], audios: [] };
    }
  }

  function verifiedQuoteSender(quoted, requested, chatKey, cfg, isGroup) {
    const live = String(getSelfId() || "");
    const bot = String(cfg.botQQ || live);
    const key = (isGroup ? /^group:(\d+)$/ : /^private:(\d+)(?::work)?$/).exec(chatKey);
    if (!key || !bot || (live && live !== bot)) return "";
    const id = String(requested);
    const optional = value => value == null || String(value) === "0" ? "" : String(value);
    const account = optional(quoted.self_id);
    const type = String(quoted.message_type || "");
    const room = optional(quoted.group_id);
    const target = optional(quoted.target_id);
    const peer = key[1];
    if ((account && account !== bot) || (quoted.message_id != null && String(quoted.message_id) !== id)
        || (type && type !== (isGroup ? "group" : "private"))
        || (room && (!isGroup || room !== peer))) return "";
    let uid = optional(quoted.sender?.user_id);
    const author = optional(quoted.user_id);
    if (uid && author && uid !== author) return "";
    uid ||= author;
    const db = getDb();
    if (!memoryScopeAllowed(chatKey)) return "";
    const rows = chatKey.endsWith(":work") ? [] : quoteAuthorRows(db, chatKey, bot, id);
    if (rows.length > 1 || (rows.length && !rows[0].memory_visible)) return "";
    const recorded = rows[0]?.is_bot ? bot : String(rows[0]?.sender_id || "");
    if (recorded && uid && recorded !== uid) return "";
    uid ||= recorded;
    if (!/^[1-9]\d*$/.test(uid)) return "";
    if (isGroup) return room || recorded ? uid : "";
    if (uid !== peer && uid !== bot) return "";
    if (target && target !== (uid === bot ? peer : bot)) return "";
    return recorded || (type && (uid === peer || target === peer)) ? uid : "";
  }

  async function resolveExtraContext(items, cfg, { isGroup = false, isOwnerPrivate = false, chatKey = "", isCurrent = () => true, recallRequest = null } = {}) {
    const empty = () => ({ extraContext: "", recallExtraContext: "", rawRecallExtraContext: "", quotedText: "", imagePaths: [], imageMeta: [], hasInboundImages: false, videoPaths: [], audioPaths: [] });
    const blocks = [];
    const recallBlocks = [];
    const rawRecallParts = [];
    const conn = resolveOneBotConnection(cfg);
    const allImages = [];
    const allVideos = [];
    const allAudios = [];
    const quotedLines = [];
    const forwardLines = [];
    const recallQuotedLines = [];
    const recallForwardLines = [];
    const fetchedReplies = new Map();
    const quotedTextSeen = new Set();
    const quotedRecallSeen = new Set();
    const quotedMediaSeen = new Set();
    const seenForwardIds = new Set();
    const seenRecallForwardIds = new Set();
    const botIds = new Set([getSelfId(), cfg?.botQQ].map((v) => String(v || "").trim()).filter(Boolean));
    const isolatedRequestSet = isGroup && recallRequest?.mode === "isolated"
      && Array.isArray(recallRequest.requestItems) && recallRequest.requestItems.length
      ? new Set(recallRequest.requestItems)
      : null;

    for (const it of items) {
      const isRecallSource = !isolatedRequestSet || isolatedRequestSet.has(it);
      const isNamedSelf = isGroup
        ? (typeof isValidNameMention === "function"
          ? isValidNameMention(chatKey.startsWith("group:") ? chatKey.slice(6) : "", [it], cfg)
          : matchesBotWakeName(it.text, cfg))
        : matchesBotWakeName(it.text, cfg);
      const explicitlySummoned = !isGroup || Boolean(it.mentionedSelf) || Boolean(it.repliedToBot) || isNamedSelf;
      const allowRichForItem = explicitlySummoned
        || (cfg.requireMentionInGroup === false && it.directGroupReply === true);
      if (allowRichForItem) {
        for (const img of it.images || []) {
          allImages.push({
            ...img,
            _sourceMeta: {
              msgIds: [it.messageId].filter(Boolean).map(String),
              authorUids: [it.senderId].filter(Boolean).map(String),
              quoterUid: String(it.senderId || "").trim(),
              manualBlockedAllowed: false,
            },
          });
        }
        for (const vid of it.videos || []) {
          allVideos.push(vid);
        }
        for (const aud of it.audios || []) {
          allAudios.push(aud);
        }
        const isFromBot = botIds.has(String(it.senderId || "").trim());
        if (!isFromBot) {
          for (const fid of (it.forwardIds || []).slice(0, 1)) {
            if (!fid || seenForwardIds.has(fid)) continue;
            seenForwardIds.add(fid);
            if (!isCurrent()) return empty();
            const fw = await extractForwardLines(conn, fid);
            if (fw.lines.length > 0) {
              forwardLines.push(...fw.lines);
              if (isRecallSource && !seenRecallForwardIds.has(fid)) {
                seenRecallForwardIds.add(fid);
                recallForwardLines.push(...fw.lines);
                rawRecallParts.push(...fw.lines);
              }
            }
            if (fw.images.length > 0) {
              for (const fImg of fw.images) {
                allImages.push({
                  ...fImg,
                  _sourceMeta: {
                    msgIds: [it.messageId].filter(Boolean).map(String),
                    authorUids: [...new Set([it.senderId, ...(fImg._nodeAuthorUids || [])].filter(Boolean).map(String))],
                    quoterUid: String(it.senderId || "").trim(),
                    manualBlockedAllowed: false,
                  },
                });
              }
            }
            if (fw.videos.length > 0) allVideos.push(...fw.videos);
            if (fw.audios.length > 0) allAudios.push(...fw.audios);
          }
        }
      }
      const needQuoteText = Boolean(it.replyToId) && !quotedTextSeen.has(it.replyToId);
      const needQuoteRecall = Boolean(it.replyToId) && isRecallSource && !quotedRecallSeen.has(it.replyToId);
      const needQuoteMedia = Boolean(it.replyToId) && !quotedMediaSeen.has(it.replyToId);
      if (needQuoteText || needQuoteRecall || needQuoteMedia) {
        try {
          let quoted;
          if (fetchedReplies.has(it.replyToId)) {
            quoted = fetchedReplies.get(it.replyToId);
          } else {
            if (!isCurrent()) return empty();
            quoted = await getMsg(conn, it.replyToId);
            if (!isCurrent()) return empty();
            fetchedReplies.set(it.replyToId, quoted || null);
          }
          if (quoted) {
            const qUid = verifiedQuoteSender(quoted, it.replyToId, chatKey, cfg, isGroup);
            if (!qUid) continue;
            const parsedQuoted = extractEventTextAndMentions(quoted, getSelfId());
            const rawQText = String(parsedQuoted.text || "").trim();
            const qText = allowRichForItem
              ? rawQText
              : rawQText.replace(/\[(?:图片|视频|语音)(?::[^\]]*)?\]/g, "").replace(/\s+/g, " ").trim();
            const isAuditAlertQuoted = /^⚠️\s*DeepSeek\s*外审拦截/.test(qText);
            const textUnsafe = isAuditAlertQuoted
              || Boolean(rawQText && checkInboundSafety(rawQText).blocked);
            const senderBlocked = isBlockedUser(qUid, { fresh: true });
            const senderNoMem = getNoMemoryUserSet().has(qUid);
            const unsafeQuoted = textUnsafe || senderBlocked || senderNoMem;
            const isBotQuoted = botIds.has(String(qUid || "").trim());
            if (!unsafeQuoted) {
              if (qText && !quotedTextSeen.has(it.replyToId)) {
                quotedTextSeen.add(it.replyToId);
                const qName = String(quoted.sender?.card || quoted.sender?.nickname || qUid || "未知");
                const qWho = qUid ? `${qName}(${qUid})` : qName;
                quotedLines.push(`- [msg=${it.replyToId}] ${qWho}: ${safeTruncate(qText, 300)}`);
              }
              if (qText && isRecallSource && !isBotQuoted && !quotedRecallSeen.has(it.replyToId)) {
                quotedRecallSeen.add(it.replyToId);
                const qName = String(quoted.sender?.card || quoted.sender?.nickname || qUid || "未知");
                const qWho = qUid ? `${qName}(${qUid})` : qName;
                recallQuotedLines.push(`- [msg=${it.replyToId}] ${qWho}: ${safeTruncate(qText, 300)}`);
                rawRecallParts.push(rawQText);
              }
              if (allowRichForItem && !quotedMediaSeen.has(it.replyToId)) {
                quotedMediaSeen.add(it.replyToId);
                for (const qImg of parsedQuoted.images || []) {
                  allImages.push({
                    ...qImg,
                    _sourceMeta: {
                      msgIds: [it.replyToId, it.messageId].filter(Boolean).map(String),
                      authorUids: [qUid].filter(Boolean).map(String),
                      quoterUid: String(it.senderId || "").trim(),
                      manualBlockedAllowed: false,
                    },
                  });
                }
                for (const qVid of parsedQuoted.videos || []) {
                  allVideos.push(qVid);
                }
                for (const qAud of parsedQuoted.audios || []) {
                  allAudios.push(qAud);
                }
                if (!isBotQuoted) {
                  for (const fid of (parsedQuoted.forwardIds || []).slice(0, 1)) {
                    if (!fid || seenForwardIds.has(fid)) continue;
                    seenForwardIds.add(fid);
                    if (!isCurrent()) return empty();
                    const fw = await extractForwardLines(conn, fid);
                    if (fw.lines.length > 0) {
                      forwardLines.push(...fw.lines);
                      if (isRecallSource && !seenRecallForwardIds.has(fid)) {
                        seenRecallForwardIds.add(fid);
                        recallForwardLines.push(...fw.lines);
                        rawRecallParts.push(...fw.lines);
                      }
                    }
                    for (const fImg of fw.images) {
                      if (allImages.length >= 3) break;
                      allImages.push({
                        ...fImg,
                        _sourceMeta: {
                          msgIds: [it.replyToId, it.messageId].filter(Boolean).map(String),
                          authorUids: [...new Set([qUid, ...(fImg._nodeAuthorUids || [])].filter(Boolean).map(String))],
                          quoterUid: String(it.senderId || "").trim(),
                          manualBlockedAllowed: false,
                        },
                      });
                    }
                    for (const fVid of fw.videos) {
                      if (allVideos.length >= 1) break;
                      allVideos.push(fVid);
                    }
                    for (const fAud of fw.audios) {
                      if (allAudios.length >= 2) break;
                      allAudios.push(fAud);
                    }
                  }
                }
              }
            } else if (!textUnsafe && explicitlySummoned && senderBlocked && !quotedMediaSeen.has(it.replyToId)) {
              const ownerStr = String(cfg.ownerQQ || "").trim();
              const quoterId = String(it.senderId || "").trim();
              const quoterAllowed = Boolean(quoterId) && (
                (ownerStr && quoterId === ownerStr)
                || !isBlockedUser(quoterId, { fresh: true })
              );
              if (quoterAllowed) {
                let manualOnly = false;
                let explicitOptOut = true;
                try {
                  const entry = getBlockedUserEntry(qUid, { fresh: true });
                  manualOnly = Boolean(entry && entry.category === "manual");
                  explicitOptOut = Boolean(
                    getDb().prepare("SELECT 1 FROM no_memory_users WHERE user_id = ? LIMIT 1").get(String(qUid)),
                  );
                } catch {
                  manualOnly = false;
                  explicitOptOut = true;
                }
                if (manualOnly && !explicitOptOut) {
                  quotedMediaSeen.add(it.replyToId);
                  for (const qImg of parsedQuoted.images || []) {
                    allImages.push({
                      ...qImg,
                      _sourceMeta: {
                        msgIds: [it.replyToId, it.messageId].filter(Boolean).map(String),
                        authorUids: [qUid].filter(Boolean).map(String),
                        quoterUid: String(it.senderId || "").trim(),
                        manualBlockedAllowed: true,
                      },
                    });
                  }
                  for (const qVid of parsedQuoted.videos || []) {
                    allVideos.push(qVid);
                  }
                }
              }
            }
          }
        } catch {}
      }
    }
    if (quotedLines.length > 0) {
      blocks.push(`[QUOTED 被引用的原消息]\n${quotedLines.join("\n")}`);
    }
    if (forwardLines.length > 0) {
      blocks.push(`[FORWARD_MSG 合并转发内容]\n${forwardLines.join("\n")}`);
    }
    if (recallQuotedLines.length > 0) {
      recallBlocks.push(`[QUOTED 被引用的原消息]\n${recallQuotedLines.join("\n")}`);
    }
    if (recallForwardLines.length > 0) {
      recallBlocks.push(`[FORWARD_MSG 合并转发内容]\n${recallForwardLines.join("\n")}`);
    }
    let imagePaths = [];
    let imageMeta = [];
    if (allImages.length > 0) {
      if (!isCurrent()) return empty();
      try {
        const downloaded = await downloadInboundImages(allImages, conn, 6);
        if (downloaded.length > 0) {
          imagePaths = downloaded.map((d) => d.path).filter(Boolean);
          imageMeta = downloaded
            .filter((d) => d?.path)
            .map((d) => ({ path: d.path, ...(d.sourceMeta || {}) }));
        }
      } catch {}
    }
    let videoPaths = [];
    if (allVideos.length > 0) {
      if (!isCurrent()) return empty();
      const maxDownloadBytes = isOwnerPrivate ? 30 * 1024 * 1024 : MAX_INLINE_VIDEO_BYTES;
      const maxInlineBytes = MAX_INLINE_VIDEO_BYTES;
      const maxGroupDurationSec = 60;
      try {
        const downloadedVideos = await downloadInboundVideos(allVideos, conn, { maxCount: 1, maxBytes: maxDownloadBytes });
        if (downloadedVideos.length > 0) {
          const inlineMeta = [];
          const fallbackLines = [];
          let skippedTooLong = false;
          for (const v of downloadedVideos) {
            const sizeLabel = v.sizeBytes >= 1024 * 1024
              ? `${(v.sizeBytes / (1024 * 1024)).toFixed(1)}MB`
              : `${Math.max(1, Math.round(v.sizeBytes / 1024))}KB`;
            const meta = [v.fileName, sizeLabel, v.durationSec ? `${v.durationSec}s` : ""].filter(Boolean).join(", ");
            if (!isOwnerPrivate && v.durationSec && v.durationSec > maxGroupDurationSec) {
              skippedTooLong = true;
              continue;
            }
            if (v.path && v.sizeBytes > 0 && v.sizeBytes <= maxInlineBytes) {
              videoPaths.push(v.path);
              inlineMeta.push(meta || v.fileName || "video");
            } else if (isOwnerPrivate && v.path) {
              fallbackLines.push(`- ${v.path}${meta ? ` (${meta})` : ""}`);
            }
          }
          if (fallbackLines.length > 0) {
            blocks.push(`[VIDEOS 请 read_file 查看]\n${fallbackLines.join("\n")}`);
          }
          if (!isOwnerPrivate && inlineMeta.length === 0 && skippedTooLong) {
            blocks.push(`[VIDEOS 对方发送了视频，但时长超过群聊 ${maxGroupDurationSec} 秒上限，未读取]`);
          }
        } else if (isOwnerPrivate) {
          blocks.push("[VIDEOS 对方发送了视频，但下载失败或超过 30MB 上限，未能保存到本地]");
        } else {
          blocks.push("[VIDEOS 对方发送了视频，但下载失败或超过群聊 12MB 上限，未读取]");
        }
      } catch {}
    }
    let audioPaths = [];
    if (allAudios.length > 0) {
      if (!isCurrent()) return empty();
      const maxDownloadBytes = isOwnerPrivate ? 10 * 1024 * 1024 : MAX_INLINE_AUDIO_BYTES;
      const maxInlineBytes = MAX_INLINE_AUDIO_BYTES;
      const maxGroupDurationSec = 60;
      try {
        const downloadedAudios = await downloadInboundAudios(allAudios, conn, { maxCount: 2, maxBytes: maxDownloadBytes });
        if (downloadedAudios.length > 0) {
          const inlineMeta = [];
          const fallbackLines = [];
          let skippedTooLong = false;
          for (const a of downloadedAudios) {
            const sizeLabel = a.sizeBytes >= 1024 * 1024
              ? `${(a.sizeBytes / (1024 * 1024)).toFixed(1)}MB`
              : `${Math.max(1, Math.round(a.sizeBytes / 1024))}KB`;
            const meta = [sizeLabel, a.durationSec ? `${a.durationSec}s` : ""].filter(Boolean).join(", ");
            if (!isOwnerPrivate && a.durationSec && a.durationSec > maxGroupDurationSec) {
              skippedTooLong = true;
              continue;
            }
            if (a.path && a.sizeBytes > 0 && a.sizeBytes <= maxInlineBytes) {
              audioPaths.push(a.path);
              inlineMeta.push(meta || "voice");
            } else if (isOwnerPrivate && a.path) {
              fallbackLines.push(`- ${a.path}${meta ? ` (${meta})` : ""}`);
            }
          }
          if (fallbackLines.length > 0) {
            blocks.push(`[AUDIOS 请 read_file 收听]\n${fallbackLines.join("\n")}`);
          }
          if (!isOwnerPrivate && inlineMeta.length === 0 && skippedTooLong) {
            blocks.push(`[AUDIOS 对方发送了语音，但时长超过群聊 ${maxGroupDurationSec} 秒上限，未读取]`);
          }
        } else {
          blocks.push("[AUDIOS 对方发送了语音，但拉取或转码失败，未能听清]");
        }
      } catch {}
    }
    return {
      extraContext: blocks.join("\n"),
      recallExtraContext: recallBlocks.join("\n"),
      rawRecallExtraContext: rawRecallParts.join("\n"),
      quotedText: [...quotedLines, ...forwardLines].join("\n"),
      imagePaths,
      imageMeta,
      hasInboundImages: allImages.length > 0,
      videoPaths,
      audioPaths,
    };
  }

  function truncateText(text, maxLen = MAX_MSG_CHARS) {
    const clean = String(text || "").trim();
    if (clean.length <= maxLen) return clean;
    return `${clean.slice(0, maxLen)}…`;
  }

  function isNoiseOnlyMessage(text) {
    const t = String(text || "").trim();
    if (!t) return true;
    const stripped = t.replace(/\[(?:表情|商城表情)\]/g, "").trim();
    if (!stripped) return true;
    return /^[\s\p{P}\p{S}]+$/u.test(stripped);
  }

  function conversation(chatKey, items, cfg, blockedMemory, ownerQQ, mode) {
    const senders = new Map();
    const allowed = row => {
      const id = String(row.sender_id);
      if (!senders.has(id)) {
        senders.set(id, !blockedMemory.has(id) && (id === String(ownerQQ) || !isBlockedUser(id)));
      }
      return senders.get(id) && !checkInboundSafety(row.text).blocked;
    };
    return getConversationContext(getDb(), { chatKey, items, cfg, selfId: getSelfId(), allowed, mode });
  }

  function validImpression(chatKey) {
    const imp = getPromptImpression(chatKey);
    if (!imp) return null;
    const filtered = { ...imp };
    for (const field of ["vibe", "topics", "impression", "short_term"]) {
      filtered[field] = String(imp[field] || "").trim();
    }
    return filtered;
  }

  function shortTermLine(imp, cfg, now) {
    if (!cfg.memoryShortTermEnabled || !imp?.short_term) return "";
    const hours = Math.max(0.5, Math.min(24, Number(cfg.memoryShortTermHours) || 2));
    if (imp.short_term_through && now - Number(imp.short_term_through) > hours * 3600_000 * 3) return "";
    return `[SHORT_TERM] ${imp.short_term}`;
  }

  function buildProactiveContext(chatKey, convId, now = Date.now()) {
    const cfg = loadConfig();
    const owner = String(cfg.ownerQQ || "");
    const blocked = getNoMemoryUserSet();
    if (!owner || chatKey !== "private:" + owner || blocked.has(owner)) {
      return { lines: [], seenLogIds: [] };
    }
    conversation(chatKey, [{ senderId: owner, text: "" }], cfg, blocked, owner, "ambient");
    const recent = collectRecentContextLines(chatKey, [], convId, owner, resolveContextBudgets(cfg).maxRecentContextLines);
    const lines = [];
    if (recent.lines.length) lines.push("[RECENT]", ...recent.lines);
    const shortTerm = shortTermLine(validImpression(chatKey), cfg, now);
    if (shortTerm) lines.push(shortTerm);
    return { lines, seenLogIds: recent.logIds };
  }

  function appendStickerCandidates(targetLines, qText, personaObj, batchList, isResponses) {
    try {
      const candidates = pickStickerCandidatesForPrompt({
        queryText: qText,
        personaName: personaObj?.name || "",
        limit: 8,
      });
      if (candidates.length > 0) {
        // Retain every selectable ID and description. Rich search metadata
        // is useful for explicit requests but expensive in the uncached tail.
        const detailed = !isResponses || preserveReplyStickers(batchList);
        const compact = candidates
          .map((c) => {
            const fields = [c.category, c.subject, ...(c.tags || [])].filter(Boolean);
            const meta = detailed ? fields.slice(0, 3).join("/")
              : fields.find((s) => qText.includes(s) && !c.desc.includes(s))
                || (c.category && !c.desc.includes(c.category) ? c.category : "");
            return `${c.id}:${c.desc}${meta ? `(${meta})` : ""}`;
          })
          .join(" | ");
        targetLines.push(`[STICKERS 候选] ${compact}`);
      }
    } catch {}
  }

  async function buildBridgePrompt({
    chatKey,
    targetType,
    targetId,
    isOwner,
    ownerQQ = "",
    botName = "",
    items,
    includePersona = true,
    persona = null,
    personaUpdated = false,
    extraContext = "",
    recallRequest = null,
    convId = null,
    turnMode = "chat",
    memoryToolsAttached = false,
    layer2TurnId = "",
  }) {
    const privateChat = targetType === "private";
    const isWorkMode = privateChat && String(chatKey || "").endsWith(":work");
    const blockedMemory = isWorkMode ? new Set() : getNoMemoryUserSet();
    const optedOut = !memoryScopeAllowed(chatKey) || (privateChat && blockedMemory.has(String(targetId)));

    const personaBlock = personaUpdated && persona
      ? [`[PERSONA_UPDATED: 已更新人设为「${persona.name}」，请按系统提示词中的最新人设回复]`]
      : [];

    const currentCfg = loadConfig();
    const budgets = resolveContextBudgets(currentCfg);
    const responses = isOpenAiBackend(currentCfg);

    const onDemandMemory = Boolean(
      memoryToolsAttached && !isWorkMode && !optedOut && currentCfg.memoryOnDemandTools !== false,
    );
    // Keep dynamic [NOW] out of the static OpenAI prefix (injected at turn tail instead)
    // and rely on static [MEMORY_TOOLS] inside OpenAI cached developer instructions.
    const lines = [
      `[QQ_BRIDGE] ${chatKey} isOwner=${isOwner}`,
      ...(!isWorkMode && !optedOut && !responses ? [`[NOW] ${formatShanghaiNowLine()}`] : []),
      ...personaBlock,
    ];
    if (!isWorkMode && isOwner && privateChat && !restartNotifiedChats.has(chatKey)) {
      lines.push(`[GATEWAY_RESTARTED at ${GATEWAY_STARTED_TIME_STR}]`);
    }

    const isFirstTurn = !convId || Boolean(includePersona);
    if (!responses && targetType === "group" && isFirstTurn) lines.push(groupOpeningInstructions(persona));
    if (onDemandMemory && isFirstTurn && !responses) {
      lines.push(
        '[MEMORY_TOOLS] 按需只读记忆工具契约（日常闲聊无需调用）：' +
        '1) memory_query_person({personRef:"QQ号或群内昵称",purpose?:"intro"|"topic"|"identity",facets?:string[],maxRecent?:number})：检索指定成员档案（群聊限本群、非主人私聊限本人、主人私聊跨授权范围并保留各房间当前有效昵称）；已知QQ号优先传QQ号；默认 purpose="intro" 返回作用域内 Wiki 卡、长期记忆、人物关系与近期发言；purpose="topic" 按 facets 对成员记忆排序；purpose="identity" 仅返回 QQ 与名称映射（不含任何记忆、Wiki 与关系）。' +
        '2) memory_query_by_date({timeSpec,purpose?:"auto"|"recap"|"schedule",personRef?,budget?:number})：检索上海时间（UTC+8，左闭右开）窗口内当前会话房间的时间线抽样与授权范围记忆；timeSpec 必须传单一结构化选择器（{date:"YYYY-MM-DD",dayPart?}、{year?,month,day,dayPart?}、{unit:"day"|"week"|"month",offset?:integer,weekday?,dayOfMonth?,dayPart?} 或跨零点区间 {startMs,endMs}，勿传空对象或自然语言）；offset=0 为当前单位周期，offset=-1 为上一单位周期；dayPart（early_morning=00:00-06:00, morning=05:00-12:00, noon=11:00-14:00, afternoon=12:00-18:00, evening=18:00-24:00, night=20:00-24:00）仅用于单日选择器（date、year/month/day、unit="day"、带 weekday 的 unit="week" 或带 dayOfMonth 的 unit="month"，整周/整月勿传 dayPart）；purpose="recap" 侧重聊天时间线，purpose="schedule" 侧重时效/日程记忆。' +
        '3) memory_query_event({topicTerms?:string[],personRef?,timeSpec?,includeHistory?:boolean,limit?:number})：按检索词数组、相关成员与可选时间窗口跨授权范围（主人私聊含各授权群）的长期记忆与聊天记录检索（至少提供一项过滤条件）。' +
        '4) memory_query_evidence({memoryIds?:number[],logIds?:number[]})：按前序结果返回的记录 ID 读取授权范围内的原始记忆或发言。',
      );
    }
    if (!responses && isFirstTurn && !isWorkMode && currentCfg.mimicStyleEnabled !== false && currentCfg.mimicUserQQ) {
      const style = readMimicStyleDelta(currentCfg);
      if (style) lines.push("[风格补充]", style);
    }
    const chime = turnMode === "chime_in";
    const requestItems = targetType === "group" && Array.isArray(recallRequest?.requestItems) && recallRequest.requestItems.length
      ? recallRequest.requestItems
      : items;
    const context = responses && !optedOut
      ? conversation(chatKey, items, isWorkMode ? { ...currentCfg, episodicMemoryEnabled: false } : currentCfg,
          blockedMemory, ownerQQ, chime ? "ambient" : "full")
      : (!isWorkMode && !optedOut
        ? conversation(chatKey, items, currentCfg, blockedMemory, ownerQQ,
            chime ? "ambient" : isFirstTurn ? "full" : "summary")
        : null);
    const effectiveConvId = responses ? null : convId;
    const baseRecentLimit = isFirstTurn ? budgets.firstTurnRecentContextLines : budgets.maxRecentContextLines;
    const recentLimit = turnMode === "chime_in" && baseRecentLimit > 0 ? Math.max(baseRecentLimit, 16) : baseRecentLimit;
    let seenLogIds = [];
    const evidenceLogIds = [];
    if (!responses && context && isFirstTurn && !chime) {
      seenLogIds = getRecentChatLog(chatKey, Math.max(30, budgets.maxRecentContextLines + 12)).map(r => r.id);
      const restored = [];
      const count = Math.max(0, Math.min(40, Math.floor(Number(recentLimit) || 0)));
      const width = Math.max(40, Math.min(1000, Number(budgets.maxMsgChars) || 120));
      let left = 4096;
      for (let i = context.history.length - 1; i >= 0 && restored.length < count; i--) {
        const { role, content } = context.history[i];
        const tag = role === "assistant" ? "我: " : privateChat ? "对方: " : "";
        const text = safeTruncate(content, width);
        const line = tag + text + (text.length < content.length ? "…" : "");
        if (line.length + 1 > left) break;
        restored.unshift({ role, content: line.slice(tag.length), line });
        left -= line.length + 1;
      }
      if (restored.length) lines.push("[RECENT]", ...restored.map(r => r.line));
      context.history = restored.map(({ role, content }) => ({ role, content }));
    } else if ((!responses || chime) && !isWorkMode && !optedOut && recentLimit > 0) {
      const recentRes = collectRecentContextLines(
        chatKey,
        items,
        effectiveConvId,
        ownerQQ,
        recentLimit,
        { includeMsgIdsTail: turnMode === "chime_in" ? 8 : 0 },
      );
      seenLogIds = recentRes.logIds;
      evidenceLogIds.push(...(recentRes.evidenceLogIds || []));
      if (recentRes.lines.length > 0) {
        lines.push("[RECENT]", ...recentRes.lines);
      }
    }

    const turnStart = lines.length;
    if (targetType === "group") {
      if (turnMode === "chime_in") {
        lines.push("[SCENE: 潜水插话]");
      } else if (turnMode === "follow_up") {
        lines.push("[SCENE: 余温接话]");
      } else if (turnMode === "name_mention") {
        lines.push("[SCENE: 提及名字]");
      }
    }

    for (const item of items) {
      const meta = [
        item.messageId ? `msg=${item.messageId}` : "",
        item.mentionedSelf ? "@" : "",
        ownerQQ && String(item.senderId) === String(ownerQQ) ? "老大" : "",
      ].filter(Boolean).join(" ");
      const tag = meta ? `[${meta}] ` : "";
      const isDirectItem = targetType === "private"
        || Boolean(item.mentionedSelf) || Boolean(item.repliedToBot)
        || (currentCfg.requireMentionInGroup === false && item.directGroupReply === true)
        || (typeof isValidNameMention === "function"
          ? isValidNameMention(targetId, [item], { ...currentCfg, botName: botName || currentCfg.botName })
          : matchesBotWakeName(item.text, { ...currentCfg, botName: botName || currentCfg.botName }));
      const msgLimit = isOwner ? OWNER_MSG_CHARS : (isDirectItem ? budgets.maxDirectMsgChars : budgets.maxMsgChars);
      const sentText = safeTruncate(item.text, msgLimit);
      if (!isWorkMode && item.logId > 0 && sentText && sentText === item.text) {
        evidenceLogIds.push(Number(item.logId));
      }
      lines.push(`- ${tag}${item.senderName}(${item.senderId}): ${sentText}`);
    }

    if (isWorkMode) {
      if (extraContext) lines.push(extraContext);
      return {
        text: lines.join("\n"),
        seenLogIds,
        seenMemIds: [],
        seenProfiles: [],
        seenExtras: [],
        touchMeta: null,
        history: responses ? (context?.history || []) : [],
      };
    }

    const current = lines.splice(turnStart);
    if (extraContext) lines.push(extraContext);
    const renderTurn = () => [...lines, ...(lines.length > turnStart ? ["[CURRENT]"] : []), ...current].join("\n");
    const seenExtras = [];
    const seenExtraMap = effectiveConvId ? getSeenExtraMap(effectiveConvId) : null;
    const pushExtraDedup = (key, line) => {
      if (!line) return;
      if (seenExtraMap && seenExtraMap.get(key) === line) return;
      lines.push(line);
      seenExtras.push([key, line]);
    };

    const sourceIdSet = new Set();
    const botSelfId = String((typeof getSelfId === "function" ? getSelfId() : "") || currentCfg?.botQQ || "").trim();
    for (const item of items || []) {
      const sid = String(item?.senderId || "").trim();
      if (sid && sid !== "bot" && sid !== botSelfId) sourceIdSet.add(sid);
    }
    if (privateChat && targetId) sourceIdSet.add(String(targetId).trim());
    const sourceIds = [...sourceIdSet];
    const sourceScopes = chatKey ? [chatKey] : [];
    let layer2CueMeta = null;

    if (onDemandMemory) {
      const revUid = privateChat ? String(targetId || "") : "";
      const revBefore = buildLayer2Revision(chatKey, revUid);
      const cue = selectLayer2Cue({
        db: getDb(),
        cfg: currentCfg,
        botId: getActiveBotId(),
        chatKey,
        targetType,
        targetId,
        items,
        requestItems,
        ownerQQ,
        blockedMemory,
        isWorkMode,
        isBackground: false,
        turnMode,
        context,
        convId: effectiveConvId,
        sessionGen: effectiveConvId || "cold",
        seenExtraMap,
        turnId: layer2TurnId,
      });
      const revAfter = buildLayer2Revision(chatKey, revUid);
      if (revAfter === revBefore && cue.status === "selected" && cue.meta) {
        layer2CueMeta = cue.meta;
        if (cue.mode === "inject" && cue.text) {
          lines.push(cue.text);
          seenExtras.push([cue.meta.seenKey, cue.meta.fingerprint]);
          if (cue.meta.speakerId && !sourceIdSet.has(cue.meta.speakerId)) {
            sourceIdSet.add(cue.meta.speakerId);
            sourceIds.push(cue.meta.speakerId);
          }
          if (cue.meta.scope && !sourceScopes.includes(cue.meta.scope)) {
            sourceScopes.push(cue.meta.scope);
          }
        }
      }
    } else if (!optedOut) {
      // Clean short-term degradation when on-demand memory tools are not attached
      try {
        const imp = validImpression(chatKey);
        if (imp) {
          if (targetType === "group" && currentCfg.memoryGroupImpressionEnabled && (imp.vibe || imp.topics || imp.impression)) {
            const parts = [imp.vibe && `氛围:${imp.vibe}`, imp.topics && `话题:${imp.topics}`, imp.impression].filter(Boolean);
            if (parts.length > 0) pushExtraDedup("chat_imp", `[CHAT_IMPRESSION] ${parts.join(" | ")}`);
          } else if (targetType === "private") {
            const text = shortTermLine(imp, currentCfg, Date.now());
            if (text) pushExtraDedup("short_term", text);
          }
        }
      } catch {}
    }

    const queryText = requestItems
      .map((i) => String(i.text || "").replace(/\[(?:合并转发|图片|视频|语音|文件|表情)(?::[^\]]*)?\]/g, " ").replace(/@\d{5,15}\b/g, " "))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 260);
    appendStickerCandidates(lines, queryText, persona, items, responses);
    if (responses && !optedOut) {
      lines.push(`[NOW] ${formatShanghaiNowLine()}`);
    }

    return {
      text: renderTurn(),
      seenLogIds,
      evidenceLogIds,
      seenMemIds: [],
      seenProfiles: [],
      seenExtras,
      touchMeta: null,
      sourceIds,
      sourceScopes,
      layer2CueMeta,
      history: context?.history || [],
      memoryToolMode: onDemandMemory ? "ondemand" : "short_term",
    };
  }

  return {
    getSeenSet,
    getSeenMemSet,
    getSeenProfileMap,
    getSeenExtraMap,
    formatRecentTimestamp,
    collectRecentContextLines,
    buildProactiveContext,
    extractForwardLines,
    resolveExtraContext,
    truncateText,
    isNoiseOnlyMessage,
    buildBridgePrompt,
  };
}
