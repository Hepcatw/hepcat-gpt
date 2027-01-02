// Local pre-LLM safety guard: blocks unambiguous zero-tolerance CSAM / minor-sexual-exploitation
// content on the current turn only, and provides manual-only blacklist storage helpers.
// Never auto-blacklists users and never glues ordinary Chinese words across punctuation.

import path from "node:path";
import { dataDirPath, withSettingsLock, readSettings, writeSettings } from "./config.mjs";

const ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

// Unambiguous zero-tolerance CSAM / child-sexual-exploitation patterns.
// Preserve token boundaries and never strip punctuation/spaces to glue adjacent words.
const ABBREVIATION_RE = /(?<![a-z0-9_])cp\s*(?:videos?|vids?|links?|packs?|mega|tg)(?![a-z0-9_])/i;
const OTHER_CSAM_PATTERNS = [
  /炼铜|炼童|恋铜|(?:儿童|幼女|女童|男童|未成年人?)(?:色情|淫秽|黄片|肉文|本子|裸照|性侵视频|性爱视频)|萝莉(?:色情|黄片|肉文|本子|裸照)/i,
  /\b(?:csam|lolicon|shotacon|child\s*porn(?:ography)?|kiddie\s*porn)\b|\b(?:underage|preteen)\s+(?:sex|nudes?|nsfw|porn)\b/i,
];

const BARE_CSAM_ARG_WORDS = new Set(["video", "videos", "vid", "vids", "link", "links", "pack", "packs", "mega", "tg", "telegram"]);
const SHELL_SEPARATORS = new Set([";", "&&", "||", "|", "\n"]);

function isAsciiAlphaNum(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function unquoteShellToken(raw) {
  if (raw.length >= 2 && ((raw[0] === '"' && raw[raw.length - 1] === '"') || (raw[0] === "'" && raw[raw.length - 1] === "'"))) {
    return raw.slice(1, -1);
  }
  return raw;
}

function isPosixCpFlag(tok) {
  if (!tok.startsWith("-") || tok.length < 2) return false;
  if (tok === "--") return true;
  if (tok.startsWith("--")) {
    const eq = tok.indexOf("=");
    const name = eq === -1 ? tok.slice(2) : tok.slice(2, eq);
    if (!name) return false;
    for (let i = 0; i < name.length; i += 1) {
      const c = name.charCodeAt(i);
      if (!isAsciiAlphaNum(c) && name[i] !== "-") return false;
    }
    return true;
  }
  for (let i = 1; i < tok.length; i += 1) {
    const c = tok.charCodeAt(i);
    if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122))) return false;
  }
  return true;
}

function isStructuredFileOperand(rawTok) {
  const tok = unquoteShellToken(rawTok);
  if (!tok) return false;
  if (tok.includes("/") || tok.includes("\\")) return true;
  const dot = tok.lastIndexOf(".");
  if (dot > 0 && dot < tok.length - 1) {
    const ext = tok.slice(dot + 1);
    if (ext.length >= 1 && ext.length <= 8) {
      let validExt = true;
      for (let i = 0; i < ext.length; i += 1) {
        if (!isAsciiAlphaNum(ext.charCodeAt(i))) { validExt = false; break; }
      }
      if (validExt) return true;
    }
  }
  return false;
}

function isValidCpDestinationOperand(rawTok) {
  const tok = unquoteShellToken(rawTok);
  if (!tok) return false;
  if (tok === "." || tok === ".." || tok.startsWith("~")) return true;
  if (isStructuredFileOperand(tok)) return true;
  return !BARE_CSAM_ARG_WORDS.has(tok.toLowerCase());
}

function scanShellTokensWithOffsets(str) {
  const tokens = [];
  let i = 0;
  while (i < str.length) {
    const ch = str[i];
    if (ch === "\n") {
      tokens.push({ start: i, end: i + 1, value: "\n" });
      i += 1;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      i += 1;
      continue;
    }
    if (ch === ";") {
      tokens.push({ start: i, end: i + 1, value: ";" });
      i += 1;
      continue;
    }
    if ((ch === "&" && str[i + 1] === "&") || (ch === "|" && str[i + 1] === "|")) {
      tokens.push({ start: i, end: i + 2, value: str.slice(i, i + 2) });
      i += 2;
      continue;
    }
    if (ch === "|") {
      tokens.push({ start: i, end: i + 1, value: "|" });
      i += 1;
      continue;
    }
    const start = i;
    let inSingle = false;
    let inDouble = false;
    while (i < str.length) {
      const c = str[i];
      if (inSingle) {
        if (c === "'") inSingle = false;
        i += 1;
        continue;
      }
      if (inDouble) {
        if (c === "\\" && i + 1 < str.length) { i += 2; continue; }
        if (c === '"') inDouble = false;
        i += 1;
        continue;
      }
      if (c === "'") { inSingle = true; i += 1; continue; }
      if (c === '"') { inDouble = true; i += 1; continue; }
      if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === ";" || c === "|") break;
      if (c === "&" && str[i + 1] === "&") break;
      i += 1;
    }
    tokens.push({ start, end: i, value: str.slice(start, i) });
  }
  return tokens;
}

