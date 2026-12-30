// Ordinary Responses chats use one expiry boundary. Other backends and work
// sessions keep their own limits.
import { RESPONSE_IDLE_MS } from "../../../shared/conversation-context.mjs";

export function responseIdleReason(chatKey) {
  if (/^group:\d{5,15}$/.test(chatKey)) return "group_idle_30m";
  if (/^private:\d{5,15}$/.test(chatKey)) return "private_idle_30m";
  return "";
}

// A wakeup already received before the deadline wins over the debounce timer.
// An unrelated unmentioned message in a group must not keep the session alive.
export function idleAtWake(chatKey, activeAt, items, now = Date.now(),
  isWake = m => m.mentionedSelf || m.repliedToBot) {
  if (!activeAt) return 0;
  const batch = items || [];
  const wakes = chatKey.startsWith("group:") ? batch.filter(isWake) : [];
  const at = (wakes.length ? wakes : batch).reduce((first, m) => {
    return m.receivedAt > 0 ? Math.min(first, m.receivedAt) : first;
  }, now);
  return Math.max(0, at - activeAt);
}

// Owner casual private chat (non-work)
export const PRIVATE_SOFT_MAX_TURNS = 80;
export const PRIVATE_SOFT_TURN_IDLE_MS = 30 * 60 * 1000;
export const PRIVATE_HARD_MAX_TURNS = 120;
export const PRIVATE_CHAT_COLD_IDLE_MS = 45 * 60 * 1000;
export const PRIVATE_CHAT_COLD_CTX_TOKENS = 60_000;
export const PRIVATE_CHAT_COLD_MIN_TURNS = 40;
export const PRIVATE_MAX_IDLE_MS = 3 * 3600 * 1000;

// Owner work mode (:work) — generous 256k threshold while active, 30m idle cap so finished coding sessions reset cleanly
export const PRIVATE_FAT_CTX_TOKENS = 256_000;
export const PRIVATE_WORK_FAT_IDLE_MS = 15 * 60 * 1000;
export const PRIVATE_WORK_MAX_IDLE_MS = 30 * 60 * 1000;

// Group chat — protects hot KV cache & conversational continuity while capping cold/fat blowup
export const GROUP_KV_COLD_IDLE_MS = 45 * 60 * 1000;
export const GROUP_KV_COLD_MIN_TURNS = 20;
export const GROUP_KV_COLD_CTX_TOKENS = 30_000;
export const GROUP_SOFT_MAX_TURNS = 50;
export const GROUP_SOFT_CTX_TOKENS = 60_000;
export const GROUP_SOFT_IDLE_MS = 30 * 60 * 1000;
export const GROUP_HARD_MAX_TURNS = 100;
export const GROUP_HARD_CTX_TOKENS = 100_000;
export const GROUP_MAX_IDLE_MS = 60 * 60 * 1000;

export function evaluateSessionRotation({
  chatKey = "",
  existing,
  isOwnerPrivate,
  idleMs,
  lastCtxTokens,
  personaChanged,
  useAcp,
  useOpenAi = false,
  cfg,
}) {
  if (!existing?.conversationId) return { shouldRotate: true, reason: "no_session" };
  if (personaChanged && (useAcp || cfg?.personaHotRotate !== false)) {
    return { shouldRotate: true, reason: "persona_changed" };
  }
  const turns = Number(existing.turnCount) || 0;
  const ctx = Number(lastCtxTokens) || 0;
  const idle = Number(idleMs) || 0;
  if (useOpenAi && idle >= RESPONSE_IDLE_MS) {
    const reason = responseIdleReason(chatKey);
    if (reason) return { shouldRotate: true, reason };
  }

  if (isOwnerPrivate) {
    const isWorkMode = String(chatKey || "").endsWith(":work");
    if (isWorkMode) {
      if (idle > PRIVATE_WORK_MAX_IDLE_MS) return { shouldRotate: true, reason: "private_work_idle_30m" };
      if (ctx >= PRIVATE_FAT_CTX_TOKENS && idle >= PRIVATE_WORK_FAT_IDLE_MS) {
        return { shouldRotate: true, reason: "private_work_fat_256k_idle" };
      }
      return { shouldRotate: false, reason: "" };
    }
    if (idle > PRIVATE_MAX_IDLE_MS) return { shouldRotate: true, reason: "private_idle_3h" };
    if (idle >= PRIVATE_CHAT_COLD_IDLE_MS && (ctx >= PRIVATE_CHAT_COLD_CTX_TOKENS || turns >= PRIVATE_CHAT_COLD_MIN_TURNS)) {
      return { shouldRotate: true, reason: "private_chat_kv_cold_idle" };
    }
    if (turns >= PRIVATE_SOFT_MAX_TURNS && idle >= PRIVATE_SOFT_TURN_IDLE_MS) {
      return { shouldRotate: true, reason: "private_soft_turns_idle" };
    }
    return { shouldRotate: false, reason: "" };
  }

  // Group / non-owner private
  if (idle > GROUP_MAX_IDLE_MS) return { shouldRotate: true, reason: "group_idle_60m" };
  if (idle >= GROUP_KV_COLD_IDLE_MS && (turns >= GROUP_KV_COLD_MIN_TURNS || ctx >= GROUP_KV_COLD_CTX_TOKENS)) {
    return { shouldRotate: true, reason: "group_kv_cold_idle" };
  }
  if ((turns >= GROUP_SOFT_MAX_TURNS || ctx >= GROUP_SOFT_CTX_TOKENS) && idle >= GROUP_SOFT_IDLE_MS) {
    return { shouldRotate: true, reason: "group_soft_limit_idle" };
  }
  if (turns >= GROUP_HARD_MAX_TURNS || ctx >= GROUP_HARD_CTX_TOKENS) {
    return { shouldRotate: true, reason: "group_hard_limit" };
  }
  return { shouldRotate: false, reason: "" };
}
