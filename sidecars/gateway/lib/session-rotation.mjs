// Ordinary Responses chats share one configurable idle deadline (default 30m).
// Work sessions keep their own limits.
import { CHAT_IDLE_MIN_DEFAULT, normalizeChatIdleRotateMin } from "../../../shared/config.mjs";

export const CHAT_IDLE_MS = CHAT_IDLE_MIN_DEFAULT * 60_000;

export function resolveChatIdleMin(cfg) {
  return normalizeChatIdleRotateMin(cfg?.chatIdleRotateMin);
}

export function resolveChatIdleMs(cfg) {
  return resolveChatIdleMin(cfg) * 60_000;
}

export function chatIdleReason(chatKey, cfg) {
  const min = resolveChatIdleMin(cfg);
  if (/^group:\d{5,15}$/.test(chatKey)) return `group_idle_${min}m`;
  if (/^private:\d{5,15}$/.test(chatKey)) return `private_idle_${min}m`;
  return "";
}

export function responseIdleReason(chatKey, cfg) {
  return chatIdleReason(chatKey, cfg);
}

// A wakeup already received before the deadline wins over the debounce timer.
// An unrelated unmentioned message in a group must not keep the session alive.
export function idleAtWake(chatKey, activeAt, items, now = Date.now(),
  isWake = (m) => m.mentionedSelf || m.repliedToBot) {
  if (!activeAt) return 0;
  const batch = items || [];
  const wakes = chatKey.startsWith("group:") ? batch.filter(isWake) : [];
  const at = (wakes.length ? wakes : batch).reduce((first, m) => {
    return m.receivedAt > 0 ? Math.min(first, m.receivedAt) : first;
  }, now);
  return Math.max(0, at - activeAt);
}

// Owner private chat turn hint threshold & work mode (:work) limits
export const PRIVATE_HARD_MAX_TURNS = 120;
export const PRIVATE_FAT_CTX_TOKENS = 256_000;
export const PRIVATE_WORK_FAT_IDLE_MS = 15 * 60 * 1000;
export const PRIVATE_WORK_MAX_IDLE_MS = 30 * 60 * 1000;

export function evaluateSessionRotation({
  chatKey = "",
  existing,
  isOwnerPrivate,
  idleMs,
  lastCtxTokens,
  personaChanged,
  useAcp = false,
  useOpenAi = true,
  cfg,
}) {
  if (!existing?.conversationId) return { shouldRotate: true, reason: "no_session" };
  if (personaChanged && (useAcp || cfg?.personaHotRotate !== false)) {
    return { shouldRotate: true, reason: "persona_changed" };
  }
  const ctx = Number(lastCtxTokens) || 0;
  const idle = Number(idleMs) || 0;

  if (String(chatKey || "").endsWith(":work")) {
    if (idle > PRIVATE_WORK_MAX_IDLE_MS) return { shouldRotate: true, reason: "private_work_idle_30m" };
    if (ctx >= PRIVATE_FAT_CTX_TOKENS && idle >= PRIVATE_WORK_FAT_IDLE_MS) {
      return { shouldRotate: true, reason: "private_work_fat_256k_idle" };
    }
    return { shouldRotate: false, reason: "" };
  }

  if (useOpenAi !== false) {
    const reason = responseIdleReason(chatKey, cfg);
    if (reason && idle >= resolveChatIdleMs(cfg)) {
      return { shouldRotate: true, reason };
    }
  }

  return { shouldRotate: false, reason: "" };
}
