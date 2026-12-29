import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_CHIME_KEYWORDS = "小哈, 哈哥, 哈锅, 哈士奇, 赛博哈, 尼古哈哈, 诛仙, 诛仙世界, 合欢, 法剑, 007, 灵汐, 泓镜, 一键宏, 人剑, 轮椅, 站撸, 自走, 打本, 开荒, 团本, 破案, 青蒜, 清算, 排骨, 搬砖, 吃龙肉, 国际服, 流放之路, POE, 火炬, 暗黑, DNF, 影之刃, 下棋, 万象棋, 王者, 云顶, 酒馆, 战棋, 搜哈, 梭哈, 竞猜, 抽卡, 氪金, 月卡, 战令, 挖宝, 手柄, FPS, LPL, OMG, 59E, Uzi, 污渍, 洗澡狗, 滔博, TES, BLG, 阿宾, TheShy, 马头, 德云色, T1, HLE, GEN, G2, 全华班, 抗韩, 罕见, 比赛, 世界赛, 巧乐兹, 露露, 杏仁露, 六个核桃, 可乐, 百事, 芬达, 尖叫, 果粒橙, 华莱士, 窜稀, 板面, 焖饭, 铁锅炖, 臭鳜鱼, 蚂蚱, 蚕蛹, 白斩鸡, 牛奶, 螃蟹, 梭子蟹, 生蚝, 牛排, 生食, 晚饭, 吃啥, 夜宵, 通宵, 熬夜, 困死, 好困, 腰疼, 感冒, 嗓子疼, 体检, 秦皇岛, 北戴河, 山海关, 河北, 满族, 营业部, 炒股, A股, 基金, 收盘, 跌停, 涨停, V50, 借钱, 二次元, 二刺猿, 蕾姆, 雷神, 霹雳, 布袋戏, 男娘, 伪娘, 揽佬, 中国人能飞";

export const DEFAULT_CONFIG = {
  paused: false,
  dryRun: true,
  ownerQQ: "",
  botQQ: "",
  botName: "Hepcat",
  botAliases: "",
  mimicUserQQ: "",
  mimicStyleEnabled: true,
  mimicYieldSeconds: 60,
  modelFamily: "gemini-helium",
  thinkingLevel: "low",
  agentBackend: "openai",
  openaiApiKey: "",
  openaiBaseUrl: "https://api.openai.com/v1",
  openaiModel: "gpt-4.1",
  openaiFastModel: "gpt-4.1-mini",
  openaiReasoningEffort: "medium",
  openaiWebSearchEnabled: true,
  openaiMaxOutputTokens: 1200,
  openaiBudgetUsd: 0,
  openaiBudgetUpdatedAt: 0,
  activePersona: "default",
  splitReplies: true,
  allowedGroups: [],
  allowAllGroups: false,
  allowPrivateNonOwner: false,
  groupDebounceMs: 3000,
  privateDebounceMs: 5000,
  smartDebounceEnabled: true,
  smartDebounceIncompleteMs: 15000,
  smartDebounceMaxWaitMs: 50000,
  requireMentionInGroup: true,
  groupChimeInProbability: 0,
  groupChimeCooldownMin: 10,
  groupChimeMaxPerHour: 4,
  groupChimeOverrides: {},
  groupFollowUpReplies: 0,
  ignoredBotIds: [],
  chimeKeywords: DEFAULT_CHIME_KEYWORDS,
  firstTurnRecentContextLines: 20,
  maxRecentContextLines: 5,
  maxGroupBatchItems: 6,
  maxMsgChars: 120,
  maxDirectMsgChars: 400,
  maxMemoriesPerTurn: 3,
  groupAdminEnabled: false,
  stickerSendProbability: 30,
  customStickerPriority: 100,
  stickerStealEnabled: true,
  stickerStealFromGroups: true,
  stickerStealFromPrivate: true,
  stickerAutoLabelEnabled: true,
  stickerStealMaxPerHour: 15,
  stickerMaxLibrary: 200,
  stickerStealMaxSide: 1024,
  stickerLabelBaseUrl: "http://127.0.0.1:3212/v1",
  stickerLabelModel: "deepseek-v4.1-flash",
  stickerLabelApiKey: "",
  proactiveEnabled: false,
  proactiveIntervalMin: 120,
  proactiveQuietStart: 23,
  proactiveQuietEnd: 8,
  snowlumaConfigDir: "",
  onebotHttpUrl: "",
  onebotHttpToken: "",
  onebotWsUrl: "",
  onebotWsToken: "",
  memoryDistillEnabled: true,
  memoryDistillMinMessages: 200,
  memoryDistillIntervalMin: 120,
  memoryDistillPresentOnly: false,
  memoryDistillDailyBatches: 30,
  memoryGroupImpressionEnabled: true,
  memoryShortTermEnabled: true,
  memoryShortTermHours: 2,
  memoryShortTermChars: 150,
  memoryGroupPublicEnabled: true,
  memoryTierGrowEnabled: true,
  assocEnabled: true,
  assocExtraSlots: 2,
  assocHops: 2,
  assocMinSim: 0.45,
  assocPerNode: 4,
  assocHopDecay: 0.65,
  crossSessionEnabled: true,
  crossSessionMaxChars: 400,
  crossSessionMaxHours: 24,
  memoryCompressEnabled: false,
  memoryCompressAfterDays: 14,
  memoryCrystallizeMinHitDays: 3,
  affinityEnabled: true,
  pokeCooldownSec: 10,
  groupWelcomeEnabled: true,
  welcomeCooldownSec: 5,
  morningWeatherCity: "北京",
  autoThinkingRouter: true,
  catWorkspaceMountDismissed: false,
};

