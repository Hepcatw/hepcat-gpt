// Official OpenAI per-1M-token USD pricing table (input / cached / cacheWrite / output)
// plus Responses API web_search tool call pricing ($10 / 1,000 calls).
// Notes:
// - OpenAI Responses API output_tokens already includes reasoning_tokens.
// - GPT-6 / GPT-5.6 / GPT-5.5 / GPT-5.4 switch to long-context rates above 272k input tokens
//   (2x input/cached/cacheWrite, 1.5x output for the entire request).
// - GPT-6 / GPT-5.6 prompt caching bills cache writes at 1.25x base input (default 30m TTL).

export const WEB_SEARCH_COST_PER_CALL_USD = 0.01;

const LONG_CTX_272K = 272_000;

const PRICE_TABLE = [
  // Exact / longer prefixes first
  ["gpt-6.3-astra", { input: 8.00,  cached: 0.40,  cacheWrite: 10.00, output: 40.00,  longThreshold: LONG_CTX_272K }],
  ["gpt-6.2-astra", { input: 8.00,  cached: 0.40,  cacheWrite: 10.00, output: 40.00,  longThreshold: LONG_CTX_272K }],
  ["gpt-6-astra",   { input: 10.00, cached: 1.00,  cacheWrite: 12.50, output: 50.00,  longThreshold: LONG_CTX_272K }],
  ["gpt-6.2-sol",   { input: 2.00,  cached: 0.10,  cacheWrite: 2.50,  output: 10.00,  longThreshold: LONG_CTX_272K }],
  ["gpt-6.1-sol",   { input: 2.00,  cached: 0.10,  cacheWrite: 2.50,  output: 10.00,  longThreshold: LONG_CTX_272K }],
  ["gpt-6-sol",     { input: 2.00,  cached: 0.10,  cacheWrite: 2.50,  output: 10.00,  longThreshold: LONG_CTX_272K }],
  ["gpt-6.1-terra", { input: 1.00,  cached: 0.05,  cacheWrite: 1.25,  output: 5.00,   longThreshold: LONG_CTX_272K }],
  ["gpt-6-luna",    { input: 0.10,  cached: 0.01,  cacheWrite: 0.125, output: 0.50,   longThreshold: LONG_CTX_272K }],
  ["gpt-5.6-sol",   { input: 5.00,  cached: 0.50,  cacheWrite: 6.25,  output: 30.00,  longThreshold: LONG_CTX_272K }],
  ["gpt-5.6-terra", { input: 2.00,  cached: 0.25,  cacheWrite: 2.50,  output: 12.00,  longThreshold: LONG_CTX_272K }],
  ["gpt-5.6-luna",  { input: 0.20,  cached: 0.02,  cacheWrite: 0.25,  output: 1.20,   longThreshold: LONG_CTX_272K }],
  ["gpt-5.5-pro",   { input: 30.00, cached: 3.00,  output: 180.00 }],
  ["gpt-5.4-nano",  { input: 0.20,  cached: 0.02,  output: 1.25 }],
  ["gpt-5.4-mini",  { input: 0.75,  cached: 0.075, output: 4.50 }],
  ["gpt-5.4-pro",   { input: 30.00, cached: 3.00,  output: 180.00 }],
  ["gpt-5.2-pro",   { input: 21.00, cached: 2.10,  output: 168.00 }],
  ["gpt-5-mini",    { input: 0.25,  cached: 0.025, output: 2.00 }],
  ["gpt-4.1-nano",  { input: 0.10,  cached: 0.025, output: 0.40 }],
  ["gpt-4.1-mini",  { input: 0.40,  cached: 0.10,  output: 1.60 }],
  ["gpt-4o-mini",   { input: 0.15,  cached: 0.075, output: 0.60 }],
  ["gpt-5.5",       { input: 5.00,  cached: 0.50,  output: 30.00, longThreshold: LONG_CTX_272K }],
  ["gpt-5.4",       { input: 2.50,  cached: 0.25,  output: 15.00, longThreshold: LONG_CTX_272K }],
  ["gpt-5.2",       { input: 1.75,  cached: 0.175, output: 14.00 }],
  ["gpt-5.1",       { input: 1.25,  cached: 0.125, output: 10.00 }],
  ["gpt-5",         { input: 1.25,  cached: 0.125, output: 10.00 }],
  ["gpt-4.1",       { input: 2.00,  cached: 0.50,  output: 8.00 }],
  ["gpt-4o-mini-tts", { input: 0.60, cached: 0.60, output: 12.00 }],
  ["gpt-4o",        { input: 2.50,  cached: 1.25,  output: 10.00 }],
  ["gpt-image-2.6", { input: 5.00,  cached: 1.25,  output: 30.00 }],
  ["gpt-image-2.5", { input: 5.00,  cached: 1.25,  output: 30.00 }],
  ["gpt-image-2",   { input: 5.00,  cached: 1.25,  output: 30.00 }],
  ["gpt-image-1",   { input: 5.00,  cached: 1.25,  output: 40.00 }],
  ["tts-1-hd",      { input: 30.00, cached: 30.00, output: 0.00 }],
  ["tts-1",         { input: 15.00, cached: 15.00, output: 0.00 }],
];

