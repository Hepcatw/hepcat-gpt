#!/usr/bin/env node
// Antigravity PreToolUse safety guard for QQ bridge conversations.
// Follows the official Antigravity PreToolUse contract:
//   Input:  { conversationId, toolCall: { id, name, args }, ... }
//   Output: { decision: "allow" | "deny", reason?: string }
// Owner private chats get coding + phone control tools guarded by anti-brick rules;
// group and non-owner sessions stay sandboxed.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { botTempDir, dataDirPath } from "../shared/config.mjs";

const SIDECAR_DIR = path.join(os.homedir(), ".gemini", "antigravity", "sidecar_data", "hepcat-bot");
const DATA_DIRS = [...new Set([
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR,
  process.env.HEPCAT_DATA_DIR,
  path.join(os.homedir(), ".hepcat-bot", "data"),
  path.join(SIDECAR_DIR, "gateway", "data"),
].filter(Boolean).map(d => path.resolve(d)))];
const WORKSPACE_DIR = path.join(SIDECAR_DIR, "cat-workspace");
const MOUNT_VERIFIED_FILE = path.join(WORKSPACE_DIR, ".mount-verified");
function readPathKey(value) {
  const absolute = path.resolve(value).replace(/\\/g, "/");
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}
const WORKSPACE_DIR_NORM = readPathKey(WORKSPACE_DIR);
const MEDIA_DIR_NORMS = DATA_DIRS.map((d) => readPathKey(path.join(d, "media")));
const TEMP_MEDIA_DIR_NORM = readPathKey(path.join(botTempDir(), "hepcat-media"));

// Only a chat-mode server returns a projected, non-personal sticker list.
// No user-supplied name or chat key establishes access to social data.
const CHAT_READONLY_TOOLS = new Set(["qq_sticker_list"]);
const CHAT_SERVERS = new Set(["hepcat-chat","hepcat-bot_chat"]);
const CHAT_SERVER_RE = /^(?:hepcat-chat|hepcat-bot_chat)(?:_[0-9a-f]{6,16})?$/;
function isChatReadOnlyServer(server) {
  return CHAT_SERVERS.has(server) || CHAT_SERVER_RE.test(String(server || ""));
}
const MEMORY_READONLY_TOOLS = new Set([
  "memory_query_person",
  "memory_query_by_date",
  "memory_query_event",
  "memory_query_evidence",
]);
const MEMORY_READONLY_SERVERS = new Set(["hepcat-memory", "hepcat-bot_memory"]);
// Antigravity CLI deduplicates per-session HTTP MCP servers with an 8-hex suffix (e.g. hepcat-memory_0379199f).
const MEMORY_READONLY_SERVER_RE = /^(?:hepcat-memory|hepcat-bot_memory)(?:_[0-9a-f]{6,16})?$/;
function isMemoryReadOnlyServer(server) {
  return MEMORY_READONLY_SERVERS.has(server) || MEMORY_READONLY_SERVER_RE.test(String(server || ""));
}
const HEPCAT_SERVER_RE = /^(?:hepcat-bot_memory|hepcat-memory|hepcat-bot_chat|hepcat-chat|hepcat-bot_hepcat|hepcat)(?:_[0-9a-f]{6,16})?$/;
const DIRECT_HEPCAT_TOOL_RE = /^mcp(?:__|_)(?<server>(?:hepcat-bot_memory|hepcat-memory|hepcat-bot_chat|hepcat-chat|hepcat-bot_hepcat|hepcat)(?:_[0-9a-f]{6,16})?)(?:__|_)(?<tool>.+)$/;
const BLOCKED_QQ_TOOLS = new Set([
  "qq_chat_history", "qq_memory_search", "qq_profile_get", "qq_memory_list",
  "qq_memory_related", "qq_memory_recalls", "qq_memory_affinity",
  "qq_memory_save", "qq_memory_delete", "qq_memory_restore", "qq_memory_update", "qq_memory_promote",
  "qq_memory_supersede", "qq_memory_no_memory",
  "qq_memory_forget_person", "qq_memory_reset_person", "qq_memory_clear_logs",
  "qq_memory_relation_save", "qq_memory_relation_update", "qq_memory_relation_delete",
  "qq_memory_impression_save", "qq_memory_impression_delete",
  "qq_memory_distill_now", "qq_memory_sync_relations", "qq_memory_maintain", "qq_memory_compile_wiki",
  "qq_profile_save",
  "qq_persona_wall_overview", "qq_persona_wall_person", "qq_persona_wall_notes",
  "qq_persona_wall_save", "qq_persona_wall_delete", "qq_persona_wall_reset",
  "qq_mimic_evolve", "qq_mimic_card_evolve",
  "qq_sticker_save", "qq_sticker_delete", "qq_sticker_update", "qq_sticker_relabel_all",
  "qq_open_panel", "qq_get_status", "qq_group_list", "qq_token_usage",
  "qq_group_admin",
  "qq_config_update", "qq_openai_test",
  "qq_snowluma_status",
  "qq_snowluma_start",
  "qq_snowluma_stop",
  "qq_snowluma_autoconfig",
  "qq_persona_list",
  "qq_persona_save",
  "qq_persona_delete",
]);