export function getDataDir() {
  const fromEnv = (process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || process.env.HEPCAT_DATA_DIR || "").trim();
  if (fromEnv) {
    fs.mkdirSync(fromEnv, { recursive: true });
    return fromEnv;
  }
  const fallback = path.join(
    os.homedir(),
    ".gemini",
    "antigravity",
    "sidecar_data",
    "hepcat-bot",
    "gateway",
    "data",
  );
  fs.mkdirSync(fallback, { recursive: true });
  return fallback;
}

export function normalizeGroupChimeOverrides(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const gid = String(k || "").trim();
    if (!/^\d{5,15}$/.test(gid) || !v || typeof v !== "object" || Array.isArray(v)) continue;
    const entry = {};
    if (v.maxPerHour !== undefined && v.maxPerHour !== null && v.maxPerHour !== "") {
      const n = Number(v.maxPerHour);
      if (Number.isFinite(n)) entry.maxPerHour = Math.max(0, Math.min(60, Math.round(n)));
    }
    if (v.cooldownMin !== undefined && v.cooldownMin !== null && v.cooldownMin !== "") {
      const n = Number(v.cooldownMin);
      if (Number.isFinite(n)) entry.cooldownMin = Math.max(0, Math.min(120, Math.round(n)));
    }
    if (v.probability !== undefined && v.probability !== null && v.probability !== "") {
      const n = Number(v.probability);
      if (Number.isFinite(n)) entry.probability = Math.max(0, Math.min(100, Math.round(n)));
    }
    if (typeof v.requireInterestOrOwner === "boolean") {
      entry.requireInterestOrOwner = v.requireInterestOrOwner;
    }
    if (typeof v.chimeKeywordsOverride === "string") {
      const kw = v.chimeKeywordsOverride.trim().slice(0, 2000);
      if (kw) entry.chimeKeywordsOverride = kw;
    }
    if (v.coldSessionIdleMin !== undefined && v.coldSessionIdleMin !== null && v.coldSessionIdleMin !== "") {
      const n = Number(v.coldSessionIdleMin);
      if (Number.isFinite(n)) entry.coldSessionIdleMin = Math.max(5, Math.min(120, Math.round(n)));
    }
    if (v.followUpMaxReplies !== undefined && v.followUpMaxReplies !== null && v.followUpMaxReplies !== "") {
      const n = Number(v.followUpMaxReplies);
      if (Number.isFinite(n)) entry.followUpMaxReplies = Math.max(0, Math.min(10, Math.round(n)));
    }
    if (v.followUpWindowMs !== undefined && v.followUpWindowMs !== null && v.followUpWindowMs !== "") {
      const n = Number(v.followUpWindowMs);
      if (Number.isFinite(n)) entry.followUpWindowMs = Math.max(15_000, Math.min(600_000, Math.round(n)));
    }
    if (v.followUpSameSpeakerFastMs !== undefined && v.followUpSameSpeakerFastMs !== null && v.followUpSameSpeakerFastMs !== "") {
      const n = Number(v.followUpSameSpeakerFastMs);
      if (Number.isFinite(n)) entry.followUpSameSpeakerFastMs = Math.max(0, Math.min(120_000, Math.round(n)));
    }
    if (v.followUpSemanticMinSim !== undefined && v.followUpSemanticMinSim !== null && v.followUpSemanticMinSim !== "") {
      const n = Number(v.followUpSemanticMinSim);
      if (Number.isFinite(n)) entry.followUpSemanticMinSim = Math.max(0.2, Math.min(0.95, Math.round(n * 100) / 100));
    }
    if (typeof v.followUpSameSpeakerOnly === "boolean") {
      entry.followUpSameSpeakerOnly = v.followUpSameSpeakerOnly;
    }
    if (Object.keys(entry).length > 0) out[gid] = entry;
  }
  return out;
}

