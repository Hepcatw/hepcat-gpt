// Pure structural group chime-in & follow-up eligibility engine.
// Delegates conversational worthiness to the LLM (NO_REPLY allowed); enforces only
// structural gates: direct @/quote, addressed recipient & time window, cooldowns,
// hourly quota, trusted bot accounts, and explicit groupChimeInProbability.

import { matchesBotWakeName } from "../../../shared/config.mjs";

export const FOLLOW_UP_WINDOW_MS = 2 * 60 * 1000;
export const FOLLOW_UP_SAME_SPEAKER_FAST_MS = 45 * 1000;
const OTHER_BOT_BANTER_WINDOW_MS = 20 * 1000;
const SLASH_CMD_RE = /^(?:@\d{5,15}\s+)*\/[^\s]+/;

export const CHIME_COOLDOWN_MS = 10 * 60 * 1000;
export const CHIME_AFTER_BOT_SPOKE_MS = 3 * 60 * 1000;
export const CHIME_NO_REPLY_BACKOFF_MS = 15 * 60 * 1000;
export const CHIME_COLD_SESSION_IDLE_MS = 20 * 60 * 1000;
export const CHIME_WINDOW_MS = 60 * 60 * 1000;
export const CHIME_MAX_PER_WINDOW = 4;
export const CHIME_MIN_HUMAN_MSGS_SINCE_BOT = 5;
const MAX_TRACKED_MSG_IDS = 120;

export function isProfileMarkedAsOtherBot(profile) {
  return Boolean(profile?.is_automated);
}