const PROTECTED_WRITE_PREFIXES = [
  "/data/adb",
  "/system",
  "/system_ext",
  "/vendor",
  "/vendor_dlkm",
  "/product",
  "/odm",
  "/odm_dlkm",
  "/apex",
  "/bootstrap-apex",
  "/boot",
  "/metadata",
  "/linkerconfig",
  "/my_bigball",
  "/my_carrier",
  "/my_company",
  "/my_engineering",
  "/my_heytap",
  "/my_manifest",
  "/my_preload",
  "/my_product",
  "/my_region",
  "/my_stock",
  "/mnt/vendor",
  "/dev/block",
  "/dev/mtd",
];

function respond(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
  process.exit(0);
}

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { data += chunk; });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(""));
  });
}

function readSessionMap(fileName) {
  const merged = Object.create(null);
  const activeDirNorm = readPathKey(dataDirPath());
  for (const dir of DATA_DIRS) {
    const file = path.join(dir, fileName);
    if (!fs.existsSync(file)) continue;
    try {
      const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
      const map = JSON.parse(raw);
      if (!map || typeof map !== "object" || Array.isArray(map)) throw new Error("invalid scope file");
      Object.assign(merged, map);
    } catch {
      if (readPathKey(dir) === activeDirNorm) {
        throw new Error("Unreadable QQ scope file");
      }
      // Non-active legacy dir is corrupt -> skip so active bot is not bricked.
    }
  }
  return merged;
}

function isOwnerConversation(convId) {
  const stamp = Number(readSessionMap("owner-sessions.json")[String(convId)]);
  return Number.isFinite(stamp) && stamp > 0 && Date.now() - stamp < 7 * 86400_000;
}

function isRestrictedConversation(convId) {
  return Boolean(convId) && Boolean(readSessionMap("restricted-sessions.json")[String(convId)]);
}

function extractShortToolName(name) {
  const s = String(name || "");
  const m = DIRECT_HEPCAT_TOOL_RE.exec(s);
  if (m?.groups?.tool) return m.groups.tool;
  if (s.startsWith("qq_") || s.startsWith("hepcat_") || s.startsWith("memory_query_")) return s;
  return "";
}

function normalizePosix(raw) {
  const s = String(raw || "").trim().replace(/\\/g, "/");
  if (!s) return "";
  return path.posix.normalize(s).toLowerCase();
}

function resolvedPath(rawPath, cwd) {
  // Resolve existing ancestors before checking a new file. Never follow an
  // unresolved link or treat an unreadable parent as a trusted path.
  if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) throw new Error("missing path");
  const raw = rawPath.replace(/\\/g, "/");
  const base = fs.realpathSync(path.resolve(String(cwd || process.cwd())));
  let p = path.isAbsolute(raw) ? path.parse(raw).root : base;
  for (const part of raw.slice(path.parse(raw).root.length).split("/")) {
    if (!part || part === ".") continue;
    p = path.resolve(p, part);
    try { fs.lstatSync(p); } catch (err) {
      if (err.code === "ENOENT") continue;
      throw err;
    }
    p = fs.realpathSync(p);
  }
  return p;
}

function isProtectedWritePath(rawPath, cwd) {
  // Windows adds a drive prefix to absolute Android paths in local rehearsals.
  // Match the same system root in both environments.
  const p = normalizePosix(resolvedPath(rawPath, cwd)).replace(/^[a-z]:(?=\/)/,"");
  if (!p || p === "/") return "/";
  for (const prefix of PROTECTED_WRITE_PREFIXES) {
    if (p === prefix || p.startsWith(`${prefix}/`)) return prefix;
  }
  if (/^\/dev\/(mmcblk|sd[a-z]|nvme|loop|mtd)/.test(p)) return p;
  return "";
}

function splitShellStatements(raw) {
  const statements = [];
  let cur = "";
  let i = 0;
  let inSingle = false;
  let inDouble = false;
  let parenDepth = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (inSingle) {
      cur += ch;
      if (ch === "'") inSingle = false;
      i += 1;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && i + 1 < raw.length) {
        cur += ch + raw[i + 1];
        i += 2;
        continue;
      }
      cur += ch;
      if (ch === '"') inDouble = false;
      i += 1;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= raw.length) return { ok: false, statements: [raw] };
      if (raw[i + 1] === "\n") {
        cur += " ";
      } else {
        cur += ch + raw[i + 1];
      }
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      cur += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      cur += ch;
      i += 1;
      continue;
    }
    if (ch === "`") {
      cur += ch;
      i += 1;
      let closed = false;
      while (i < raw.length) {
        if (raw[i] === "\\" && i + 1 < raw.length) {
          cur += raw[i] + raw[i + 1];
          i += 2;
          continue;
        }
        cur += raw[i];
        if (raw[i] === "`") {
          closed = true;
          i += 1;
          break;
        }
        i += 1;
      }
      if (!closed) return { ok: false, statements: [raw] };
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      cur += ch;
      i += 1;
      continue;
    }
    if (ch === ")") {
      if (parenDepth <= 0) return { ok: false, statements: [raw] };
      parenDepth -= 1;
      cur += ch;
      i += 1;
      continue;
    }
    if (parenDepth === 0) {
      if ((ch === "&" && raw[i + 1] === "&") || (ch === "|" && raw[i + 1] === "|") || (ch === "|" && raw[i + 1] === "&")) {
        if (cur.trim()) statements.push(cur.trim());
        cur = "";
        i += 2;
        continue;
      }
      if (ch === ";" || ch === "\n" || ch === "|") {
        if (cur.trim()) statements.push(cur.trim());
        cur = "";
        i += 1;
        continue;
      }
      if (ch === "&") {
        const prev = i > 0 ? raw[i - 1] : "";
        const next = i + 1 < raw.length ? raw[i + 1] : "";
        if (prev !== ">" && prev !== "<" && next !== ">") {
          if (cur.trim()) statements.push(cur.trim());
          cur = "";
          i += 1;
          continue;
        }
      }
    }
    cur += ch;
    i += 1;
  }
  if (inSingle || inDouble || parenDepth !== 0) {
    return { ok: false, statements: [raw] };
  }
  if (cur.trim()) statements.push(cur.trim());
  return { ok: true, statements };
}