export const ACCOUNT_SCOPED_KEYS = [
  "allowedGroups",
  "allowAllGroups",
  "allowPrivateNonOwner",
  "requireMentionInGroup",
  "groupChimeInProbability",
  "groupChimeCooldownMin",
  "groupChimeMaxPerHour",
  "groupChimeOverrides",
  "groupFollowUpReplies",
  "groupAdminEnabled",
  "groupDebounceMs",
];

function pickAccountScoped(obj = {}) {
  const out = {};
  for (const k of ACCOUNT_SCOPED_KEYS) {
    if (k === "allowedGroups") {
      out[k] = Array.isArray(obj?.[k]) ? obj[k].map((g) => String(g).trim()).filter(Boolean) : [];
    } else if (k === "groupChimeOverrides") {
      out[k] = normalizeGroupChimeOverrides(obj?.[k]);
    } else if (obj && Object.prototype.hasOwnProperty.call(obj, k)) {
      out[k] = obj[k];
    } else {
      out[k] = DEFAULT_CONFIG[k];
    }
  }
  return out;
}

export function getAccountDataDir(cfg = loadConfig()) {
  const base = getDataDir();
  const qq = String(cfg?.botQQ || "").trim();
  if (qq && /^\d{5,15}$/.test(qq)) {
    const dir = path.join(base, "accounts", qq);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  return base;
}

export function getConfigPath() {
  return path.join(getDataDir(), "bot-config.json");
}

let configCache = { path: "", mtimeMs: -1, raw: null, merged: null };

function readRawConfigFile({ throwOnCorrupt = false } = {}) {
  const cfgPath = getConfigPath();
  if (!fs.existsSync(cfgPath)) return null;
  const raw = fs.readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, "").trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (err) {
    if (throwOnCorrupt) {
      throw new Error(`bot-config.json is corrupted (${err?.message || err}); refusing to overwrite.`);
    }
    if (configCache.path === cfgPath && configCache.raw) {
      return configCache.raw;
    }
    return {};
  }
}