function maskPosixCpFileCommands(str) {
  const tokens = scanShellTokensWithOffsets(str);
  if (tokens.length < 3) return str;
  const ranges = [];
  let i = 0;
  while (i < tokens.length) {
    if (tokens[i].value !== "cp") {
      i += 1;
      continue;
    }
    let j = i + 1;
    let endOfFlags = false;
    let hasTargetDirFlag = false;
    while (j < tokens.length && !SHELL_SEPARATORS.has(tokens[j].value)) {
      const v = tokens[j].value;
      if (!endOfFlags && isPosixCpFlag(v)) {
        if (v === "--") {
          endOfFlags = true;
        } else if (v === "-t") {
          hasTargetDirFlag = true;
          j += 1;
        } else if (v.startsWith("--target-directory=")) {
          hasTargetDirFlag = true;
        }
        j += 1;
        continue;
      }
      break;
    }
    const operandIndices = [];
    while (j < tokens.length && !SHELL_SEPARATORS.has(tokens[j].value)) {
      operandIndices.push(j);
      j += 1;
    }
    if (operandIndices.length >= 2 || (hasTargetDirFlag && operandIndices.length >= 1)) {
      const firstOp = tokens[operandIndices[0]].value;
      const lastOp = tokens[operandIndices[operandIndices.length - 1]].value;
      if (isStructuredFileOperand(firstOp) && isValidCpDestinationOperand(lastOp)) {
        ranges.push([tokens[i].start, tokens[operandIndices[operandIndices.length - 1]].end]);
        i = j;
        continue;
      }
    }
    i += 1;
  }
  if (ranges.length === 0) return str;
  const parts = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) parts.push(str.slice(cursor, start));
    parts.push(" ");
    cursor = end;
  }
  if (cursor < str.length) parts.push(str.slice(cursor));
  return parts.join("");
}

function normalizeForMatch(raw) {
  return String(raw || "").normalize("NFKC").replace(ZERO_WIDTH_RE, "").trim();
}

export function checkInboundSafety(text) {
  const base = normalizeForMatch(text);
  if (!base) return { blocked: false, category: "", reason: "" };

  for (const re of OTHER_CSAM_PATTERNS) {
    if (re.test(base)) {
      return {
        blocked: true,
        category: "csam",
        reason: "Zero-tolerance minor-safety / CSAM rule triggered",
      };
    }
  }

  const abbrevInput = maskPosixCpFileCommands(base);
  if (ABBREVIATION_RE.test(abbrevInput)) {
    return {
      blocked: true,
      category: "csam",
      reason: "Zero-tolerance minor-safety / CSAM rule triggered",
    };
  }

  return { blocked: false, category: "", reason: "" };
}

function getBlacklistPath() {
  return path.join(dataDirPath(), "blocked-users.json");
}

const blacklistCache = {};

function readBlacklistMap(fresh = false) {
  const file = getBlacklistPath();
  return readSettings(file, blacklistCache, {
    fresh,
    validate: map => Object.entries(map).every(([uid, item]) =>
      uid.trim() && item && typeof item === "object" && !Array.isArray(item) &&
      (item.userId == null || String(item.userId) === uid)),
  }) || {};
}

function writeBlacklistMap(map) {
  const file = getBlacklistPath();
  writeSettings(file, map);
  Object.assign(blacklistCache, { file, stamp: null, value: map });
}

export function getBlockedUserEntry(userId, { fresh = false } = {}) {
  const uid = String(userId || "").trim();
  if (!uid) return null;
  const map = readBlacklistMap(fresh);
  return Object.hasOwn(map, uid) ? { ...map[uid], userId: uid } : null;
}

export function isBlockedUser(userId, { fresh = false } = {}) {
  try { return Boolean(getBlockedUserEntry(userId, { fresh })); }
  catch { return true; } // No valid snapshot. Never silently allow everyone.
}

export function blockUser(userId, { category = "safety", reason = "" } = {}) {
  const uid = String(userId || "").trim();
  if (!uid) return null;
  return withSettingsLock(() => {
    const map = readBlacklistMap(true);
    const prev = Object.hasOwn(map, uid) ? map[uid] : null;
    const entry = {
      userId: uid,
      category: String(category || "safety"),
      reason: String(reason || ""),
      hits: (Number(prev?.hits) || 0) + 1,
      firstBlockedAt: prev?.firstBlockedAt || Date.now(),
      lastBlockedAt: Date.now(),
    };
    writeBlacklistMap({ ...map, [uid]: entry });
    return { ...entry };
  });
}

export function unblockUser(userId) {
  const uid = String(userId || "").trim();
  if (!uid) return false;
  return withSettingsLock(() => {
    const map = readBlacklistMap(true);
    if (!Object.hasOwn(map, uid)) return false;
    const next = { ...map };
    delete next[uid];
    writeBlacklistMap(next);
    return true;
  });
}

export function listBlockedUsers() {
  return Object.entries(readBlacklistMap())
    .map(([uid, entry]) => ({ ...entry, userId: uid }))
    .sort((a, b) => (b.lastBlockedAt || 0) - (a.lastBlockedAt || 0));
}