function matchLiteralProtectedPrefix(rawTarget) {
  const unquoted = String(rawTarget || "").trim().replace(/^(['"])([\s\S]*)\1$/, "$2").trim();
  if (!unquoted) return "";
  const norm = normalizePosix(unquoted).replace(/^[a-z]:(?=\/)/, "");
  if (!norm || norm === "/") return "/";
  for (const prefix of PROTECTED_WRITE_PREFIXES) {
    if (norm === prefix || norm.startsWith(`${prefix}/`)) return prefix;
  }
  if (/^\/dev\/(mmcblk|sd[a-z]|nvme|loop|mtd|block)/.test(norm)) return norm;
  return "";
}

function stripSafeOutputRedirections(stmt) {
  // Scan unquoted output redirections:
  // - If any output redirection explicitly targets a protected path, deny immediately (fail-closed).
  // - Only strip provably benign redirections (fd duplications like 2>&1 / 2>&-, /dev/null, /dev/stdout, /dev/stderr, or static /tmp/... without '..').
  // - Any ambiguous/dynamic redirection (e.g. $VAR, relative path, '..') stays intact so mutatingVerb '>>?' still triggers.
  let out = "";
  let i = 0;
  let inSingle = false;
  let inDouble = false;
  let parenDepth = 0;
  while (i < stmt.length) {
    const ch = stmt[i];
    if (inSingle) {
      out += ch;
      if (ch === "'") inSingle = false;
      i += 1;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && i + 1 < stmt.length) {
        out += ch + stmt[i + 1];
        i += 2;
        continue;
      }
      out += ch;
      if (ch === '"') inDouble = false;
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < stmt.length) {
      out += ch + stmt[i + 1];
      i += 2;
      continue;
    }
    if (ch === "'") { inSingle = true; out += ch; i += 1; continue; }
    if (ch === '"') { inDouble = true; out += ch; i += 1; continue; }
    if (ch === "`") {
      out += ch;
      i += 1;
      while (i < stmt.length) {
        if (stmt[i] === "\\" && i + 1 < stmt.length) { out += stmt[i] + stmt[i + 1]; i += 2; continue; }
        out += stmt[i];
        if (stmt[i] === "`") { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (ch === "(") { parenDepth += 1; out += ch; i += 1; continue; }
    if (ch === ")") { parenDepth = Math.max(0, parenDepth - 1); out += ch; i += 1; continue; }

    if (parenDepth === 0) {
      const tail = stmt.slice(i);
      const prev = i > 0 ? stmt[i - 1] : "";
      const opMatch = (!prev || /[\s;()]/.test(prev))
        ? tail.match(/^(?:[0-9]*(?:>>|>\||>&|<>|>)|&>>?)/)
        : (ch === ">" || (ch === "&" && stmt[i + 1] === ">") ? tail.match(/^(?:>>|>\||>&|>|&>>?)/) : null);
      if (opMatch) {
        const op = opMatch[0];
        let j = i + op.length;
        // Skip heredoc / here-string (handled by '<' branch)
        while (j < stmt.length && (stmt[j] === " " || stmt[j] === "\t")) j += 1;
        if (j >= stmt.length) {
          out += op;
          i += op.length;
          continue;
        }
        // Read target token respecting quotes
        let target = "";
        let tSingle = false;
        let tDouble = false;
        while (j < stmt.length) {
          const tc = stmt[j];
          if (tSingle) { target += tc; if (tc === "'") tSingle = false; j += 1; continue; }
          if (tDouble) {
            if (tc === "\\" && j + 1 < stmt.length) { target += tc + stmt[j + 1]; j += 2; continue; }
            target += tc; if (tc === '"') tDouble = false; j += 1; continue;
          }
          if (tc === "'") { tSingle = true; target += tc; j += 1; continue; }
          if (tc === '"') { tDouble = true; target += tc; j += 1; continue; }
          if (tc === "\\" && j + 1 < stmt.length) { target += tc + stmt[j + 1]; j += 2; continue; }
          if (/[\s;()<>|&]/.test(tc)) break;
          target += tc;
          j += 1;
        }
        if (!tSingle && !tDouble && target) {
          if (op.endsWith(">&") && /^(?:\d+|-)$/.test(target)) {
            out += " ";
            i = j;
            continue;
          }
          const hasDynamicChars = /[$`*?[\]~]/.test(target);
          if (!hasDynamicChars) {
            const hitProtected = matchLiteralProtectedPrefix(target);
            if (hitProtected && hitProtected !== "/") {
              return { blockedReason: `mutating/scripted access to protected path '${hitProtected}' is blocked by anti-brick guardrail.`, cleaned: stmt };
            }
            const unq = target.replace(/^(['"])([\s\S]*)\1$/, "$2").trim();
            if (unq === "/") {
              return { blockedReason: "mutating/scripted access to protected path '/' is blocked by anti-brick guardrail.", cleaned: stmt };
            }
            const isBenignSink = /^\/dev\/(?:null|stdout|stderr)$/i.test(unq)
              || (/^\/(?:tmp|var\/tmp)\/[a-z0-9._/-]+$/i.test(unq) && !unq.includes(".."));
            if (isBenignSink) {
              out += " ";
              i = j;
              continue;
            }
          }
        }
      }
    }
    out += ch;
    i += 1;
  }
  return { blockedReason: "", cleaned: out };
}

const CRITICAL_RM_EXACT_DIRS = new Set([
  "/", "/data", "/data/data", "/data/adb", "/data/local/dsh",
  "/sdcard", "/system", "/vendor", "/product", "/opt", "/root", "/etc", "/usr", "/var",
]);
const CRITICAL_RM_SUBTREE_PREFIXES = [
  "/data/adb", "/data/data", "/data/local/dsh", "/system", "/vendor", "/product",
];
const SHELL_WRAPPERS = new Set(["sudo", "env", "command", "nohup", "nice", "ionice", "time", "exec"]);
const READONLY_SHELL_COMMANDS = new Set([
  "cat", "head", "tail", "less", "more", "ls", "ll", "stat", "file", "wc", "cut", "sort", "uniq",
  "tr", "diff", "cmp", "md5sum", "sha256sum", "sha1sum", "readlink", "realpath", "basename", "dirname",
  "echo", "printf", "test", "[", "grep", "egrep", "fgrep", "rg", "strings", "hexdump", "od", "xxd",
  "getprop", "id", "whoami", "pwd", "uname", "df", "du", "free", "ps", "top", "uptime", "date",
]);

function tokenizeShellWords(stmt) {
  const words = [];
  let i = 0;
  while (i < stmt.length) {
    while (i < stmt.length && (stmt[i] === " " || stmt[i] === "\t" || stmt[i] === "\r" || stmt[i] === "\n")) i += 1;
    if (i >= stmt.length) break;
    let cur = "";
    let inSingle = false;
    let inDouble = false;
    while (i < stmt.length) {
      const ch = stmt[i];
      if (inSingle) {
        if (ch === "'") { inSingle = false; i += 1; continue; }
        cur += ch;
        i += 1;
        continue;
      }
      if (inDouble) {
        if (ch === "\\" && i + 1 < stmt.length) {
          cur += stmt[i + 1];
          i += 2;
          continue;
        }
        if (ch === '"') { inDouble = false; i += 1; continue; }
        cur += ch;
        i += 1;
        continue;
      }
      if (ch === "'") { inSingle = true; i += 1; continue; }
      if (ch === '"') { inDouble = true; i += 1; continue; }
      if (ch === "\\" && i + 1 < stmt.length) {
        cur += stmt[i + 1];
        i += 2;
        continue;
      }
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") break;
      cur += ch;
      i += 1;
    }
    words.push(cur);
  }
  return words;
}

function stripSafeQuotedLiterals(stmt) {
  let out = "";
  let i = 0;
  while (i < stmt.length) {
    const ch = stmt[i];
    if (ch === "\\") {
      if (i + 1 < stmt.length) {
        out += ch + stmt[i + 1];
        i += 2;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "'") {
      const end = stmt.indexOf("'", i + 1);
      if (end === -1) return stmt;
      out += " ";
      i = end + 1;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let hasSub = false;
      let closed = false;
      while (j < stmt.length) {
        if (stmt[j] === "\\" && j + 1 < stmt.length) { j += 2; continue; }
        if (stmt[j] === "`" || (stmt[j] === "$" && stmt[j + 1] === "(")) hasSub = true;
        if (stmt[j] === '"') { closed = true; j += 1; break; }
        j += 1;
      }
      if (!closed) return stmt;
      out += hasSub ? stmt.slice(i, j) : " ";
      i = j;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function normalizeProtectedRmTarget(raw) {
  let s = String(raw || "").trim();
  while (s.length >= 2 && ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'"))) {
    s = s.slice(1, -1).trim();
  }
  if (!s) return "";
  s = s.replaceAll("\\", "/");
  while (s.includes("//")) s = s.replaceAll("//", "/");
  if (s.length >= 2 && ((s[0] >= "a" && s[0] <= "z") || (s[0] >= "A" && s[0] <= "Z")) && s[1] === ":" && s[2] === "/") {
    s = s.slice(2);
  }
  while (s.endsWith("/*") || s.endsWith("/**")) {
    s = s.endsWith("/**") ? s.slice(0, -3) : s.slice(0, -2);
    if (!s) s = "/";
  }
  while (s.length > 1 && s.endsWith("/")) {
    s = s.slice(0, -1);
  }
  return s.toLowerCase();
}

function extractCommandHead(words) {
  let idx = 0;
  while (idx < words.length) {
    const w = words[idx];
    const eq = w.indexOf("=");
    if (eq > 0 && !w.startsWith("-") && !w.includes("/")) {
      idx += 1;
      continue;
    }
    const base = w.includes("/") ? w.slice(w.lastIndexOf("/") + 1).toLowerCase() : w.toLowerCase();
    if (SHELL_WRAPPERS.has(base)) {
      idx += 1;
      while (idx < words.length && words[idx].startsWith("-")) idx += 1;
      continue;
    }
    return { base, idx };
  }
  return { base: "", idx: words.length };
}

function checkDestructiveRm(stmt) {
  const words = tokenizeShellWords(stmt);
  if (words.length < 2) return "";
  let { base, idx } = extractCommandHead(words);
  if (base === "busybox" && idx + 1 < words.length) {
    idx += 1;
    base = words[idx].toLowerCase();
  }
  if (base !== "rm") return "";
  let hasRecursiveOrForce = false;
  let endFlags = false;
  const targets = [];
  for (let i = idx + 1; i < words.length; i += 1) {
    const w = words[i];
    if (!endFlags && w === "--") {
      endFlags = true;
      continue;
    }
    if (!endFlags && w.startsWith("-") && w.length > 1) {
      if (w === "--recursive" || w === "--force") {
        hasRecursiveOrForce = true;
      } else if (!w.startsWith("--")) {
        for (let k = 1; k < w.length; k += 1) {
          if (w[k] === "r" || w[k] === "R" || w[k] === "f") {
            hasRecursiveOrForce = true;
            break;
          }
        }
      }
      continue;
    }
    targets.push(w);
  }
  if (!hasRecursiveOrForce || targets.length === 0) return "";
  for (const rawTarget of targets) {
    const norm = normalizeProtectedRmTarget(rawTarget);
    if (!norm) continue;
    if (CRITICAL_RM_EXACT_DIRS.has(norm)) {
      return "destructive recursive delete on root or critical directory is blocked.";
    }
    for (const prefix of CRITICAL_RM_SUBTREE_PREFIXES) {
      if (norm === prefix || norm.startsWith(`${prefix}/`)) {
        return "destructive recursive delete on root or critical directory is blocked.";
      }
    }
  }
  return "";
}

function isProvablyReadOnlyCommand(stmt, unquotedStmt) {
  if (unquotedStmt.includes(">") || unquotedStmt.includes("<<<") || unquotedStmt.includes("$(") || unquotedStmt.includes("`")) {
    return false;
  }
  const words = tokenizeShellWords(stmt);
  if (words.length === 0) return true;
  const { base, idx } = extractCommandHead(words);
  if (!base) return false;
  if (READONLY_SHELL_COMMANDS.has(base)) return true;
  if (base === "sed") {
    for (let i = idx + 1; i < words.length; i += 1) {
      const w = words[i];
      if (w === "--") break;
      if (w === "--in-place" || w.startsWith("--in-place=")) return false;
      if (w.startsWith("-") && !w.startsWith("--") && w.includes("i")) return false;
    }
    return true;
  }
  if (base === "awk" || base === "gawk" || base === "mawk") {
    const lowerStmt = stmt.toLowerCase();
    if (lowerStmt.includes("system(") || lowerStmt.includes("system (") || lowerStmt.includes("getline")) {
      return false;
    }
    return true;
  }
  return false;
}

function checkSingleSubcommandAntiBrick(subCmd, { allowRedirStrip = true } = {}) {
  const redirRes = allowRedirStrip
    ? stripSafeOutputRedirections(subCmd)
    : { blockedReason: "", cleaned: subCmd };
  if (redirRes.blockedReason) return redirRes.blockedReason;

  const compact = redirRes.cleaned.replace(/\\(.)/g, "$1").replace(/\s+/g, " ").trim();
  if (!compact) return "";
  const lower = compact.toLowerCase();

  const rmReason = checkDestructiveRm(redirRes.cleaned);
  if (rmReason) return rmReason;

  const hardRules = [
    { re: /\bdd\b.*\bof\s*=/i, reason: "dd with of= is blocked by anti-brick guardrail." },
    { re: /\b(mkfs(\.\w+)?|mke2fs|wipefs|fdisk|gdisk|sgdisk|parted|sfdisk|blkdiscard|flash_image|fastboot)\b/i, reason: "disk/partition formatting or flashing command is blocked." },
    { re: /\/dev\/(block|mtd|mmcblk|nvme|sd[a-z])/i, reason: "direct access to block/flash devices is blocked." },
    { re: /\bmount\b.*\bremount\b.*\brw\b/i, reason: "remounting read-only partitions rw is blocked." },
    { re: /\bsetenforce\s+0\b/i, reason: "disabling SELinux is blocked." },
    { re: /\breboot\s+(bootloader|recovery|edl|fastboot)\b/i, reason: "rebooting into bootloader/recovery/edl is blocked." },
  ];
  for (const r of hardRules) {
    if (r.re.test(compact)) return r.reason;
  }

  const unquoted = stripSafeQuotedLiterals(redirRes.cleaned);
  if (allowRedirStrip && isProvablyReadOnlyCommand(redirRes.cleaned, unquoted)) {
    return "";
  }
  const unquotedLower = unquoted.replace(/\\(.)/g, "$1").replace(/\s+/g, " ").trim().toLowerCase();
  const mutatingVerb = /\b(rm|rmdir|mv|cp|install|chmod|chown|chgrp|ln|truncate|unlink|shred|sed\s+-i|tee|touch|mkdir|dd|mkfs|python|python3|node|perl|ruby|busybox)\b|>>?|<<</i;
  for (const prefix of PROTECTED_WRITE_PREFIXES) {
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pathRe = new RegExp(`(^|[\\s"'=;()])${escaped}([/\\s"'*;)]|$)`, "i");
    if (pathRe.test(lower) && mutatingVerb.test(unquotedLower)) {
      return `mutating/scripted access to protected path '${prefix}' is blocked by anti-brick guardrail.`;
    }
  }
  return "";
}

function checkCommandAntiBrick(cmd) {
  const raw = String(cmd || "");
  if (!raw.trim()) return "";
  const wholeCompact = raw.replace(/\\(.)/g, "$1").replace(/\s+/g, " ").trim();
  if (/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(wholeCompact)) {
    return "fork bomb pattern is blocked.";
  }

  const parsed = splitShellStatements(raw);
  if (!parsed.ok) {
    // Malformed / unclosed quotes or subshells fail closed on the entire raw command string.
    return checkSingleSubcommandAntiBrick(raw, { allowRedirStrip: false });
  }
  for (const stmt of parsed.statements) {
    const reason = checkSingleSubcommandAntiBrick(stmt, { allowRedirStrip: true });
    if (reason) return reason;
  }
  return "";
}

function readOnlyChatCall(name, args, server) {
  return (isChatReadOnlyServer(server) && CHAT_READONLY_TOOLS.has(name))
    || (isMemoryReadOnlyServer(server) && MEMORY_READONLY_TOOLS.has(name));
}

function directChatServer(name) {
  const server = DIRECT_HEPCAT_TOOL_RE.exec(String(name || ""))?.groups?.server || "";
  return (isChatReadOnlyServer(server) || isMemoryReadOnlyServer(server)) ? server : undefined;
}

// Canonical methods are the same for a directly named tool and lazy dispatch.
function agyFastMethod(name) {
  return /^(?:mcp_agy-fast_)?(?:fast_)?(batch_search|quick_outline|read_slices|run_checks|apply_edits)$/.exec(name)?.[1] || "";
}

function argumentObject(raw) {
  const value = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid arguments");
  return value;
}

function argumentList(raw, max) {
  const items = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!Array.isArray(items) || !items.length || items.length > max) throw new Error("Invalid batch");
  return items;
}

function agyPath(raw, base) {
  if (typeof raw !== "string" || !raw.trim() || raw.includes("\0")) throw new Error("Invalid path");
  const value = raw.trim();
  const expanded = value === "~" ? os.homedir() :
    /^~[\\/]/.test(value) ? path.join(os.homedir(), value.slice(2)) : value;
  // Match the server's lexical resolution, then check existing real ancestors.
  return path.resolve(base, expanded);
}

function agyDirectory(raw, base) {
  if (raw != null && typeof raw !== "string") throw new Error("Invalid working directory");
  const dir = agyPath(raw?.trim() || ".", base);
  if (isProtectedWritePath(dir, process.cwd())) throw new Error("Protected working directory");
  return dir;
}

function checkAgyCommand(raw, base, isBatch) {
  let spec = raw;
  if (typeof raw === "string") {
    // run_checks decodes JSON command objects inside its command array.
    // verify treats every string as shell text. Avoid interpreting JSON two ways.
    if (raw.trimStart().startsWith("{")) {
      if (!isBatch) return "Use a verify object or an explicit command.";
      spec = argumentObject(raw);
    } else {
      spec = { command: raw };
    }
  }
  if (!spec || typeof spec !== "object" || Array.isArray(spec)
      || typeof spec.command !== "string" || !spec.command.trim() || spec.command.includes("\0")) {
    return "Explicit check command required.";
  }
  if (spec.cwd != null) agyDirectory(spec.cwd, base);
  return checkCommandAntiBrick(spec.command);
}

function checkAgyWrite(method, args, base) {
  const dir = agyDirectory(args.cwd, base);
  if (method === "run_checks") {
    for (const item of argumentList(args.commands, 12)) {
      const reason = checkAgyCommand(item, dir, true);
      if (reason) return reason;
    }
    return "";
  }
  if (method !== "apply_edits") return "Unknown agy-fast write operation.";
  for (const edit of argumentList(args.edits, 50)) {
    if (!edit || typeof edit !== "object" || Array.isArray(edit)) return "Invalid edit entry.";
    const target = Object.hasOwn(edit, "path") ? edit.path : edit.file_path;
    // 0.4.1 uses the top-level cwd for every file. A legacy per-entry cwd
    // may add a second check, but can never replace the effective path.
    const bases = edit.cwd == null ? [dir] : [dir, agyDirectory(edit.cwd, dir)];
    for (const root of bases) {
      const hit = isProtectedWritePath(agyPath(target, root), process.cwd());
      if (hit) return "Writing to a protected path is blocked by anti-brick guardrail.";
    }
  }
  return args.verify == null ? "" : checkAgyCommand(args.verify, dir, false);
}

function wrappedMcpCall(input) {
  const identity = (keys) => {
    const fields = keys.filter(k => Object.hasOwn(input, k));
    if (fields.length !== 1 || typeof input[fields[0]] !== "string") throw new Error("Invalid MCP identity");
    return input[fields[0]].trim();
  };
  const server = identity(["ServerName", "serverName", "server_name"]);
  const name = identity(["ToolName", "toolName", "tool_name"]);
  if (!name || !server || name === "call_mcp_tool") throw new Error("Invalid MCP wrapper");
  const fields = ["Arguments", "arguments", "ToolArguments", "toolArguments", "tool_arguments", "args", "input"]
    .filter(k => Object.hasOwn(input, k));
  if (fields.length > 1) throw new Error("Ambiguous MCP arguments");
  let args = fields.length ? input[fields[0]] : {};
  if (typeof args === "string") args = JSON.parse(args);
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Expected MCP arguments");
  const chat = HEPCAT_SERVER_RE.test(server);
  return { server, chat, name, args };
}

// The caller must authenticate the session separately. Any decode or
// filesystem failure denies the operation before forwarding to the MCP.
function checkAntiBrickGuard(toolName, toolArgs, trustedOwner = false, baseDir = process.cwd()) {
  try {
    if (typeof toolName !== "string" || !toolName.trim()) return "Invalid tool name.";
    return validateToolOperation(toolName.trim(), argumentObject(toolArgs), trustedOwner === true, baseDir);
  } catch {
    return "Invalid tool parameters or unsafe working directory.";
  }
}

function validateToolOperation(name, toolArgs, trustedOwner, baseDir) {
  const cwd = toolArgs.cwd || toolArgs.Cwd || toolArgs.WorkingDirectory || toolArgs.working_directory || baseDir;
  if (name === "call_mcp_tool") {
    const call = wrappedMcpCall(toolArgs);
    if (call.chat) {
      if (readOnlyChatCall(call.name, call.args, call.server)) return "";
      if (trustedOwner && isChatReadOnlyServer(call.server) && !BLOCKED_QQ_TOOLS.has(call.name)) return "";
      return "Unscoped QQ tool.";
    }
    const inner = call.name;
    if (call.server === "agy-fast" || agyFastMethod(inner)) {
      if (!trustedOwner || call.server !== "agy-fast" || !agyFastMethod(inner)) return "Unapproved agy-fast operation.";
      const dispatchDir = toolArgs.cwd == null ? baseDir : agyPath(toolArgs.cwd, baseDir);
      return checkAntiBrickGuard(inner, call.args, true, dispatchDir);
    }
    if (!["run_command", "bash", "sh", "write_file", "write_to_file", "edit_file", "replace_file_content",
          "multi_replace_file_content", "delete_file", "remove_file", "move_file", "read_file", "view_file", "search_web"].includes(inner)) {
      return "MCP operation has no approved safety policy.";
    }
    const innerDir = call.args.cwd || call.args.Cwd || call.args.WorkingDirectory || call.args.working_directory;
    return checkAntiBrickGuard(inner, { ...call.args, cwd: innerDir ? path.resolve(cwd, innerDir) : cwd });
  }
  const method = agyFastMethod(name);
  if (method) {
    if (!trustedOwner) return "Owner session required for agy-fast.";
    if (method === "batch_search" || method === "quick_outline" || method === "read_slices") return "";
    return checkAgyWrite(method, toolArgs, baseDir);
  }
  if (/^(?:mcp_+agy-fast(?:_|$)|fast_)/.test(name)) return "Unknown agy-fast tool.";
  if (name === "run_command" || name === "bash" || name === "sh") {
    const cmd = toolArgs?.CommandLine || toolArgs?.command || toolArgs?.cmd || "";
    if (typeof cmd !== "string" || !cmd.trim()) return "Explicit command required.";
    const cwdHit = isProtectedWritePath(cwd, baseDir);
    if (cwdHit) return `running command in protected directory '${cwdHit}' is blocked by anti-brick guardrail.`;
    return checkCommandAntiBrick(cmd);
  }
  if (
    name === "write_file" ||
    name === "write_to_file" ||
    name === "edit_file" ||
    name === "replace_file_content" ||
    name === "multi_replace_file_content" ||
    name === "delete_file" ||
    name === "remove_file" ||
    name === "move_file"
  ) {
    const candidates = [
      toolArgs?.Path, toolArgs?.path, toolArgs?.TargetFile, toolArgs?.AbsolutePath, toolArgs?.file_path,
      ...(name === "move_file" ? [toolArgs?.source, toolArgs?.destination, toolArgs?.from, toolArgs?.to, toolArgs?.SourcePath, toolArgs?.DestinationPath] : []),
    ].filter((v) => v !== undefined && v !== null && String(v).trim() !== "");
    if (candidates.length === 0) {
      const hit = isProtectedWritePath("", cwd);
      if (hit) return `writing to protected path '${hit}' is blocked by anti-brick guardrail.`;
    }
    for (const p of candidates) {
      const hit = isProtectedWritePath(p, cwd);
      if (hit) return `writing to protected path '${hit}' is blocked by anti-brick guardrail.`;
    }
  }
  return "";
}

function isAllowedInRestrictedSession(toolName, toolArgs) {
  const name = String(toolName || "").trim();
  if (name === "search_web") return true;

  if (name === "call_mcp_tool") {
    const call = wrappedMcpCall(toolArgs);
    return call.chat && readOnlyChatCall(call.name, call.args, call.server);
  }

  const shortName = extractShortToolName(name);
  if (shortName) {
    return readOnlyChatCall(shortName, toolArgs, directChatServer(name));
  }

  if (name === "read_file" || name === "view_file") {
    const rawPath = String(toolArgs?.Path || toolArgs?.path || toolArgs?.AbsolutePath || "").trim();
    if (!rawPath) return false;
    const p = readPathKey(resolvedPath(rawPath, toolArgs.cwd || toolArgs.Cwd));
    // Never allow restricted sessions to read credentials or session scope maps even via symlink/subdir.
    const baseName = p.split("/").pop() || "";
    if (["cookies.json", "biliup-cookies.json", "web-panel.token", "bot-config.json", "owner-sessions.json", "restricted-sessions.json"].includes(baseName)) {
      return false;
    }
    const mcp = readPathKey(path.join(os.homedir(), ".gemini", "antigravity", "mcp"));
    if (p.startsWith(mcp + "/hepcat-bot_hepcat/") || p.startsWith(mcp + "/hepcat/")) {
      return true;
    }
    if (MEDIA_DIR_NORMS.some((m) => p.startsWith(`${m}/`)) || p.startsWith(`${TEMP_MEDIA_DIR_NORM}/`)) {
      return true;
    }
    if (p === WORKSPACE_DIR_NORM || p.startsWith(`${WORKSPACE_DIR_NORM}/`)) {
      return true;
    }
    return false;
  }

  return false;
}

let sessionBase;
let convId = "";
let toolName = "";
let toolArgs = {};
const invokedAsHook = import.meta.main ?? (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url);
if (invokedAsHook) try {
  // Record once that cat-workspace/.agents/hooks.json is actively loaded by Antigravity.
  try {
    if (!fs.existsSync(MOUNT_VERIFIED_FILE)) {
      fs.mkdirSync(path.dirname(MOUNT_VERIFIED_FILE), { recursive: true });
      fs.writeFileSync(MOUNT_VERIFIED_FILE, `${new Date().toISOString()}\n`, "utf8");
    }
  } catch {}
  const raw = await readStdin();
  let payload = null;
  try {
    payload = raw.trim() ? JSON.parse(raw) : null;
  } catch {
    payload = null;
  }

  convId = payload?.conversationId || payload?.conversation_id || payload?.session_id || "";
  toolName = payload?.toolCall?.name || payload?.tool_name || payload?.toolName || "";
  toolArgs = argumentObject(payload?.toolCall?.args ?? payload?.tool_input ?? payload?.toolInput ?? {});
  if (typeof convId !== "string" || !convId.trim() || typeof toolName !== "string" || !toolName.trim()
      || !toolArgs || typeof toolArgs !== "object" || Array.isArray(toolArgs)) {
    respond({ decision: "deny", reason: "Invalid QQ tool request." });
  }
  sessionBase = payload.cwd || payload.workingDirectory || process.cwd();
  if (typeof sessionBase !== "string" || (toolArgs.cwd != null && typeof toolArgs.cwd !== "string"))
    respond({ decision: "deny", reason: "Invalid tool working directory." });
  if (!toolArgs.cwd && !toolArgs.Cwd && !agyFastMethod(toolName) && toolName !== "call_mcp_tool")
    toolArgs = { ...toolArgs, cwd: sessionBase };

  // Check restricted scope FIRST so a stale owner entry in another data dir can never escalate privileges.
  if (isRestrictedConversation(convId)) {
    if (isAllowedInRestrictedSession(toolName, toolArgs)) {
      const restrictedBrickReason = checkAntiBrickGuard(toolName, toolArgs);
      if (restrictedBrickReason) {
        respond({
          decision: "deny",
          reason: `Anti-brick guardrail blocked '${toolName}': ${restrictedBrickReason}`,
        });
      }
      respond({ decision: "allow" });
    }
    respond({
      decision: "deny",
      reason: `Blocked '${toolName}' in non-owner QQ bridge session (${convId}).`,
    });
  }

  if (isOwnerConversation(convId)) {
    const wrappedTool = String(toolArgs?.ToolName || toolArgs?.toolName || toolArgs?.tool_name || "").trim();
    const shortName = extractShortToolName(toolName) || String(toolName || "").trim();
    if (BLOCKED_QQ_TOOLS.has(shortName) || (wrappedTool && BLOCKED_QQ_TOOLS.has(wrappedTool))) {
      respond({
        decision: "deny",
        reason: `'${toolName}' stays disabled in QQ bridge sessions, even for the owner.`,
      });
    }
    const brickReason = checkAntiBrickGuard(toolName, toolArgs, true, sessionBase);
    if (brickReason) {
      respond({
        decision: "deny",
        reason: `Anti-brick guardrail blocked '${toolName}': ${brickReason}`,
      });
    }
    respond({ decision: "allow" });
  }

  respond({ decision: "deny", reason: "Unregistered QQ session." });
} catch {
  respond({ decision: "deny", reason: "Could not validate QQ tool request." });
}

export { checkAntiBrickGuard, checkCommandAntiBrick };