export function loadConfig() {
  const cfgPath = getConfigPath();
  let mtimeMs = -1;
  try {
    mtimeMs = fs.existsSync(cfgPath) ? fs.statSync(cfgPath).mtimeMs : -1;
  } catch {}
  if (mtimeMs >= 0 && configCache.path === cfgPath && configCache.mtimeMs === mtimeMs && configCache.merged) {
    return configCache.merged;
  }
  let parsed = readRawConfigFile();
  if (parsed === null) {
    saveConfig(DEFAULT_CONFIG);
    parsed = {};
  }
  const activeQQ = String(parsed?.botQQ || "").trim();
  const accounts = parsed?.accounts && typeof parsed.accounts === "object" ? parsed.accounts : {};
  let accountOverlay = {};
  if (activeQQ && /^\d{5,15}$/.test(activeQQ)) {
    if (accounts[activeQQ] && typeof accounts[activeQQ] === "object") {
      accountOverlay = pickAccountScoped(accounts[activeQQ]);
    } else if (Object.keys(accounts).length > 0) {
      // Brand new account while other accounts already exist -> start clean
      accountOverlay = pickAccountScoped(DEFAULT_CONFIG);
    }
  }
  const merged = {
    ...DEFAULT_CONFIG,
    ...parsed,
    ...accountOverlay,
  };
  merged.allowedGroups = Array.isArray(merged.allowedGroups)
    ? merged.allowedGroups.map((g) => String(g).trim()).filter(Boolean)
    : [];
  merged.groupChimeOverrides = normalizeGroupChimeOverrides(merged.groupChimeOverrides);
  try {
    mtimeMs = fs.existsSync(cfgPath) ? fs.statSync(cfgPath).mtimeMs : -1;
  } catch {}
  configCache = { path: cfgPath, mtimeMs, raw: parsed, merged };
  return merged;
}

