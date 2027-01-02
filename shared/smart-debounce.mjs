// Smart message-completeness debounce powered by shared local debouncer-small ONNX classifier.
// Pure structural gates + local /complete ONNX scoring (zero natural-language regex rules):
//   1. Disabled or zero base delay -> use explicit configured delay
//   2. Pure media/forward without text -> extended wait for caption (awaiting_caption)
//   3. Ordinary text -> debouncer-small ONNX /complete score against threshold
//   4. Max wait window reached -> finish waiting immediately

import { existsSync } from "node:fs";
import {
  ensureSharedMlDaemon,
  getDebounceSocketPath,
  requestSharedMlDaemon,
} from "./local-vector.mjs";

export const SMART_DEBOUNCE_THRESHOLD = 0.8;
export const DEFAULT_SMART_INCOMPLETE_MS = 15_000;
export const DEFAULT_SMART_MAX_WAIT_MS = 50_000;

export async function scoreMessageCompleteness(text) {
  const clean = String(text || "").trim();
  if (!clean) return null;
  const sockPath = getDebounceSocketPath();
  if (!existsSync(sockPath)) {
    const started = await ensureSharedMlDaemon();
    if (!started) return null;
  }
  try {
    const resp = await requestSharedMlDaemon("/complete", { text: clean }, 2500);
    return typeof resp?.score === "number" && Number.isFinite(resp.score) ? resp.score : null;
  } catch (err) {
    // Retry spawn ONLY on ENOENT/ECONNREFUSED; fast-fail on timeout or HTTP 503.
    if (err?.code !== "ENOENT" && err?.code !== "ECONNREFUSED") {
      return null;
    }
    const started = await ensureSharedMlDaemon();
    if (!started) return null;
    try {
      const resp = await requestSharedMlDaemon("/complete", { text: clean }, 2500);
      return typeof resp?.score === "number" && Number.isFinite(resp.score) ? resp.score : null;
    } catch {
      return null;
    }
  }
}

export function stripMediaPlaceholders(text) {
  return String(text || "")
    .replace(/\[(?:图片|视频|语音|文件|表情|商城表情|动画表情|合并转发|戳一戳)(?::[^\]]*)?\]/g, " ")
    .replace(/@\d{5,15}\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Evaluate smart debounce delay for a buffered batch of messages from a speaker.
 * Returns { delayMs, reason, score }.
 */
export async function evaluateSmartDebounceDelay({
  enabled = true,
  texts = [],
  latestText = "",
  plainTexts = null,
  latestPlainText = undefined,
  hasMedia = false,
  baseDelayMs = 5000,
  incompleteDelayMs = DEFAULT_SMART_INCOMPLETE_MS,
  maxWaitMs = DEFAULT_SMART_MAX_WAIT_MS,
  firstAtMs = Date.now(),
  nowMs = Date.now(),
  threshold = SMART_DEBOUNCE_THRESHOLD,
  scoreFn = scoreMessageCompleteness,
  scorer = null,
} = {}) {
  const safeBase = Math.max(0, Number(baseDelayMs) || 0);
  const safeIncomplete = Math.max(safeBase, Number(incompleteDelayMs) || DEFAULT_SMART_INCOMPLETE_MS);
  const safeMaxWait = Math.max(safeBase, Number(maxWaitMs) || DEFAULT_SMART_MAX_WAIT_MS);
  const remainingCap = Math.max(0, (firstAtMs + safeMaxWait) - nowMs);
  const clampDelay = (ms) => Math.max(0, Math.min(ms, remainingCap));

  if (enabled === false) {
    return { delayMs: clampDelay(safeBase), reason: "disabled", score: null };
  }

  if (safeBase === 0) {
    return { delayMs: 0, reason: "zero_delay", score: null };
  }

  if (remainingCap <= 0) {
    return { delayMs: 0, reason: "max_wait_reached", score: null };
  }

  const cleanList = Array.isArray(plainTexts)
    ? plainTexts.map((t) => String(t || "").replace(/\s+/g, " ").trim()).filter(Boolean)
    : (texts || []).map((t) => stripMediaPlaceholders(t)).filter(Boolean);
  const cleanLatest = typeof latestPlainText === "string"
    ? latestPlainText.replace(/\s+/g, " ").trim()
    : stripMediaPlaceholders(latestText || cleanList[cleanList.length - 1] || "");

  // 1. Pure media/forward without caption -> wait for user's follow-up text
  if (hasMedia && !cleanLatest) {
    return { delayMs: clampDelay(safeIncomplete), reason: "awaiting_caption", score: null };
  }

  const combined = cleanList.join("\n").slice(-240) || cleanLatest;
  if (!combined) {
    return { delayMs: clampDelay(safeBase), reason: "empty_text", score: null };
  }

  // 2. Local debouncer-small ONNX completeness scoring (no language-rule bypasses)
  const scorerImpl = typeof scorer === "function"
    ? scorer
    : (typeof scoreFn === "function" ? scoreFn : scoreMessageCompleteness);
  let score = null;
  try {
    const rawScore = await scorerImpl(combined);
    score = typeof rawScore === "number" && Number.isFinite(rawScore) ? rawScore : null;
  } catch {
    score = null;
  }

  if (score === null) {
    return { delayMs: clampDelay(safeBase), reason: "model_unavailable", score: null };
  }

  if (score < threshold) {
    return {
      delayMs: clampDelay(safeIncomplete),
      reason: `incomplete(score=${score.toFixed(2)})`,
      score,
    };
  }

  return {
    delayMs: clampDelay(safeBase),
    reason: `complete(score=${score.toFixed(2)})`,
    score,
  };
}

export const computeSmartDebounceDelay = evaluateSmartDebounceDelay;
