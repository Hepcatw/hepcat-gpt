// Continuous live-imitation & bounded persona-card evolution:
// 1. Turn-1 0-cost recent utterance samples from chat_log (sliding window <= 18).
// 2. Periodic incremental delta notes in <dataDir>/mimic-style-delta.md (overwritten <= 350 chars).
// 3. Plan B auto-evolution of ONLY the marked evolvable zones (FOCUS + 8-slot FEWSHOT) inside the active persona card,
//    keeping DNA & iron language rules 100% locked, with automatic timestamped backups (keep 10) & one-click rollback.
// 4. Active-presence chime-in yield when target QQ spoke recently.
import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "./config.mjs";
import { getAppMeta, getDb, setAppMeta } from "./memory.mjs";
import { getUserPersonasDir, sanitizePersonaId } from "./personas.mjs";

const AUTO_MIN_NEW_MSGS = 30;
const AUTO_MIN_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MANUAL_MIN_MSGS = 3;
const MAX_DELTA_CHARS = 450;

const CARD_AUTO_MIN_NEW_MSGS = 200;
const CARD_AUTO_MIN_INTERVAL_MS = 72 * 60 * 60 * 1000;
const CARD_MANUAL_MIN_MSGS = 12;
const MAX_BACKUPS_PER_PERSONA = 10;

const FOCUS_START = "<!-- EVOLVE:FOCUS:START -->";
const FOCUS_END = "<!-- EVOLVE:FOCUS:END -->";
const FEWSHOT_START = "<!-- EVOLVE:FEWSHOT:START -->";
const FEWSHOT_END = "<!-- EVOLVE:FEWSHOT:END -->";

export function getMimicDeltaPath() {
  return path.join(getDataDir(), "mimic-style-delta.md");
}

export function readMimicStyleDelta() {
  try {
    const p = getMimicDeltaPath();
    if (!fs.existsSync(p)) return "";
    return fs.readFileSync(p, "utf8").trim();
  } catch {
    return "";
  }
}

export function writeMimicStyleDelta(text) {
  const p = getMimicDeltaPath();
  const clean = String(text || "").trim().slice(0, MAX_DELTA_CHARS * 2);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  if (!clean) {
    try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch {}
    return "";
  }
  fs.writeFileSync(p, `${clean}\n`, "utf8");
  return clean;
}

function getPersonaFilePath(personaId) {
  const cleanId = sanitizePersonaId(personaId || "default");
  return path.join(getUserPersonasDir(), `${cleanId}.md`);
}