const FALLBACK_PRICE = { input: 2.00, cached: 0.25, output: 10.00 };

export function lookupModelPricing(modelId) {
  const m = String(modelId || "").trim().toLowerCase();
  if (!m) return FALLBACK_PRICE;
  for (const [prefix, price] of PRICE_TABLE) {
    if (m === prefix || m.startsWith(`${prefix}-`)) {
      return price;
    }
  }
  if (m.includes("astra")) return { input: 8.00, cached: 0.40, cacheWrite: 10.00, output: 40.00, longThreshold: LONG_CTX_272K };
  if (m.includes("sol")) return { input: 2.00, cached: 0.10, cacheWrite: 2.50, output: 10.00, longThreshold: LONG_CTX_272K };
  if (m.includes("terra")) return { input: 1.00, cached: 0.05, cacheWrite: 1.25, output: 5.00, longThreshold: LONG_CTX_272K };
  if (m.includes("luna")) return { input: 0.10, cached: 0.01, cacheWrite: 0.125, output: 0.50, longThreshold: LONG_CTX_272K };
  if (m.includes("nano")) return { input: 0.20, cached: 0.02, output: 1.25 };
  if (m.includes("mini")) return { input: 0.50, cached: 0.05, output: 3.00 };
  if (m.includes("pro")) return { input: 25.00, cached: 2.50, output: 150.00 };
  return FALLBACK_PRICE;
}

export function estimateUsageCostUsd({
  model = "",
  inputTokens = 0,
  cachedReadTokens = 0,
  cachedWriteTokens = 0,
  outputTokens = 0,
  webSearchCalls = 0,
} = {}) {
  const p = lookupModelPricing(model);
  const inp = Math.max(0, Number(inputTokens) || 0);
  const cread = Math.max(0, Number(cachedReadTokens) || 0);
  const cwrite = Math.max(0, Number(cachedWriteTokens) || 0);
  const out = Math.max(0, Number(outputTokens) || 0);
  const wsCalls = Math.max(0, Number(webSearchCalls) || 0);
  const totalIn = inp + cread + cwrite;
  const isLong = Number(p.longThreshold) > 0 && totalIn > p.longThreshold;
  const inMult = isLong ? 2 : 1;
  const outMult = isLong ? 1.5 : 1;
  const writeRate = Number.isFinite(Number(p.cacheWrite)) ? Number(p.cacheWrite) : p.input;
  const tokenCost = (
    inp * p.input * inMult
    + cread * p.cached * inMult
    + cwrite * writeRate * inMult
    + out * p.output * outMult
  ) / 1_000_000;
  return tokenCost + wsCalls * WEB_SEARCH_COST_PER_CALL_USD;
}

export function formatUsd(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return "$0.00";
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  if (abs === 0) return "$0.00";
  if (abs < 0.01) return `${sign}$${abs.toFixed(4)}`;
  if (abs < 1) return `${sign}$${abs.toFixed(3)}`;
  return `${sign}$${abs.toFixed(2)}`;
}