function stripForQualityCheck(raw) {
  return String(raw || "")
    .replace(/\[(?:图片|视频|语音|文件|表情|商城表情|动画表情|合并转发)(?::[^\]]*)?\]/g, " ")
    .replace(/@\d{5,15}\b/g, " ")
    .replace(/[\s~～!！?？.。…·,，、'"“”‘’()（）\[\]【】<>《》\-—_]+/g, "")
    .trim();
}

function itemQualityText(m) {
  if (typeof m?.plainText === "string") {
    return m.plainText
      .replace(/[\s~～!！?？.。…·,，、'"“”‘’()（）\[\]【】<>《》\-—_]+/g, "")
      .trim();
  }
  return stripForQualityCheck(m?.text);
}

export function isLowValueFillerText(text) {
  return stripForQualityCheck(text).length === 0;
}

export function isFollowUpDeadEndText(text) {
  return stripForQualityCheck(text).length === 0;
}

function isOnlyMentioningOthers(items, selfId, ownerQQ = "") {
  const selfStr = String(selfId || "").trim();
  const ownerStr = String(ownerQQ || "").trim();
  return items.every((m) => {
    const t = String(m.text || "");
    const mentions = [...t.matchAll(/@(\d{5,15})\b/g)].map((x) => x[1]);
    if (mentions.length === 0) return false;
    if (selfStr && mentions.includes(selfStr)) return false;
    if (ownerStr && mentions.includes(ownerStr)) return false;
    return true;
  });
}

function isRepeatPlusOneChain(items) {
  if (items.length < 2) return false;
  const nonEmpty = items
    .map((m) => ({ senderId: String(m.senderId || ""), text: String(m.text || "").trim() }))
    .filter((m) => m.text);
  if (nonEmpty.length < 2) return false;
  const lastText = nonEmpty[nonEmpty.length - 1].text;
  if (lastText.length > 40) return false;
  const tailSenders = new Set();
  let tailCount = 0;
  for (let i = nonEmpty.length - 1; i >= 0; i--) {
    if (nonEmpty[i].text !== lastText) break;
    tailCount += 1;
    if (nonEmpty[i].senderId) tailSenders.add(nonEmpty[i].senderId);
  }
  return tailCount >= 2 && tailSenders.size >= 2;
}

function addBoundedId(map, groupId, msgId) {
  const gid = String(groupId || "").trim();
  const mid = String(msgId || "").trim();
  if (!gid || !mid) return;
  let set = map.get(gid);
  if (!set) {
    set = new Set();
    map.set(gid, set);
  }
  set.add(mid);
  if (set.size > MAX_TRACKED_MSG_IDS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

export function createGroupChimeEngine({
  getSelfId = () => "",
  getUserProfile = () => null,
  listUserProfiles = null,
  isNoiseOnlyMessage = () => false,
  nowFn = () => Date.now(),
  randomFn = () => Math.random(),
} = {}) {
  const groupState = new Map(); // groupId -> activity/cooldown state
  const recentBotMsgIds = new Map(); // groupId -> Set<messageId>
  const recentHumanMsgIds = new Map(); // groupId -> Set<messageId>
  const recentOtherBotMsgIds = new Map(); // groupId -> Set<messageId>
  const knownBotNames = new Set(); // short/normalized names of configured/marked other bots
  let botNamesSeeded = false;

  function addKnownBotName(rawName) {
    const raw = String(rawName || "").trim();
    if (!raw) return;
    const candidates = [raw];
    const stripped = raw.replace(/[（(][^）)]*[）)]/g, "").trim();
    if (stripped && stripped !== raw) candidates.push(stripped);
    for (const part of raw.split(/[·•/|,，、]+/)) {
      const p = part.trim();
      if (p) candidates.push(p);
    }
    for (const c of candidates) {
      if (c.length < 2 || c.length > 24 || /^\d+$/.test(c)) continue;
      if (knownBotNames.size >= 300) break;
      knownBotNames.add(c);
    }
  }

  function ensureBotNamesSeeded() {
    if (botNamesSeeded || typeof listUserProfiles !== "function") return;
    botNamesSeeded = true;
    try {
      const all = listUserProfiles(0) || [];
      for (const p of all) {
        if (!isProfileMarkedAsOtherBot(p)) continue;
        addKnownBotName(p.nickname);
        if (p.alias) addKnownBotName(p.alias);
      }
    } catch {}
  }

  function getGroupOverride(groupId, cfg = {}) {
    const gid = String(groupId || "").trim();
    return (cfg?.groupChimeOverrides && typeof cfg.groupChimeOverrides === "object" && cfg.groupChimeOverrides[gid]) || {};
  }

  function resolveGroupFollowUpPolicy(groupId, cfg = {}) {
    const ov = getGroupOverride(groupId, cfg);
    const rawMax = (ov.followUpMaxReplies !== undefined && ov.followUpMaxReplies !== null && ov.followUpMaxReplies !== "")
      ? Number(ov.followUpMaxReplies)
      : Number(cfg?.groupFollowUpReplies || 0);
    const maxReplies = Math.max(0, Math.min(10, Number.isFinite(rawMax) ? Math.round(rawMax) : 0));

    const rawWindow = (ov.followUpWindowMs !== undefined && ov.followUpWindowMs !== null && ov.followUpWindowMs !== "")
      ? Number(ov.followUpWindowMs)
      : FOLLOW_UP_WINDOW_MS;
    const windowMs = Math.max(15_000, Math.min(600_000, Number.isFinite(rawWindow) ? Math.round(rawWindow) : FOLLOW_UP_WINDOW_MS));

    const rawFast = (ov.followUpSameSpeakerFastMs !== undefined && ov.followUpSameSpeakerFastMs !== null && ov.followUpSameSpeakerFastMs !== "")
      ? Number(ov.followUpSameSpeakerFastMs)
      : FOLLOW_UP_SAME_SPEAKER_FAST_MS;
    const sameSpeakerFastMs = Math.max(0, Math.min(120_000, Number.isFinite(rawFast) ? Math.round(rawFast) : FOLLOW_UP_SAME_SPEAKER_FAST_MS));

    return {
      maxReplies,
      windowMs,
      sameSpeakerFastMs,
      sameSpeakerOnly: Boolean(ov.followUpSameSpeakerOnly),
    };
  }

  function getHumanItems(items, cfg = {}) {
    if (!Array.isArray(items) || items.length === 0) return [];
    const selfStr = String(getSelfId() || "").trim();
    return items.filter((m) => {
      const sid = String(m?.senderId || "").trim();
      if (selfStr && sid === selfStr) return false;
      return !isKnownOtherBot(sid, cfg);
    });
  }

  function ensureState(groupId) {
    const gid = String(groupId || "");
    let s = groupState.get(gid);
    if (!s) {
      s = {
        humanMsgsSinceBot: Math.max(0, CHIME_MIN_HUMAN_MSGS_SINCE_BOT - 2),
        lastBotSpokeAt: 0,
        lastBotReplyText: "",
        lastAddressedUsers: new Set(),
        lastOtherBotSpokeAt: 0,
        lastChimeSuccessAt: 0,
        lastChimeAttemptAt: 0,
        chimeSuccessTimestamps: [],
      };
      groupState.set(gid, s);
    }
    return s;
  }

  function isKnownOtherBot(senderId, cfg = {}) {
    const sid = String(senderId || "").trim();
    if (!sid) return false;
    const selfStr = String(getSelfId() || "").trim();
    const ownerStr = String(cfg?.ownerQQ || "").trim();
    if ((selfStr && sid === selfStr) || (ownerStr && sid === ownerStr)) return false;
    const inList = (arr) => Array.isArray(arr) && arr.some((x) => String(x ?? "").trim() === sid);
    if (inList(cfg?.ignoredBotIds) || inList(cfg?.memoryOtherBotIds)) {
      return true;
    }
    try {
      return isProfileMarkedAsOtherBot(getUserProfile(sid));
    } catch {
      return false;
    }
  }

  function recordBotMessageIds(groupId, messageIds = []) {
    for (const id of messageIds || []) {
      addBoundedId(recentBotMsgIds, groupId, id);
    }
  }

  function recordInboundGroupMessage(groupId, { messageId = "", senderId = "", senderName = "", isAutomated = false, cfg = {} } = {}) {
    const gid = String(groupId || "");
    if (!gid) return;
    const sid = String(senderId || "").trim();
    const selfStr = String(getSelfId() || "").trim();
    if (selfStr && sid === selfStr) {
      if (messageId) addBoundedId(recentBotMsgIds, gid, messageId);
      return;
    }
    const isOtherBot = Boolean(isAutomated || isKnownOtherBot(sid, cfg));
    if (isOtherBot) {
      if (messageId) addBoundedId(recentOtherBotMsgIds, gid, messageId);
      if (senderName) addKnownBotName(senderName);
      try {
        const prof = getUserProfile(sid);
        if (prof?.nickname) addKnownBotName(prof.nickname);
        if (prof?.alias) addKnownBotName(prof.alias);
      } catch {}
      const s = ensureState(gid);
      s.lastOtherBotSpokeAt = nowFn();
      return;
    }
    if (messageId) addBoundedId(recentHumanMsgIds, gid, messageId);
    const s = ensureState(gid);
    s.humanMsgsSinceBot += 1;
  }

  function isReplyToBot(groupId, replyToId) {
    const mid = String(replyToId || "").trim();
    if (!mid) return false;
    return Boolean(recentBotMsgIds.get(String(groupId || ""))?.has(mid));
  }

  function isReplyToOtherBot(groupId, replyToId) {
    const mid = String(replyToId || "").trim();
    if (!mid) return false;
    return Boolean(recentOtherBotMsgIds.get(String(groupId || ""))?.has(mid));
  }

  function isReplyToOtherHuman(groupId, replyToId) {
    const mid = String(replyToId || "").trim();
    if (!mid) return false;
    if (isReplyToBot(groupId, mid)) return false;
    return Boolean(recentHumanMsgIds.get(String(groupId || ""))?.has(mid));
  }

  function recordChimeAttempt(groupId) {
    const s = ensureState(groupId);
    s.lastChimeAttemptAt = nowFn();
  }

  function recordBotGroupSpoke(groupId, { isChimeIn = false, isReactOnly = false, messageIds = [], replyText = "", addressedUserIds = [], cfg = {} } = {}) {
    const s = ensureState(groupId);
    const now = nowFn();
    s.humanMsgsSinceBot = 0;
    s.lastBotSpokeAt = now;
    if (!isReactOnly) {
      const cleanReply = String(replyText || "").replace(/\s+/g, " ").trim().slice(0, 220);
      if (cleanReply) {
        s.lastBotReplyText = cleanReply;
      }
      if (Array.isArray(addressedUserIds) && addressedUserIds.length > 0) {
        const humanAddressed = addressedUserIds
          .map((u) => String(u || "").trim())
          .filter((u) => u && !isKnownOtherBot(u, cfg));
        if (humanAddressed.length > 0) {
          s.lastAddressedUsers = new Set(humanAddressed);
        }
      }
    }
    if (isChimeIn) {
      s.lastChimeAttemptAt = 0;
      s.lastChimeSuccessAt = now;
      s.chimeSuccessTimestamps.push(now);
      const cutoff = now - CHIME_WINDOW_MS;
      s.chimeSuccessTimestamps = s.chimeSuccessTimestamps.filter((ts) => ts >= cutoff);
    }
    if (messageIds.length > 0) {
      recordBotMessageIds(groupId, messageIds);
    }
  }

  function resetGroup(groupId) {
    const gid = String(groupId || "");
    const s = groupState.get(gid);
    if (!s) return;
    s.humanMsgsSinceBot = Math.max(0, CHIME_MIN_HUMAN_MSGS_SINCE_BOT - 2);
    s.lastBotSpokeAt = 0;
    s.lastBotReplyText = "";
    s.lastAddressedUsers = new Set();
    s.lastOtherBotSpokeAt = 0;
    // Preserve lastChimeSuccessAt, lastChimeAttemptAt, and chimeSuccessTimestamps hourly quota
  }

  function isOtherBotInteraction(groupId, items, cfg = {}, { allowBanterWindow = true } = {}) {
    if (!items || items.length === 0) return false;
    const selfStr = String(getSelfId() || "").trim();
    const ownerStr = String(cfg?.ownerQQ || "").trim();
    const botName = String(cfg?.botName || "").trim();
    const botNameLower = botName.toLowerCase();

    // 1. Every message is a slash command (often directed at other bots like `/模型` or `@otherBot /new`)
    if (items.every((m) => SLASH_CMD_RE.test(String(m.text || "").trim()))) {
      return true;
    }
    // 2. Every message explicitly @mentions or quotes a known other bot
    const allTargetOtherBot = items.every((m) => {
      if (m.replyToId && isReplyToOtherBot(groupId, m.replyToId)) return true;
      const mentions = [...String(m.text || "").matchAll(/@(\d{5,15})\b/g)].map((x) => x[1]);
      if (mentions.length === 0) return false;
      if (selfStr && mentions.includes(selfStr)) return false;
      return mentions.some((uid) => isKnownOtherBot(uid, cfg));
    });
    if (allTargetOtherBot) return true;

    // 3. Tight 20s banter immediately after another bot replied (follow-up only; disabled for chime-in & addressed fast-path)
    if (!allowBanterWindow) return false;
    const s = groupState.get(String(groupId || ""));
    if (s && s.lastOtherBotSpokeAt && (nowFn() - s.lastOtherBotSpokeAt) <= OTHER_BOT_BANTER_WINDOW_MS) {
      const combined = items.map((m) => String(m.text || "")).join("\n");
      const mentionsOwnerOrSelf = Boolean(
        (ownerStr && (items.some((m) => String(m.senderId) === ownerStr) || combined.includes(`@${ownerStr}`)))
        || (selfStr && combined.includes(`@${selfStr}`))
        || matchesBotWakeName(combined, cfg),
      );
      if (!mentionsOwnerOrSelf && items.every((m) => String(m.text || "").trim().length <= 35)) {
        return true;
      }
    }
    return false;
  }

  function isValidNameMention(groupId, items, cfg = {}) {
    const botName = String(cfg?.botName || "").trim();
    const hasAliases = Boolean(String(cfg?.botAliases || "").trim());
    if ((!botName && !hasAliases) || !Array.isArray(items) || items.length === 0) return false;
    ensureBotNamesSeeded();
    const selfStr = String(getSelfId() || "").trim();
    const botNameLower = botName.toLowerCase();

    for (const m of items) {
      const txt = String(m.text || "");
      const txtLower = txt.toLowerCase();
      if (!matchesBotWakeName(txt, cfg)) continue;
      // Ignore third-person mentions inside messages explicitly @-ing someone else
      const mentions = [...txt.matchAll(/@(\d{5,15})\b/g)].map((x) => x[1]);
      if (mentions.length > 0 && (!selfStr || !mentions.includes(selfStr))) {
        continue;
      }
      // Ignore another bot's roll-call / ranking list that mentions >=2 other known bots alongside botName
      if (isKnownOtherBot(m.senderId, cfg)) {
        let otherBotHits = 0;
        for (const bn of knownBotNames) {
          const bnLower = bn.toLowerCase();
          if (bnLower === botNameLower || bnLower.includes(botNameLower) || botNameLower.includes(bnLower)) continue;
          if (txtLower.includes(bnLower)) {
            otherBotHits += 1;
            if (otherBotHits >= 2) break;
          }
        }
        if (otherBotHits >= 2) continue;
      }
      return true;
    }
    return false;
  }

  function evaluateFollowUp(groupId, items, cfg = {}) {
    if (!items || items.length === 0) return { allow: false, reason: "empty" };
    const humanItems = getHumanItems(items, cfg);
    if (humanItems.length === 0) return { allow: false, reason: "automated_bot" };

    const s = groupState.get(String(groupId || ""));
    const freshItems = s?.lastBotSpokeAt
      ? humanItems.filter((m) => !m.receivedAt || m.receivedAt > s.lastBotSpokeAt)
      : humanItems;
    if (freshItems.length === 0) return { allow: false, reason: "pre_bot_reply_batch" };

    const policy = resolveGroupFollowUpPolicy(groupId, cfg);
    const addressed = (m) => Boolean(s?.lastAddressedUsers?.has(String(m?.senderId || "").trim()));
    if (policy.sameSpeakerOnly && !addressed(freshItems.at(-1))) {
      return { allow: false, reason: "same_speaker_only" };
    }
    const sinceBotSpokeMs = s?.lastBotSpokeAt ? (nowFn() - s.lastBotSpokeAt) : Infinity;
    if (!s?.lastBotSpokeAt || sinceBotSpokeMs > policy.windowMs) {
      return { allow: false, reason: "follow_up_window_expired" };
    }
    const fromAddressedSpeaker = freshItems.some(addressed);
    const latestAddressed = addressed(freshItems.at(-1));
    const isFastSameSpeaker = Boolean(latestAddressed && sinceBotSpokeMs <= policy.sameSpeakerFastMs);

    if (isOtherBotInteraction(groupId, freshItems, cfg, { allowBanterWindow: !isFastSameSpeaker })) {
      return { allow: false, reason: "other_bot_interaction" };
    }
    if (isOnlyMentioningOthers(freshItems, getSelfId())) return { allow: false, reason: "mentioning_others" };
    if (freshItems.every((m) => m.replyToId && isReplyToOtherHuman(groupId, m.replyToId))) {
      return { allow: false, reason: "replying_to_other_human" };
    }
    if (freshItems.every((m) => isNoiseOnlyMessage(typeof m.plainText === "string" ? m.plainText : m.text))) {
      return { allow: false, reason: "noise_only" };
    }
    if (freshItems.every((m) => itemQualityText(m).length === 0)) {
      return { allow: false, reason: "media_only_no_text" };
    }
    return {
      allow: true,
      reason: "ok",
      freshItems,
      fromAddressedSpeaker,
      latestAddressed,
      sinceBotSpokeMs,
      policy,
    };
  }

  async function evaluateFollowUpSemantic(groupId, items, cfg = {}) {
    const syncEval = evaluateFollowUp(groupId, items, cfg);
    if (!syncEval.allow) return syncEval;
    if (syncEval.policy?.sameSpeakerOnly) return { allow: true, reason: "same_speaker_only" };

    const freshItems = syncEval.freshItems || getHumanItems(items, cfg);
    const policy = syncEval.policy || resolveGroupFollowUpPolicy(groupId, cfg);

    // Pure structural follow-up gates: addressed speaker fast window, explicit mention/quote, or verified addressed recipient
    if (syncEval.latestAddressed && syncEval.sinceBotSpokeMs <= policy.sameSpeakerFastMs) {
      return { allow: true, reason: "same_speaker_fast" };
    }
    if (freshItems.some((m) => Boolean(m.mentionedSelf || (m.replyToId && isReplyToBot(groupId, m.replyToId))))) {
      return { allow: true, reason: "direct_trigger" };
    }
    if (isValidNameMention(groupId, freshItems, cfg)) {
      return { allow: true, reason: "name_mention" };
    }
    if (syncEval.latestAddressed) {
      return { allow: true, reason: "addressed_speaker" };
    }
    return { allow: false, reason: "unaddressed_speaker" };
  }

  function evaluateChimeIn(groupId, items, cfg = {}) {
    if (!items || items.length === 0) return { allow: false, reason: "empty" };
    const ov = getGroupOverride(groupId, cfg);
    const rawProb = (ov.probability !== undefined && ov.probability !== null && ov.probability !== "")
      ? Number(ov.probability)
      : Number(cfg.groupChimeInProbability || 0);
    const baseProb = Math.max(0, Math.min(100, Number.isFinite(rawProb) ? rawProb : 0));
    if (baseProb <= 0) return { allow: false, reason: "prob_zero" };

    const rawCooldownMin = (ov.cooldownMin !== undefined && ov.cooldownMin !== null && ov.cooldownMin !== "")
      ? Number(ov.cooldownMin)
      : (cfg.groupChimeCooldownMin !== undefined && cfg.groupChimeCooldownMin !== null ? Number(cfg.groupChimeCooldownMin) : Math.round(CHIME_COOLDOWN_MS / 60000));
    const cooldownMs = Math.max(0, Math.min(120, Number.isFinite(rawCooldownMin) ? rawCooldownMin : Math.round(CHIME_COOLDOWN_MS / 60000))) * 60 * 1000;

    const rawMaxPerHour = (ov.maxPerHour !== undefined && ov.maxPerHour !== null && ov.maxPerHour !== "")
      ? Number(ov.maxPerHour)
      : (cfg.groupChimeMaxPerHour !== undefined && cfg.groupChimeMaxPerHour !== null ? Number(cfg.groupChimeMaxPerHour) : CHIME_MAX_PER_WINDOW);
    const maxPerHour = Math.max(0, Math.min(60, Number.isFinite(rawMaxPerHour) ? Math.round(rawMaxPerHour) : CHIME_MAX_PER_WINDOW));

    const s = ensureState(groupId);
    const now = nowFn();
    const afterBotSpokeMs = Math.min(CHIME_AFTER_BOT_SPOKE_MS, cooldownMs);
    if (afterBotSpokeMs > 0 && s.lastBotSpokeAt && now - s.lastBotSpokeAt < afterBotSpokeMs) {
      return { allow: false, reason: "recent_bot_spoke" };
    }
    if (cooldownMs > 0 && s.lastChimeSuccessAt && now - s.lastChimeSuccessAt < cooldownMs) {
      return { allow: false, reason: "chime_cooldown" };
    }
    const backoffMs = cooldownMs > 0 ? Math.max(CHIME_NO_REPLY_BACKOFF_MS, cooldownMs) : 0;
    if (backoffMs > 0 && s.lastChimeAttemptAt && now - s.lastChimeAttemptAt < backoffMs) {
      return { allow: false, reason: "no_reply_backoff" };
    }
    s.chimeSuccessTimestamps = s.chimeSuccessTimestamps.filter((ts) => now - ts < CHIME_WINDOW_MS);
    if (maxPerHour > 0 && s.chimeSuccessTimestamps.length >= maxPerHour) {
      return { allow: false, reason: `window_cap(${s.chimeSuccessTimestamps.length}/${maxPerHour})` };
    }
    if (s.humanMsgsSinceBot < CHIME_MIN_HUMAN_MSGS_SINCE_BOT) {
      return { allow: false, reason: `too_few_msgs(${s.humanMsgsSinceBot}/${CHIME_MIN_HUMAN_MSGS_SINCE_BOT})` };
    }

    const ownerQQ = String(cfg.ownerQQ || "").trim();
    const humanItems = getHumanItems(items, cfg);
    if (humanItems.length === 0) return { allow: false, reason: "automated_bot" };
    if (isOtherBotInteraction(groupId, humanItems, cfg, { allowBanterWindow: false })) {
      return { allow: false, reason: "other_bot_interaction" };
    }
    if (isOnlyMentioningOthers(humanItems, getSelfId(), ownerQQ)) return { allow: false, reason: "mentioning_others" };
    if (isRepeatPlusOneChain(humanItems)) return { allow: false, reason: "repeat_chain" };
    if (humanItems.every((m) => isNoiseOnlyMessage(typeof m.plainText === "string" ? m.plainText : m.text))) {
      return { allow: false, reason: "noise_only" };
    }
    if (humanItems.every((m) => itemQualityText(m).length === 0)) {
      return { allow: false, reason: "media_only_no_text" };
    }

    const distinctSpeakers = new Set(humanItems.map((m) => String(m.senderId || "")).filter(Boolean));
    // Avoid barging into a single-speaker direct quote-reply to another human
    if (distinctSpeakers.size === 1 && humanItems.every((m) => m.replyToId && isReplyToOtherHuman(groupId, m.replyToId))) {
      return { allow: false, reason: "private_quote_exchange" };
    }

    const multiplier = 1.0;
    const effectiveProb = Math.max(0, Math.min(100, Number((baseProb * multiplier).toFixed(2))));
    const roll = randomFn() * 100;
    if (roll >= effectiveProb) {
      return { allow: false, reason: `roll_miss(${roll.toFixed(1)}>=${effectiveProb})`, effectiveProb, multiplier };
    }

    return {
      allow: true,
      reason: "hit",
      effectiveProb,
      multiplier,
      chimeHint: "群里正在闲聊，仅在有自然切入点时简短插一句，不合适可输出 NO_REPLY",
    };
  }

  function isAddressedSpeaker(groupId, senderId) {
    const sid = String(senderId || "").trim();
    if (!sid) return false;
    return Boolean(groupState.get(String(groupId || ""))?.lastAddressedUsers?.has(sid));
  }

  return {
    recordBotMessageIds,
    recordInboundGroupMessage,
    isReplyToBot,
    isReplyToOtherHuman,
    recordChimeAttempt,
    recordBotGroupSpoke,
    resetGroup,
    evaluateFollowUp,
    evaluateFollowUpSemantic,
    evaluateChimeIn,
    isKnownOtherBot,
    isAddressedSpeaker,
    isValidNameMention,
    resolveGroupFollowUpPolicy,
  };
}