export function saveConfig(nextCfg) {
  const cfgPath = getConfigPath();
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  const prevRaw = readRawConfigFile({ throwOnCorrupt: true }) || {};
  const prevQQ = String(prevRaw?.botQQ || "").trim();
  const nextQQ = String(nextCfg?.botQQ ?? prevQQ).trim();
  const accounts = {
    ...(prevRaw?.accounts && typeof prevRaw.accounts === "object" ? prevRaw.accounts : {}),
    ...(nextCfg?.accounts && typeof nextCfg.accounts === "object" ? nextCfg.accounts : {}),
  };

  let effectiveNext = { ...DEFAULT_CONFIG, ...nextCfg, botQQ: nextQQ };

  if (nextQQ && /^\d{5,15}$/.test(nextQQ)) {
    if (prevQQ && prevQQ !== nextQQ && /^\d{5,15}$/.test(prevQQ) && !accounts[prevQQ]) {
      // Preserve previous account's scoped settings before switching away
      accounts[prevQQ] = pickAccountScoped(prevRaw);
    }
    if (prevQQ !== nextQQ) {
      // Switching to another account: restore its saved scoped settings or clean defaults
      const targetProfile = accounts[nextQQ] && typeof accounts[nextQQ] === "object"
        ? pickAccountScoped(accounts[nextQQ])
        : pickAccountScoped(DEFAULT_CONFIG);
      accounts[nextQQ] = targetProfile;
      effectiveNext = { ...effectiveNext, ...targetProfile, botQQ: nextQQ };
    } else {
      // Same account: update this account's scoped settings
      accounts[nextQQ] = pickAccountScoped(effectiveNext);
    }
  }

  const merged = {
    ...effectiveNext,
    accounts,
    allowedGroups: Array.isArray(effectiveNext.allowedGroups)
      ? effectiveNext.allowedGroups.map((g) => String(g).trim()).filter(Boolean)
      : [],
    groupChimeOverrides: normalizeGroupChimeOverrides(effectiveNext.groupChimeOverrides),
  };
  const tmpPath = `${cfgPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(merged, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, cfgPath);
  try { fs.chmodSync(cfgPath, 0o600); } catch {}
  try {
    configCache = { path: cfgPath, mtimeMs: fs.statSync(cfgPath).mtimeMs, raw: merged, merged };
  } catch {
    configCache = { path: "", mtimeMs: -1, raw: null, merged: null };
  }
  return merged;
}

export const MODEL_PLACEHOLDER_MAP = {
  "gemini-4-hydrogen": {
    low: "gemini-4-hydrogen-low",
    medium: "gemini-4-hydrogen-medium",
    high: "gemini-4-hydrogen-high",
    xhigh: "gemini-4-hydrogen-xhigh",
  },
  "gemini-helium": {
    low: "gemini-helium-low",
    medium: "gemini-helium-medium",
    high: "gemini-helium-high",
    xhigh: "gemini-helium-xhigh",
  },
  "gemini-4-carbon": {
    low: "gemini-4-carbon-low",
    medium: "gemini-4-carbon-medium",
    high: "gemini-4-carbon-high",
    xhigh: "gemini-4-carbon-high",
  },
  "gemini-4-neon": {
    low: "gemini-4-neon-low",
    medium: "gemini-4-neon-medium",
    high: "gemini-4-neon-high",
    xhigh: "gemini-4-neon-xhigh",
  },
  "claude-sonnet-5.5": {
    low: "claude-sonnet-5-5-low",
    medium: "claude-sonnet-5-5-medium",
    high: "claude-sonnet-5-5-high",
    xhigh: "claude-sonnet-5-5-high",
  },
  "claude-opus-5.5": {
    low: "claude-opus-5-5-low",
    medium: "claude-opus-5-5-medium",
    high: "claude-opus-5-5-high",
    xhigh: "claude-opus-5-5-high",
  },
};

const MODEL_FAMILY_ALIASES = {
  neon: "gemini-4-neon",
  "gemini-neon": "gemini-4-neon",
  g4n: "gemini-4-neon",
  hydrogen: "gemini-4-hydrogen",
  hydro: "gemini-4-hydrogen",
  g4h: "gemini-4-hydrogen",
  helium: "gemini-helium",
  "gemini-4-helium": "gemini-helium",
  he: "gemini-helium",
  g4he: "gemini-helium",
  carbon: "gemini-4-carbon",
  g4c: "gemini-4-carbon",
  opus: "claude-opus-5.5",
  "claude-opus": "claude-opus-5.5",
  sonnet: "claude-sonnet-5.5",
  "claude-sonnet": "claude-sonnet-5.5",
};

export const VALID_THINKING_LEVELS = Object.freeze(["low", "medium", "high", "xhigh"]);

export const VALID_OPENAI_EFFORTS = Object.freeze(["none", "low", "medium", "high", "xhigh", "max"]);

export const OPENAI_PRESET_MODELS = Object.freeze([
  "gpt-6.3-astra",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6-astra",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-luna",
  "gpt-5.6-terra",
  "gpt-5.5",
  "gpt-5.5-pro",
  "gpt-5.4",
  "gpt-5.4-mini",
  "gpt-5.4-nano",
  "gpt-5.4-pro",
  "gpt-5.2",
  "gpt-5.1",
  "gpt-4.1",
  "gpt-4.1-mini",
  "gpt-4o",
  "gpt-4o-mini",
]);

export const OPENAI_MODEL_ALIASES = Object.freeze({
  astra: "gpt-6.3-astra",
  "6.3-astra": "gpt-6.3-astra",
  "6.3": "gpt-6.3-astra",
  "6.2-astra": "gpt-6.2-astra",
  sol: "gpt-6.2-sol",
  "6.2-sol": "gpt-6.2-sol",
  "6.2": "gpt-6.2-sol",
  "6.1-sol": "gpt-6.1-sol",
  terra: "gpt-6.1-terra",
  "6.1-terra": "gpt-6.1-terra",
  "6.1": "gpt-6.1-terra",
  luna: "gpt-6-luna",
  "6-luna": "gpt-6-luna",
  "6-astra": "gpt-6-astra",
  "6-sol": "gpt-6-sol",
  "5.6-sol": "gpt-5.6-sol",
  "5.6-terra": "gpt-5.6-terra",
  "5.6-luna": "gpt-5.6-luna",
  "5.5": "gpt-5.5",
  "5.5-pro": "gpt-5.5-pro",
  "5.4": "gpt-5.4",
  "5.4-mini": "gpt-5.4-mini",
  "5.4-nano": "gpt-5.4-nano",
  "5.4-pro": "gpt-5.4-pro",
  "5.2": "gpt-5.2",
  "5.1": "gpt-5.1",
  "4.1": "gpt-4.1",
  "4.1-mini": "gpt-4.1-mini",
  "4o": "gpt-4o",
  "4o-mini": "gpt-4o-mini",
});

export function isValidThinkingLevel(raw) {
  return VALID_THINKING_LEVELS.includes(String(raw || "").trim().toLowerCase());
}

export function isValidOpenAiEffort(raw) {
  return VALID_OPENAI_EFFORTS.includes(String(raw || "").trim().toLowerCase());
}

export function normalizeOpenAiModelId(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const low = s.toLowerCase();
  if (OPENAI_MODEL_ALIASES[low]) return OPENAI_MODEL_ALIASES[low];
  const presetHit = OPENAI_PRESET_MODELS.find((m) => m.toLowerCase() === low);
  if (presetHit) return presetHit;
  // Reject legacy ACP/Gemini/Claude family names on the OpenAI backend
  if (/^(?:gemini-|claude-)/i.test(low) || MODEL_PLACEHOLDER_MAP[low] || MODEL_FAMILY_ALIASES[low]) {
    return "";
  }
  if (/^[a-z0-9][a-z0-9._:-]{1,63}$/i.test(s)) {
    return s;
  }
  return "";
}

export function resolveFastModelId(cfg = loadConfig()) {
  const mainModel = String(cfg?.openaiModel || process.env.OPENAI_MODEL || "gpt-4.1").trim() || "gpt-4.1";
  return String(cfg?.openaiFastModel || process.env.OPENAI_FAST_MODEL || "gpt-4.1-mini").trim() || mainModel;
}

export function isKnownModelFamily(raw) {
  const key = String(raw || "").trim().toLowerCase();
  if (!key) return false;
  if (MODEL_PLACEHOLDER_MAP[key] || MODEL_FAMILY_ALIASES[key]) return true;
  return Object.keys(MODEL_PLACEHOLDER_MAP).some((fullName) => fullName.includes(key));
}

export function normalizeModelFamily(raw) {
  const key = String(raw || "").trim().toLowerCase();
  if (!key) return "gemini-helium";
  if (MODEL_PLACEHOLDER_MAP[key]) return key;
  if (MODEL_FAMILY_ALIASES[key]) return MODEL_FAMILY_ALIASES[key];
  for (const fullName of Object.keys(MODEL_PLACEHOLDER_MAP)) {
    if (fullName.includes(key)) return fullName;
  }
  return key;
}

export function isOpenAiBackend(cfg = null) {
  const envMode = String(process.env.HEPCAT_BACKEND || "").trim().toLowerCase();
  if (envMode === "openai") return true;
  if (envMode === "acp" || envMode === "agentapi") return false;
  const cfgMode = String(cfg?.agentBackend || "").trim().toLowerCase();
  return cfgMode === "openai";
}

export function maskSecretPreview(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s.length <= 10) return s.slice(0, 2) + "..." + s.slice(-2);
  return s.slice(0, 6) + "..." + s.slice(-4);
}

export function resolveModelId(cfg = loadConfig()) {
  if (isOpenAiBackend(cfg)) {
    return String(cfg?.openaiModel || process.env.OPENAI_MODEL || "gpt-4.1").trim() || "gpt-4.1";
  }
  const family = normalizeModelFamily(cfg.modelFamily || "gemini-helium");
  const level = String(cfg.thinkingLevel || "low").trim().toLowerCase();
  const table = MODEL_PLACEHOLDER_MAP[family];
  if (table) {
    return table[level] || table.low || "gemini-helium-low";
  }
  return "gemini-helium-low";
}

function normalizeWsPath(p) {
  if (!p || p === "/") return "";
  return p.startsWith("/") ? p : `/${p}`;
}

export function normalizeSnowLumaConfigDir(rawDir) {
  const cleaned = String(rawDir || "").trim().replace(/^["']+|["']+$/g, "").replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  const base = path.basename(cleaned).toLowerCase();
  if (base === "config") return cleaned;
  const subConfig = path.join(cleaned, "config");
  if (fs.existsSync(subConfig) || fs.existsSync(path.join(cleaned, "index.mjs"))) {
    return subConfig;
  }
  return cleaned;
}

export function resolveOneBotConnection(cfg = loadConfig()) {
  let httpUrl = (cfg.onebotHttpUrl || "").trim().replace(/\/+$/, "");
  let httpToken = (cfg.onebotHttpToken || "").trim();
  let wsUrl = (cfg.onebotWsUrl || "").trim();
  let wsToken = (cfg.onebotWsToken || "").trim();
  const slConfigDir = normalizeSnowLumaConfigDir(cfg.snowlumaConfigDir);

  if ((!httpUrl || !wsUrl) && slConfigDir) {
    const candidateFiles = [];
    const botQQ = String(cfg.botQQ || "").trim();
    if (botQQ && /^\d{5,15}$/.test(botQQ)) {
      const dedicated = path.join(slConfigDir, `onebot_${botQQ}.json`);
      candidateFiles.push(dedicated);
      // Only fall back to base onebot.json if dedicated file doesn't exist; never hijack another QQ's config
      if (!fs.existsSync(dedicated)) {
        candidateFiles.push(path.join(slConfigDir, "onebot.json"));
      }
    } else {
      try {
        if (fs.existsSync(slConfigDir)) {
          for (const ent of fs.readdirSync(slConfigDir, { withFileTypes: true })) {
            if (ent.isFile() && /^onebot_\d+\.json$/.test(ent.name)) {
              candidateFiles.push(path.join(slConfigDir, ent.name));
            }
          }
        }
      } catch {}
      candidateFiles.push(path.join(slConfigDir, "onebot.json"));
    }

    for (const onebotJsonPath of candidateFiles) {
      try {
        if (!fs.existsSync(onebotJsonPath)) continue;
        const sl = JSON.parse(fs.readFileSync(onebotJsonPath, "utf8"));
        const httpSrv = sl?.networks?.httpServers?.[0];
        if (!httpUrl && httpSrv?.port) {
          const host = httpSrv.host || "127.0.0.1";
          const basePath = normalizeWsPath(httpSrv.path);
          httpUrl = `http://${host}:${httpSrv.port}${basePath}`;
          if (!httpToken && httpSrv.accessToken) {
            httpToken = String(httpSrv.accessToken);
          }
        }
        const wsSrv = sl?.networks?.wsServers?.[0];
        if (!wsUrl && wsSrv?.port) {
          const host = wsSrv.host || "127.0.0.1";
          const basePath = normalizeWsPath(wsSrv.path);
          wsUrl = `ws://${host}:${wsSrv.port}${basePath}`;
          if (!wsToken && wsSrv.accessToken) {
            wsToken = String(wsSrv.accessToken);
          }
        }
        if (httpUrl && wsUrl) break;
      } catch {
        // Try next candidate
      }
    }
  }

  return {
    httpUrl: httpUrl || "http://127.0.0.1:3000",
    httpToken,
    wsUrl: wsUrl || "ws://127.0.0.1:3001",
    wsToken,
  };
}

export function getBotWakeNames(cfg = {}) {
  const raw = [cfg?.botName || "", cfg?.botAliases || ""]
    .map((v) => (Array.isArray(v) ? v.join(",") : String(v || "")))
    .join(",");
  return [...new Set(raw.split(/[,，、|/\n]+/).map((x) => x.trim()).filter(Boolean))];
}

export function matchesBotWakeName(text, cfg = {}) {
  const hay = String(text || "").toLowerCase();
  if (!hay) return false;
  for (const name of getBotWakeNames(cfg)) {
    if (hay.includes(name.toLowerCase())) return true;
  }
  return false;
}