function getPersonaBackupDir() {
  const dir = path.join(getUserPersonasDir(), ".backups");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function listPersonaBackups(personaId) {
  const cleanId = sanitizePersonaId(personaId || "default");
  const dir = getPersonaBackupDir();
  if (!fs.existsSync(dir)) return [];
  const prefix = `${cleanId}-`;
  const files = fs.readdirSync(dir)
    .filter((f) => f.startsWith(prefix) && f.endsWith(".md"))
    .map((filename) => {
      const full = path.join(dir, filename);
      const st = fs.statSync(full);
      return { filename, mtime: st.mtimeMs, size: st.size };
    })
    .sort((a, b) => b.mtime - a.mtime);
  return files;
}

export function backupPersonaFile(personaId) {
  const cleanId = sanitizePersonaId(personaId || "default");
  const srcPath = getPersonaFilePath(cleanId);
  if (!fs.existsSync(srcPath)) return null;
  const dir = getPersonaBackupDir();
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const filename = `${cleanId}-${stamp}.md`;
  const dstPath = path.join(dir, filename);
  fs.copyFileSync(srcPath, dstPath);

  // Prune older backups beyond MAX_BACKUPS_PER_PERSONA
  const all = listPersonaBackups(cleanId);
  for (const old of all.slice(MAX_BACKUPS_PER_PERSONA)) {
    try { fs.unlinkSync(path.join(dir, old.filename)); } catch {}
  }
  return filename;
}

export function rollbackPersonaFile(personaId, targetFilename = "") {
  const cleanId = sanitizePersonaId(personaId || "default");
  const backups = listPersonaBackups(cleanId);
  if (backups.length === 0) {
    return { ok: false, reason: "没有可回滚的历史人设备份" };
  }
  const chosen = targetFilename
    ? backups.find((b) => b.filename === path.basename(targetFilename))
    : backups[0];
  if (!chosen) {
    return { ok: false, reason: "指定的历史备份不存在" };
  }
  const srcBackup = path.join(getPersonaBackupDir(), chosen.filename);
  const dstPath = getPersonaFilePath(cleanId);
  const content = fs.readFileSync(srcBackup, "utf8");
  fs.writeFileSync(dstPath, content, "utf8");
  // Remove the restored backup so repeated rollback steps back through history cleanly
  try { fs.unlinkSync(srcBackup); } catch {}
  return { ok: true, restored: chosen.filename, remainingBackups: listPersonaBackups(cleanId).length };
}

function hasEvolvableMarkers(mdText) {
  const s = String(mdText || "");
  return s.includes(FOCUS_START) && s.includes(FOCUS_END) && s.includes(FEWSHOT_START) && s.includes(FEWSHOT_END);
}

function extractMarkerBlock(mdText, startTag, endTag) {
  const si = mdText.indexOf(startTag);
  const ei = mdText.indexOf(endTag);
  if (si === -1 || ei === -1 || ei <= si) return null;
  return mdText.slice(si + startTag.length, ei).trim();
}

function replaceMarkerBlock(mdText, startTag, endTag, nextInner) {
  const si = mdText.indexOf(startTag);
  const ei = mdText.indexOf(endTag);
  if (si === -1 || ei === -1 || ei <= si) return null;
  return mdText.slice(0, si + startTag.length) + "\n" + nextInner.trim() + "\n" + mdText.slice(ei);
}

function cleanUtterance(raw) {
  let s = String(raw || "")
    .replace(/\[(?:图片|视频|语音|表情|回复|转发)[^\]]*\]/g, " ")
    .replace(/@\S+/g, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!s || s.startsWith("/")) return "";
  if (/^[\d\s.,!?;:'"()（）【】[\]~～\-_+=/?？。，！…]+$/.test(s)) return "";
  return s;
}

export function getRecentMimicSamples(userId, { limit = 18, minLen = 2, maxLen = 28 } = {}) {
  const uid = String(userId || "").trim();
  if (!uid) return [];
  try {
    const db = getDb();
    const rows = db
      .prepare("SELECT text FROM chat_log WHERE sender_id = ? ORDER BY id DESC LIMIT 180")
      .all(uid);
    const seen = new Set();
    const picked = [];
    for (const r of rows) {
      const s = cleanUtterance(r.text);
      if (!s) continue;
      const len = [...s].length;
      if (len < minLen || len > maxLen) continue;
      const key = s.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      picked.push(s);
      if (picked.length >= limit) break;
    }
    return picked.reverse();
  } catch {
    return [];
  }
}

export function isMimicTargetRecentlyActive(chatKey, cfg = {}, now = Date.now()) {
  if (cfg?.mimicStyleEnabled === false) return false;
  const uid = String(cfg?.mimicUserQQ || "").trim();
  const yieldSec = Math.max(0, Math.min(600, Number(cfg?.mimicYieldSeconds ?? 60) || 0));
  if (!uid || yieldSec <= 0 || !chatKey) return false;
  try {
    const db = getDb();
    const row = db
      .prepare("SELECT MAX(created_at) AS ts FROM chat_log WHERE chat_key = ? AND sender_id = ?")
      .get(String(chatKey), uid);
    const ts = Number(row?.ts || 0);
    return ts > 0 && now - ts < yieldSec * 1000;
  } catch {
    return false;
  }
}

export function getMimicStatus(cfg = {}) {
  const uid = String(cfg?.mimicUserQQ || "").trim();
  const personaId = sanitizePersonaId(cfg?.activePersona || "default");
  const enabled = cfg?.mimicStyleEnabled !== false && Boolean(uid);
  const yieldSeconds = Math.max(0, Math.min(600, Number(cfg?.mimicYieldSeconds ?? 60) || 0));
  const deltaText = readMimicStyleDelta();
  const updatedAt = Number(getAppMeta("mimic_last_evolve_at", "0")) || 0;
  const cardUpdatedAt = Number(getAppMeta("mimic_card_last_evolve_at", "0")) || 0;
  const cardPath = getPersonaFilePath(personaId);
  const cardHasMarkers = fs.existsSync(cardPath) && hasEvolvableMarkers(fs.readFileSync(cardPath, "utf8"));
  const cardBackups = listPersonaBackups(personaId);

  const base = {
    enabled,
    targetQQ: uid,
    yieldSeconds,
    totalLogged: 0,
    sampleCount: 0,
    pendingCount: 0,
    neededForAuto: AUTO_MIN_NEW_MSGS,
    updatedAt,
    deltaText,
    cardPersonaId: personaId,
    cardHasMarkers,
    cardPendingCount: 0,
    cardNeededForAuto: CARD_AUTO_MIN_NEW_MSGS,
    cardUpdatedAt,
    cardBackupsCount: cardBackups.length,
    cardLatestBackup: cardBackups[0]?.filename || "",
  };
  if (!uid) return base;
  try {
    const db = getDb();
    base.totalLogged = Number(
      db.prepare("SELECT COUNT(*) AS c FROM chat_log WHERE sender_id = ?").get(uid)?.c || 0,
    );
    const lastId = Number(getAppMeta(`mimic_last_log_id_${uid}`, "0")) || 0;
    const pendingRows = db
      .prepare("SELECT text FROM chat_log WHERE sender_id = ? AND id > ? ORDER BY id DESC LIMIT 250")
      .all(uid, lastId);
    base.pendingCount = pendingRows.filter((r) => cleanUtterance(r.text).length >= 2).length;

    const cardLastId = Number(getAppMeta(`mimic_card_last_log_id_${uid}`, "0")) || 0;
    const cardPendingRows = db
      .prepare("SELECT text FROM chat_log WHERE sender_id = ? AND id > ? ORDER BY id DESC LIMIT 400")
      .all(uid, cardLastId);
    base.cardPendingCount = cardPendingRows.filter((r) => cleanUtterance(r.text).length >= 2).length;

    base.sampleCount = getRecentMimicSamples(uid, { limit: 18 }).length;
    return base;
  } catch {
    return base;
  }
}

const MIMIC_EVOLVE_SYSTEM = [
  "你是一个人物语言风格与近期动态提炼器。",
  "请阅读「既有动态笔记」与「目标人物近期真实发言」，合并提炼出一份极其精简的中文更新摘要，供聊天分身同步其最新近况与口癖。",
  "硬性要求：",
  "1. 总字数严格控制在 350 字以内，用 3~5 条短要点（`- ` 开头）列出：",
  "   - 近期在玩的新游戏/职业/流派/活动",
  "   - 近期高频出现的新口头禅、新梗、新用词习惯",
  "   - 近期生活/作息/情绪近况",
  "   - 对群友的新称呼或新互动梗（若有）",
  "2. 只写发言中明确体现的新事实，严禁编造；过时且与近期矛盾的旧动态直接替换掉。",
  "3. 只输出纯要点文本，不要加标题、不要解释过程。",
].join("\n");

export async function runMimicStyleEvolution(cfg = {}, { customSummarizeFn = null, force = false, log = () => {} } = {}) {
  const uid = String(cfg?.mimicUserQQ || "").trim();
  if (!uid) return { ok: false, ran: false, reason: "no_target_qq" };
  if (!force && cfg?.mimicStyleEnabled === false) {
    return { ok: false, ran: false, reason: "disabled" };
  }
  if (typeof customSummarizeFn !== "function") {
    return { ok: false, ran: false, reason: "no_summarizer" };
  }

  const now = Date.now();
  const lastEvolveAt = Number(getAppMeta("mimic_last_evolve_at", "0")) || 0;
  if (!force && lastEvolveAt > 0 && now - lastEvolveAt < AUTO_MIN_INTERVAL_MS) {
    return { ok: true, ran: false, reason: "cooldown" };
  }

  const db = getDb();
  const cursorKey = `mimic_last_log_id_${uid}`;
  const lastId = Number(getAppMeta(cursorKey, "0")) || 0;
  let rows = db
    .prepare("SELECT id, text, created_at FROM chat_log WHERE sender_id = ? AND id > ? ORDER BY id ASC LIMIT 120")
    .all(uid, lastId);

  let valid = rows
    .map((r) => ({ id: Number(r.id), text: cleanUtterance(r.text) }))
    .filter((r) => r.text && [...r.text].length >= 2);

  if (!force && valid.length < AUTO_MIN_NEW_MSGS) {
    return { ok: true, ran: false, reason: "not_enough_new_msgs", pendingCount: valid.length, needed: AUTO_MIN_NEW_MSGS };
  }

  if (force && valid.length < MANUAL_MIN_MSGS) {
    rows = db
      .prepare("SELECT id, text, created_at FROM chat_log WHERE sender_id = ? ORDER BY id DESC LIMIT 80")
      .all(uid)
      .reverse();
    valid = rows
      .map((r) => ({ id: Number(r.id), text: cleanUtterance(r.text) }))
      .filter((r) => r.text && [...r.text].length >= 2);
  }

  if (valid.length < MANUAL_MIN_MSGS) {
    return {
      ok: false,
      ran: false,
      reason: `目标 QQ(${uid}) 在本地聊天记录里有效发言不足 ${MANUAL_MIN_MSGS} 条（当前 ${valid.length} 条），等本尊在群里多说几句即可自动学习。`,
      pendingCount: valid.length,
    };
  }

  const prevDelta = readMimicStyleDelta();
  const sampleLines = valid.slice(-80).map((r) => `- ${r.text.slice(0, 80)}`).join("\n");
  const userPrompt = [
    `目标人物 QQ：${uid}`,
    prevDelta ? `【既有动态笔记】\n${prevDelta}` : "【既有动态笔记】\n（暂无）",
    `【近期新增真实发言（共 ${valid.length} 条）】\n${sampleLines}`,
  ].join("\n\n");

  const summary = String((await customSummarizeFn(userPrompt, MIMIC_EVOLVE_SYSTEM)) || "").trim();
  if (!summary) {
    return { ok: false, ran: false, reason: "empty_summary" };
  }

  const clipped = summary.length > MAX_DELTA_CHARS ? summary.slice(0, MAX_DELTA_CHARS).trim() : summary;
  writeMimicStyleDelta(clipped);
  const maxLogId = Math.max(lastId, ...rows.map((r) => Number(r.id) || 0));
  setAppMeta(cursorKey, String(maxLogId));
  setAppMeta("mimic_last_evolve_at", String(now));
  log(`Mimic style evolution updated for ${uid}: processed=${valid.length}, deltaChars=${clipped.length}`);
  return {
    ok: true,
    ran: true,
    processed: valid.length,
    deltaText: clipped,
    updatedAt: now,
  };
}

const CARD_EVOLVE_SYSTEM = [
  "你是一个 QQ 人设卡「活区」增量维护器，只负责在严格定长上限内更新两个区块，绝对不能破坏人物原有零标点极短碎句风格。",
  "请严格只输出一个合法 JSON 对象（不要用 markdown 代码块，不要解释）：",
  '{ "focus": "- **当前主玩游戏与近期焦点**：...", "fewShots": [ { "user": "群友原话或概括", "reply": "本尊原味短句1 ||| 短句2" } ] }',
  "硬性约束：",
  "1. focus：仅一行，以 `- **当前主玩游戏与近期焦点**：` 开头，总字数 40~220 字。基于新发言更新他最近真正爱玩的游戏/流派/关注焦点，过时的可精简或替换，没变化则保持。",
  "2. fewShots：严格保持 8 组！从「现有 8 组范例」里保留最经典的 5~6 组，只把最旧/最过时的 2~3 组替换成「近期真实对话片段」里最传神、最地道的新对话。",
  "3. fewShots 每组 reply 必须严格遵守零标点（严禁出现 ，。！~…、），单段 2~14 字，多条气泡用 ` ||| ` 分隔；且 8 组里带「喵」的最多 2 组，严禁堆砌口癖。",
].join("\n");

function parseJsonObjectLoose(raw) {
  const s = String(raw || "").trim();
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = (fenced ? fenced[1] : s).trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
}

function sanitizeFewShotReply(raw) {
  return String(raw || "")
    .replace(/[，。！~～…、；;]/g, " ")
    .replace(/\s*\|\|\|\s*/g, " ||| ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function collectRecentDialogSnippets(db, uid, afterId, limit = 180) {
  const targetRows = afterId > 0
    ? db.prepare("SELECT id, chat_key, text FROM chat_log WHERE sender_id = ? AND id > ? ORDER BY id ASC LIMIT ?").all(uid, afterId, limit)
    : db.prepare("SELECT id, chat_key, text FROM chat_log WHERE sender_id = ? ORDER BY id DESC LIMIT ?").all(uid, limit).reverse();

  const valid = [];
  const prevStmt = db.prepare("SELECT sender_name, text FROM chat_log WHERE chat_key = ? AND id < ? AND sender_id != ? ORDER BY id DESC LIMIT 1");
  for (const r of targetRows) {
    const clean = cleanUtterance(r.text);
    if (!clean || [...clean].length < 2) continue;
    let prevPrompt = "";
    try {
      const prev = prevStmt.get(r.chat_key, r.id, uid);
      if (prev?.text) prevPrompt = cleanUtterance(prev.text).slice(0, 45);
    } catch {}
    valid.push({ id: Number(r.id), prevPrompt, text: clean.slice(0, 60) });
  }
  return { rawRows: targetRows, valid };
}

export async function runPersonaCardEvolution(cfg = {}, { customSummarizeFn = null, force = false, log = () => {} } = {}) {
  const uid = String(cfg?.mimicUserQQ || "").trim();
  if (!uid) return { ok: false, ran: false, reason: "no_target_qq" };
  if (!force && cfg?.mimicStyleEnabled === false) {
    return { ok: false, ran: false, reason: "disabled" };
  }
  if (typeof customSummarizeFn !== "function") {
    return { ok: false, ran: false, reason: "no_summarizer" };
  }

  const personaId = sanitizePersonaId(cfg?.activePersona || "default");
  const cardPath = getPersonaFilePath(personaId);
  if (!fs.existsSync(cardPath)) {
    return { ok: false, ran: false, reason: `未找到用户人设文件：${personaId}.md` };
  }
  const origMd = fs.readFileSync(cardPath, "utf8");
  if (!hasEvolvableMarkers(origMd)) {
    return { ok: false, ran: false, reason: `当前人设 ${personaId}.md 未配置活区标记，跳过自动改写以保护原卡` };
  }

  const now = Date.now();
  const lastAt = Number(getAppMeta("mimic_card_last_evolve_at", "0")) || 0;
  if (!force && lastAt > 0 && now - lastAt < CARD_AUTO_MIN_INTERVAL_MS) {
    return { ok: true, ran: false, reason: "card_cooldown" };
  }

  const db = getDb();
  const cursorKey = `mimic_card_last_log_id_${uid}`;
  const lastId = Number(getAppMeta(cursorKey, "0")) || 0;

  let { rawRows, valid } = collectRecentDialogSnippets(db, uid, lastId, 240);
  if (!force && valid.length < CARD_AUTO_MIN_NEW_MSGS) {
    return { ok: true, ran: false, reason: "not_enough_for_card", pendingCount: valid.length, needed: CARD_AUTO_MIN_NEW_MSGS };
  }
  if (force && valid.length < CARD_MANUAL_MIN_MSGS) {
    ({ rawRows, valid } = collectRecentDialogSnippets(db, uid, 0, 150));
  }
  if (valid.length < CARD_MANUAL_MIN_MSGS) {
    return {
      ok: false,
      ran: false,
      reason: `目标 QQ(${uid}) 有效发言不足 ${CARD_MANUAL_MIN_MSGS} 条（当前 ${valid.length} 条），暂不更新固定人设活区。`,
      pendingCount: valid.length,
    };
  }

  const curFocus = extractMarkerBlock(origMd, FOCUS_START, FOCUS_END) || "";
  const curFewShot = extractMarkerBlock(origMd, FEWSHOT_START, FEWSHOT_END) || "";
  const recentSnippetLines = valid.slice(-100).map((it) =>
    it.prevPrompt ? `- 群友：${it.prevPrompt} -> 本尊：${it.text}` : `- 本尊：${it.text}`
  ).join("\n");

  const userPrompt = [
    `【当前焦点区】\n${curFocus}`,
    `【当前 8 组 Few-Shot 范例】\n${curFewShot}`,
    `【本尊近期真实对话样本（共 ${valid.length} 条）】\n${recentSnippetLines}`,
  ].join("\n\n");

  const rawOut = await customSummarizeFn(userPrompt, CARD_EVOLVE_SYSTEM);
  const parsed = parseJsonObjectLoose(rawOut);
  if (!parsed || typeof parsed.focus !== "string" || !Array.isArray(parsed.fewShots)) {
    return { ok: false, ran: false, reason: "模型返回格式异常，已中止写入以保护原人设卡" };
  }

  const nextFocus = parsed.focus.trim().replace(/\n+/g, " ");
  if (!nextFocus.startsWith("- **当前主玩游戏与近期焦点**：") || [...nextFocus].length < 20 || [...nextFocus].length > 260) {
    return { ok: false, ran: false, reason: "焦点区校验未通过（格式或长度超限），已保护原卡" };
  }

  const cleanPairs = parsed.fewShots
    .map((p) => ({
      user: String(p?.user || "").replace(/\s+/g, " ").trim().slice(0, 60),
      reply: sanitizeFewShotReply(p?.reply || "").slice(0, 70),
    }))
    .filter((p) => p.user && p.reply);

  if (cleanPairs.length < 6 || cleanPairs.length > 8) {
    return { ok: false, ran: false, reason: `Few-Shot 数量校验未通过（得到 ${cleanPairs.length} 组，需 6~8 组），已保护原卡` };
  }

  const nextFewShotText = cleanPairs.map((p) => `群友：${p.user}\n小哈：${p.reply}`).join("\n\n");
  if ([...nextFewShotText].length > 900) {
    return { ok: false, ran: false, reason: "Few-Shot 总字数超限，已保护原卡" };
  }

  let nextMd = replaceMarkerBlock(origMd, FOCUS_START, FOCUS_END, nextFocus);
  nextMd = nextMd ? replaceMarkerBlock(nextMd, FEWSHOT_START, FEWSHOT_END, nextFewShotText) : null;
  if (!nextMd) {
    return { ok: false, ran: false, reason: "活区替换失败，已保护原卡" };
  }

  // Mandatory backup before overwriting persona card
  const backupName = backupPersonaFile(personaId);
  fs.writeFileSync(cardPath, nextMd, "utf8");

  const maxLogId = Math.max(lastId, ...rawRows.map((r) => Number(r.id) || 0));
  setAppMeta(cursorKey, String(maxLogId));
  setAppMeta("mimic_card_last_evolve_at", String(now));
  log(`Persona card (${personaId}) evolvable zones updated from ${uid}: processed=${valid.length}, backup=${backupName}`);
  return {
    ok: true,
    ran: true,
    personaId,
    processed: valid.length,
    backup: backupName,
    fewShotCount: cleanPairs.length,
    updatedAt: now,
  };
}
