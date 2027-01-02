// AuraBot-inspired autonomous sticker-stealing, GPT Vision auto-labeling,
// MD5 deduplication, LRU eviction, and smart candidate selection engine for Hepcat GPT.
// Zero built-in Hepcat cat stickers — 100% collected from real chats or manual saves.

import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { getDataDir, loadConfig, withSettingsLock } from "./config.mjs";
import { getImageInfo } from "./onebot.mjs";
import { oneBotMediaId, readStickerBytes } from "./media-source.mjs";
import { parseFirstJsonObject } from "./json-extract.mjs";

const execFileAsync = promisify(execFile);

const MAX_STICKER_BYTES = 4 * 1024 * 1024;
const MAX_RECOGNITION_CACHE = 1024;
export const NEVER_RANDOM_TAG = "不随机";
export const DEFAULT_TAGS = ["开心", "卖萌", "生气", "委屈", "无语", "嘲讽", "疑惑", "早晚安"];

const recentStealTimestamps = [];
let inFlightSteals = 0;
const runningRecognitions = new Map();
let pendingLabelChain = Promise.resolve();
const STICKER_SUMMARY_LABELS = new Set(["动画表情", "表情", "收藏表情", "市场表情"]);

function normalizeSegmentSummary(raw) {
  const s = String(raw ?? "").trim();
  if (s.startsWith("[") && s.endsWith("]") && s.length >= 2) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function resolveStickerLabelBaseUrl(cfg) {
  let s = String(cfg?.stickerLabelBaseUrl ?? "http://127.0.0.1:3212/v1").trim();
  while (s.endsWith("/")) s = s.slice(0, -1);
  return s;
}

function matchesStickerKey(md5, key) {
  const id = String(md5 || "").toLowerCase();
  if (!id || !key) return false;
  if (id === key) return true;
  return key.length >= 6 && id.startsWith(key);
}

export function getStickersDir() {
  const dir = path.join(getDataDir(), "stickers");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getIndexPath() {
  return path.join(getStickersDir(), "index.json");
}

function getRecognitionCachePath() {
  return path.join(getStickersDir(), "recognition.json");
}

// --- AuraBot sticker segment detector ---
export function isStickerSegment(seg) {
  if (!seg || !seg.data) return false;
  if (seg.type === "mface") return true;
  if (seg.type !== "image") return false;
  const d = seg.data;
  const sub = String(d.sub_type ?? d.subType ?? "");
  if (sub === "1") return true;
  const summary = String(d.summary ?? "").trim();
  const normalizedSummary = normalizeSegmentSummary(summary);
  if (sub === "7" && normalizedSummary && normalizedSummary !== "图片") return true;
  if (STICKER_SUMMARY_LABELS.has(normalizedSummary)) return true;
  if (d.emoji_id || d.emojiId) return true;
  const rawPath = String(d.file ?? d.url ?? d.path ?? "");
  if (/[\\/]emoji-recv[\\/]/i.test(rawPath)) return true;
  return false;
}

export function extractStickerSegmentsFromEvent(evt) {
  const segs = Array.isArray(evt?.message) ? evt.message : [];
  return segs.filter((seg) => isStickerSegment(seg));
}

// --- Structural pure-sticker reply detector (never bypasses probability via text keywords) ---
export function preserveReplyStickers(items = []) {
  if (!Array.isArray(items) || items.length === 0) return false;
  const texts = items.map((m) => String(m?.text || "").trim()).filter(Boolean);
  return texts.length > 0 && texts.every((t) => /^(?:\[(?:动画|商城)?表情(?::[^\]]*)?\]|\[图片(?::[^\]]*)?\])+$/.test(t));
}

// --- Image format & dimension inspection (no external deps) ---
function detectMimeFromBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return "";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 6).toString("ascii") === "GIF87a" || buf.subarray(0, 6).toString("ascii") === "GIF89a") return "image/gif";
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return "";
}

function extFromMime(mime) {
  if (mime === "image/png") return "png";
  if (mime === "image/gif") return "gif";
  if (mime === "image/webp") return "webp";
  return "jpg";
}

export function getImageDimensions(buf) {
  try {
    const mime = detectMimeFromBuffer(buf);
    if (mime === "image/png" && buf.length >= 24) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), mime };
    }
    if (mime === "image/gif" && buf.length >= 10) {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8), mime };
    }
    if (mime === "image/webp" && buf.length >= 30) {
      const chunk = buf.subarray(12, 16).toString("ascii");
      if (chunk === "VP8X") {
        const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
        const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
        return { width: w, height: h, mime };
      }
      if (chunk === "VP8 " && buf.length >= 30) {
        return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff, mime };
      }
      if (chunk === "VP8L" && buf.length >= 25) {
        const b = buf.readUInt32LE(21);
        return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1, mime };
      }
    }
    if (mime === "image/jpeg") {
      let off = 2;
      while (off + 9 < buf.length) {
        if (buf[off] !== 0xff) break;
        const marker = buf[off + 1];
        if (marker === 0xd8 || marker === 0x01) { off += 2; continue; }
        if (marker === 0xd9 || marker === 0xda) break;
        const len = buf.readUInt16BE(off + 2);
        if (len < 2) break;
        if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
          return { width: buf.readUInt16BE(off + 7), height: buf.readUInt16BE(off + 5), mime };
        }
        off += 2 + len;
      }
    }
    return { width: 0, height: 0, mime };
  } catch {
    return { width: 0, height: 0, mime: "" };
  }
}

export function stickerSizeOk({ width, height, bytes }, { maxSide = 1024, maxBytes = MAX_STICKER_BYTES } = {}) {
  if (!bytes || bytes > maxBytes) return false;
  if (width > 0 && height > 0) {
    if (width < 32 || height < 32) return false;
    if (Math.max(width, height) > maxSide) return false;
    const ratio = Math.max(width / height, height / width);
    if (ratio > 3.2) return false;
  }
  return true;
}

// --- AuraBot stickerLabel sanitizer & SHA-256 recognition cache ---
export function stickerLabel(raw) {
  if (typeof raw !== "string") return "";
  const text = raw.replace(/[<>\x00-\x1f]/g, " ").trim().slice(0, 80);
  const core = text.replace(/[\s\[\]【】。.!！]/g, "");
  if (
    !core ||
    /^(?:(?:平台|商城|动画|自定义|未知|普通)?(?:图片|表情包?|动图|贴纸)|未知|未识别|无法识别(?:的)?(?:图片|画面|表情包?)?|识别失败|无描述|未命名|image|sticker|unknown|null|undefined)$/i.test(core)
  ) {
    return "";
  }
  return text;
}

function loadRecognitionCache() {
  const file = getRecognitionCachePath();
  const map = new Map();
  try {
    if (fs.existsSync(file)) {
      const arr = JSON.parse(fs.readFileSync(file, "utf8"));
      if (Array.isArray(arr)) {
        for (const row of arr.slice(-MAX_RECOGNITION_CACHE)) {
          const desc = stickerLabel(row?.description);
          if (!desc || !/^[0-9a-f]{64}$/.test(String(row?.hash || ""))) continue;
          map.set(row.hash, {
            description: desc,
            subject: String(row.subject || ""),
            category: String(row.category || ""),
            tags: Array.isArray(row.tags) ? row.tags : [],
          });
        }
      }
    }
  } catch {}
  return map;
}

function saveRecognitionCache(map) {
  try {
    const file = getRecognitionCachePath();
    const arr = Array.from(map.entries())
      .slice(-MAX_RECOGNITION_CACHE)
      .map(([hash, v]) => ({ hash, ...v }));
    const tmp = `${file}.tmp.${process.pid}.${crypto.randomUUID()}`;
    fs.writeFileSync(tmp, JSON.stringify(arr, null, 2), "utf8");
    fs.renameSync(tmp, file);
  } catch {}
}

// --- Library persistence ---
function loadLibrary() {
  const file = getIndexPath();
  try {
    if (!fs.existsSync(file)) return { items: [] };
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(parsed?.items) ? parsed : { items: [] };
  } catch {
    return { items: [] };
  }
}

function saveLibrary(lib) {
  const file = getIndexPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${crypto.randomUUID()}`;
  fs.writeFileSync(tmp, JSON.stringify({ items: Array.isArray(lib?.items) ? lib.items : [] }, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

function stickerFilePath(item) {
  return path.join(getStickersDir(), path.basename(String(item?.file || "")));
}

function toPublicSticker(item) {
  const fp = stickerFilePath(item);
  const shortId = String(item.md5 || "").slice(0, 8);
  const tagsArr = Array.isArray(item.tags) ? item.tags.filter(Boolean) : [];
  const label = item.description || item.name || item.category || `表情_${shortId}`;
  return {
    id: shortId,
    md5: item.md5,
    name: label,
    description: item.description || "",
    subject: item.subject || "",
    category: item.category || "",
    tags: tagsArr.join(","),
    tagsList: tagsArr,
    note: item.description || item.summary || "",
    file: item.file,
    filePath: fp,
    url: pathToFileURL(fp).href,
    width: item.width || 0,
    height: item.height || 0,
    from: item.from || "auto",
    sourceChat: item.sourceChat || "",
    uses: Number(item.uses || 0),
    at: Number(item.at || 0),
    lastUsed: Number(item.lastUsed || 0),
    edited: Boolean(item.edited),
    builtin: false,
  };
}

export function getDrawStartStickerPath() {
  return "";
}

// --- GIF to 2x2 grid JPEG for GPT Vision labeling ---
async function probeGifDurationSec(gifPath) {
  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      [
        "-v", "error",
        "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1",
        gifPath,
      ],
      { timeout: 4000, windowsHide: true },
    );
    const sec = Number.parseFloat(String(stdout || "").trim());
    return Number.isFinite(sec) && sec > 0 ? sec : null;
  } catch {
    return null;
  }
}

async function prepareImageForVision(buf, mime) {
  if (mime !== "image/gif") {
    return { bytes: buf, mime };
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hepcat-gpt-gif-"));
  const inGif = path.join(tmpDir, "in.gif");
  const outGrid = path.join(tmpDir, "grid.jpg");
  const outFirst = path.join(tmpDir, "first.jpg");
  try {
    fs.writeFileSync(inGif, buf);
    try {
      const durationSec = await probeGifDurationSec(inGif);
      const sampleFps = durationSec
        ? Math.min(4, Math.max(0.25, 4 / durationSec)).toFixed(3)
        : "2";
      await execFileAsync(
        "ffmpeg",
        ["-y", "-i", inGif, "-vf", `fps=${sampleFps},scale=256:256:force_original_aspect_ratio=decrease,pad=256:256:(ow-iw)/2:(oh-ih)/2:color=white,tile=2x2`, "-frames:v", "1", "-q:v", "5", outGrid],
        { timeout: 12000, windowsHide: true },
      );
      if (fs.existsSync(outGrid) && fs.statSync(outGrid).size > 0) {
        return { bytes: fs.readFileSync(outGrid), mime: "image/jpeg", note: "这是一张动态表情的 2x2 关键帧拼图。" };
      }
    } catch {}
    await execFileAsync("ffmpeg", ["-y", "-i", inGif, "-frames:v", "1", "-q:v", "5", outFirst], { timeout: 10000, windowsHide: true });
    if (fs.existsSync(outFirst) && fs.statSync(outFirst).size > 0) {
      return { bytes: fs.readFileSync(outFirst), mime: "image/jpeg", note: "这是一张动态表情的首帧。" };
    }
  } catch {} finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
  return { bytes: buf, mime };
}

// --- Local DeepSeek Vision auto-labeling (AuraBot prompt, via 127.0.0.1:3212/v1) ---
async function captionStickerWithOpenAi(buf, mime, hint = "", { log = () => {} } = {}) {
  const cfg = loadConfig();
  const baseUrl = resolveStickerLabelBaseUrl(cfg);
  const model = String(cfg?.stickerLabelModel || "deepseek-v4.1-flash").trim() || "deepseek-v4.1-flash";
  const apiKey = String(cfg?.stickerLabelApiKey || "").trim();
  if (!baseUrl) return null;

  const prepared = await prepareImageForVision(buf, mime);
  const dataUrl = `data:${prepared.mime};base64,${prepared.bytes.toString("base64")}`;
  const userText = [
    prepared.note || "",
    hint ? `平台备注（仅供参考）：${hint}` : "",
    "整理表情包。只输出一个 JSON 对象：description 为至多10个字的中文画面描述，优先写可辨认的角色、动作或图中文字，拿不准角色就写外观；subject 为画面中可辨认的角色名或主体外观，不能根据备注猜测身份；category 为主要情绪或用途（如开心/无语/委屈/嘲讽/震惊/卖萌/吃瓜/晚安等）；tags 为最多三个简短的角色、场景或情绪标签数组。不要输出链接或多余文字。",
  ].filter(Boolean).join("\n");

  const payload = {
    model,
    temperature: 0.2,
    max_tokens: 240,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: userText },
          { type: "image_url", image_url: { url: dataUrl } },
        ],
      },
    ],
  };

  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(25000),
    });
    if (!res.ok) {
      const errTxt = await res.text().catch(() => "");
      log(`[sticker-label] DeepSeek HTTP ${res.status}: ${errTxt.slice(0, 160)}`);
      return null;
    }
    const data = await res.json();
    const text = String(data?.choices?.[0]?.message?.content || "").trim();
    const parsed = parseFirstJsonObject(text);
    if (!parsed || typeof parsed !== "object") return null;
    const short = (s, n) => (typeof s === "string" ? Array.from(s.trim()).slice(0, n).join("") : "");
    const description = stickerLabel(short(parsed.description, 12));
    if (!description) return null;
    const subject = short(parsed.subject, 24);
    const category = short(parsed.category, 8);
    const tags = Array.isArray(parsed.tags)
      ? [...new Set(parsed.tags.map((t) => short(String(t || ""), 8)).filter(Boolean))].slice(0, 3)
      : [];
    return { description, subject, category, tags };
  } catch (err) {
    log(`[sticker-label] caption failed: ${err?.message || err}`);
    return null;
  }
}

async function recognizeStickerBuffer(buf, mime, hint = "", { force = false, log = () => {} } = {}) {
  const sha = crypto.createHash("sha256").update(buf).digest("hex");
  if (runningRecognitions.has(sha)) return runningRecognitions.get(sha);
  const cache = loadRecognitionCache();
  if (!force && cache.has(sha)) return cache.get(sha);
  const job = captionStickerWithOpenAi(buf, mime, hint, { log })
    .then((label) => {
      if (label?.description) {
        const latestCache = loadRecognitionCache();
        latestCache.set(sha, label);
        saveRecognitionCache(latestCache);
      }
      return label;
    })
    .finally(() => {
      if (runningRecognitions.get(sha) === job) runningRecognitions.delete(sha);
    });
  runningRecognitions.set(sha, job);
  return job;
}

function enqueueLabelInBackground(md5, { log = () => {} } = {}) {
  const cfg = loadConfig();
  if (cfg.stickerAutoLabelEnabled === false) return;
  if (!resolveStickerLabelBaseUrl(cfg)) return;
  pendingLabelChain = pendingLabelChain
    .then(async () => {
      const lib = loadLibrary();
      const item = lib.items.find((x) => x.md5 === md5);
      if (!item || item.edited || (stickerLabel(item.description) && item.category)) return;
      const fp = stickerFilePath(item);
      if (!fs.existsSync(fp)) return;
      const buf = fs.readFileSync(fp);
      const mime = detectMimeFromBuffer(buf);
      if (!mime) return;
      const label = await recognizeStickerBuffer(buf, mime, item.summary || "", { log });
      if (!label?.description) return;
      const updated = withSettingsLock(() => {
        const freshLib = loadLibrary();
        const target = freshLib.items.find((x) => x.md5 === md5);
        if (!target || target.edited) return false;
        target.description = label.description;
        target.name = target.name || label.description;
        if (label.subject) target.subject = label.subject;
        if (label.category) target.category = label.category;
        if (!Array.isArray(target.tags) || target.tags.length === 0) {
          target.tags = label.tags;
        }
        saveLibrary(freshLib);
        return true;
      });
      if (updated) {
        log(`[sticker] Auto-labeled ${md5.slice(0, 8)} -> ${label.description} [${label.category || ""}] (${(label.tags || []).join(",")})`);
      }
    })
    .catch((err) => log(`[sticker] Background label error: ${err?.message || err}`));
}

// --- LRU Eviction (AuraBot pickEvict: never evicts manual/panel/chat stickers) ---
function trimLibrary(lib, maxItems) {
  const limit = Math.max(20, Math.min(2000, Number(maxItems) || 200));
  let removed = 0;
  while (lib.items.length > limit) {
    const evictable = lib.items.filter((i) => !["manual", "panel", "chat", "tool"].includes(i.from));
    if (!evictable.length) break;
    evictable.sort((a, b) => (a.uses || 0) - (b.uses || 0) || (a.lastUsed || a.at || 0) - (b.lastUsed || b.at || 0));
    const victim = evictable[0];
    const idx = lib.items.indexOf(victim);
    if (idx !== -1) lib.items.splice(idx, 1);
    try {
      const fp = stickerFilePath(victim);
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    } catch {}
    removed += 1;
  }
  return removed;
}

const MAX_MANUAL_STICKER_BYTES = 8 * 1024 * 1024;

export async function addStickerFromBuffer(buf, { name = "", tags = [], summary = "", from = "manual", sourceChat = "", skipSizeCheck = false, log = () => {} } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length > MAX_MANUAL_STICKER_BYTES) return { ok: false, reason: "size_limit" };
  const { width, height, mime } = getImageDimensions(buf);
  if (!mime || !mime.startsWith("image/")) {
    return { ok: false, reason: "not_image" };
  }
  const cfg = loadConfig();
  if (!skipSizeCheck && !stickerSizeOk({ width, height, bytes: buf.length }, { maxSide: Number(cfg.stickerStealMaxSide) || 1024 })) {
    return { ok: false, reason: `size_rejected(${width}x${height},${buf.length}B)` };
  }
  const md5 = crypto.createHash("md5").update(buf).digest("hex");
  const cleanTags = Array.isArray(tags) ? [...new Set(tags.map((t) => String(t || "").trim()).filter(Boolean))] : [];
  getStickersDir();

  const writeRes = withSettingsLock(() => {
    const lib = loadLibrary();
    const exist = lib.items.find((i) => i.md5 === md5);
    if (exist) {
      let changed = false;
      if (name && !exist.name) {
        exist.name = String(name).trim().slice(0, 16);
        changed = true;
      }
      if (cleanTags.length > 0) {
        const existingTags = Array.isArray(exist.tags)
          ? exist.tags.map((t) => String(t || "").trim()).filter(Boolean)
          : [];
        const mergedTags = [...new Set([...existingTags, ...cleanTags])];
        if (mergedTags.length !== existingTags.length || mergedTags.some((t, idx) => t !== existingTags[idx])) {
          exist.tags = mergedTags;
          changed = true;
        }
      }
      if (changed) saveLibrary(lib);
      return { ok: true, existed: true, sticker: toPublicSticker(exist), needsLabel: false };
    }

    const file = `${from === "auto" ? "steal" : "manual"}-${md5}.${extFromMime(mime)}`;
    fs.writeFileSync(path.join(getStickersDir(), file), buf);
    const item = {
      md5,
      file,
      name: String(name || "").trim().slice(0, 16),
      description: String(name || "").trim().slice(0, 24),
      subject: "",
      category: "",
      tags: cleanTags,
      summary: String(summary || "").trim().slice(0, 40),
      width,
      height,
      from,
      sourceChat: String(sourceChat || ""),
      at: Date.now(),
      uses: 0,
      lastUsed: 0,
      edited: Boolean(name || cleanTags.length),
    };
    lib.items.unshift(item);
    trimLibrary(lib, cfg.stickerMaxLibrary ?? 200);
    saveLibrary(lib);
    return { ok: true, existed: false, sticker: toPublicSticker(item), needsLabel: !item.edited };
  });

  if (writeRes.needsLabel) {
    enqueueLabelInBackground(md5, { log });
  }
  return { ok: writeRes.ok, existed: writeRes.existed, sticker: writeRes.sticker };
}

// --- Passive background sticker stealer (AuraBot-style) ---
export async function stealStickerSegment(seg, { conn = null, sourceChat = "", isGroup = true, log = () => {} } = {}) {
  const cfg = loadConfig();
  if (cfg.stickerStealEnabled === false) return { ok: false, reason: "steal_disabled" };
  if (isGroup && cfg.stickerStealFromGroups === false) return { ok: false, reason: "group_steal_disabled" };
  if (!isGroup && cfg.stickerStealFromPrivate === false) return { ok: false, reason: "private_steal_disabled" };

  const maxPerHour = Math.max(0, Math.min(200, Number(cfg.stickerStealMaxPerHour ?? 15)));
  if (maxPerHour === 0) return { ok: false, reason: "rate_zero" };

  const now = Date.now();
  while (recentStealTimestamps.length && now - recentStealTimestamps[0] > 3600_000) {
    recentStealTimestamps.shift();
  }
  if (recentStealTimestamps.length + inFlightSteals >= maxPerHour) {
    return { ok: false, reason: "hourly_cap" };
  }

  inFlightSteals += 1;
  try {
    const d = seg?.data || {};
    let url = String(d.url || "").trim();
    if (!url && oneBotMediaId(d.file) && conn) {
      try {
        const info = await getImageInfo(conn, d.file);
        url = String(info?.url || info?.file || "").trim();
      } catch {}
    }
    if (!url && d.file && !oneBotMediaId(d.file)) {
      url = String(d.file);
    }
    if (!url) return { ok: false, reason: "no_url" };

    let buf;
    try {
      buf = await readStickerBytes(url, MAX_STICKER_BYTES);
    } catch (err) {
      return { ok: false, reason: `download_failed:${err?.message || err}` };
    }

    const summary = stickerLabel(String(d.summary || ""));
    const res = await addStickerFromBuffer(buf, {
      summary,
      from: "auto",
      sourceChat,
      skipSizeCheck: false,
      log,
    });
    if (res.ok && !res.existed) {
      recentStealTimestamps.push(Date.now());
      log(`[sticker] Stole ${res.sticker.id} (${res.sticker.width}x${res.sticker.height}) from ${sourceChat || "chat"}`);
    }
    return res;
  } finally {
    inFlightSteals = Math.max(0, inFlightSteals - 1);
  }
}

// Manual steal from URL (used by /收图 command)
export async function stealStickerFromUrl({ url, tags = "", note = "", sourceChat = "" }) {
  const buf = await readStickerBytes(url, MAX_MANUAL_STICKER_BYTES);
  const tagArr = String(tags || "").split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean);
  const res = await addStickerFromBuffer(buf, {
    name: String(note || tagArr[0] || "").trim(),
    tags: tagArr,
    from: "chat",
    sourceChat,
    skipSizeCheck: true,
  });
  if (!res.ok) throw new Error(res.reason || "save sticker failed");
  return { ...res.sticker, existed: Boolean(res.existed) };
}

// --- Listing, editing, deleting, relabeling ---
export function listCustomStickers(tagQuery = "", limit = 80) {
  const lib = loadLibrary();
  const q = String(tagQuery || "").trim().toLowerCase();
  const out = [];
  for (const item of lib.items) {
    if (!item?.md5 || !item?.file || !fs.existsSync(stickerFilePath(item))) continue;
    const pub = toPublicSticker(item);
    if (q) {
      const hay = `${pub.id} ${pub.name} ${pub.description} ${pub.subject} ${pub.category} ${pub.tags} ${pub.note}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    out.push(pub);
    if (out.length >= limit) break;
  }
  return out;
}

export function listStickers(tagQuery = "", limit = 80) {
  return listCustomStickers(tagQuery, limit);
}

export function summarizeCustomStickerTags() {
  const all = listCustomStickers("", 500);
  const counts = new Map();
  for (const s of all) {
    const keys = [...(s.tagsList || []), ...(s.category ? [s.category] : [])];
    for (const t of new Set(keys)) {
      if (!t) continue;
      counts.set(t, (counts.get(t) || 0) + 1);
    }
  }
  return {
    total: all.length,
    totalStickers: all.length,
    unlabeledCount: all.filter((s) => !stickerLabel(s.description)).length,
    tags: [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([tag, count]) => ({ tag, count })),
  };
}

export function listAvailableStickerTags() {
  const builtinTags = [...DEFAULT_TAGS];
  const extraCustom = summarizeCustomStickerTags()
    .tags
    .map((t) => t.tag)
    .filter((t) => !DEFAULT_TAGS.includes(t));
  return { builtinTags, extraCustom };
}

export function deleteStickerById(idOrMd5) {
  const key = String(idOrMd5 || "").trim().toLowerCase();
  if (!key) return { ok: false, error: "id is required" };
  getStickersDir();
  const victim = withSettingsLock(() => {
    const lib = loadLibrary();
    const idx = lib.items.findIndex((i) => matchesStickerKey(i.md5, key));
    if (idx === -1) return null;
    const [removed] = lib.items.splice(idx, 1);
    saveLibrary(lib);
    return removed;
  });
  if (!victim) return { ok: false, error: "sticker not found" };
  try {
    const fp = stickerFilePath(victim);
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
  } catch {}
  return { ok: true, deletedId: String(victim.md5 || "").slice(0, 8) };
}

export function updateStickerMeta(idOrMd5, { description, subject, category, tags } = {}) {
  const key = String(idOrMd5 || "").trim().toLowerCase();
  if (!key) return { ok: false, error: "id is required" };
  getStickersDir();
  return withSettingsLock(() => {
    const lib = loadLibrary();
    const item = lib.items.find((i) => matchesStickerKey(i.md5, key));
    if (!item) return { ok: false, error: "sticker not found" };
    if (typeof description === "string") {
      item.description = description.trim().slice(0, 40);
      item.name = item.description || item.name;
    }
    if (typeof subject === "string") item.subject = subject.trim().slice(0, 24);
    if (typeof category === "string") item.category = category.trim().slice(0, 12);
    if (typeof tags === "string") {
      item.tags = [...new Set(tags.split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean))].slice(0, 6);
    } else if (Array.isArray(tags)) {
      item.tags = [...new Set(tags.map((s) => String(s || "").trim()).filter(Boolean))].slice(0, 6);
    }
    item.edited = true;
    saveLibrary(lib);
    return { ok: true, sticker: toPublicSticker(item) };
  });
}

export async function relabelUnlabeledStickers({ limit = 15, log = () => {} } = {}) {
  const cfg = loadConfig();
  if (!resolveStickerLabelBaseUrl(cfg)) {
    return { ok: false, error: "未配置本地 DeepSeek 识图地址，无法自动看图打标。" };
  }
  const lib = loadLibrary();
  const targets = lib.items
    .filter((i) => i.md5 && fs.existsSync(stickerFilePath(i)) && !i.edited && !stickerLabel(i.description))
    .slice(0, Math.max(1, Math.min(30, Number(limit) || 15)));
  let labeled = 0;
  for (const t of targets) {
    try {
      const buf = fs.readFileSync(stickerFilePath(t));
      const mime = detectMimeFromBuffer(buf);
      if (!mime) continue;
      const label = await recognizeStickerBuffer(buf, mime, t.summary || "", { force: true, log });
      if (!label?.description) continue;
      const updated = withSettingsLock(() => {
        const fresh = loadLibrary();
        const row = fresh.items.find((x) => x.md5 === t.md5);
        if (!row || row.edited) return false;
        row.description = label.description;
        row.name = row.name || label.description;
        if (label.subject) row.subject = label.subject;
        if (label.category) row.category = label.category;
        if (!Array.isArray(row.tags) || row.tags.length === 0) row.tags = label.tags;
        saveLibrary(fresh);
        return true;
      });
      if (updated) labeled += 1;
    } catch {}
  }
  return { ok: true, checked: targets.length, labeled };
}

// --- Deterministic persona-aware diverse candidate list for prompt injection ---
export function pickStickerCandidatesForPrompt({ queryText: _queryText = "", personaName = "", limit = 8 } = {}) {
  const lib = loadLibrary();
  const role = String(personaName || "").trim();
  const live = lib.items.filter((i) => i.md5 && i.file && fs.existsSync(stickerFilePath(i)) && !(i.tags || []).includes(NEVER_RANDOM_TAG));
  if (!live.length) return [];

  const safeCap = Math.max(1, Math.min(12, Number(limit) || 8));
  const rankItem = (it) => {
    let s = 0;
    if (role.length >= 2 && it.subject && (it.subject === role || it.subject.includes(role) || role.includes(it.subject))) {
      s += 4;
    }
    if (stickerLabel(it.description)) s += 1;
    return s;
  };

  const sorted = live.slice().sort((a, b) =>
    rankItem(b) - rankItem(a)
    || (b.at || 0) - (a.at || 0)
    || String(a.md5).localeCompare(String(b.md5)),
  );

  const buckets = new Map();
  for (const it of sorted) {
    const multiTag = Array.isArray(it.tags) ? it.tags.find((t) => String(t || "").trim().length >= 2) : "";
    const key = String(it.category || multiTag || it.md5).trim();
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(it);
  }

  const picked = [];
  const queues = [...buckets.values()];
  let idx = 0;
  while (picked.length < safeCap) {
    let progressed = false;
    for (const qList of queues) {
      if (idx < qList.length) {
        picked.push(qList[idx]);
        progressed = true;
        if (picked.length >= safeCap) break;
      }
    }
    if (!progressed) break;
    idx += 1;
  }

  return picked.map((it) => ({
    id: String(it.md5).slice(0, 8),
    desc: it.description || it.name || it.summary || "表情",
    category: it.category || "",
    subject: it.subject || "",
    tags: Array.isArray(it.tags)
      ? it.tags.filter((t) => String(t || "").trim().length >= 2)
      : [],
  }));
}

// --- Exact ID / exact multi-char label matcher (zero single-char overlap) ---
function scoreStickerMatch(item, query) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return 0;
  const hay = [
    item.description || "",
    item.name || "",
    item.category || "",
    item.subject || "",
    ...(Array.isArray(item.tags) ? item.tags : []),
  ].map((s) => String(s || "").trim().toLowerCase()).filter(Boolean);

  let s = 0;
  for (const h of hay) {
    if (h === q) {
      s = Math.max(s, 10);
    } else if (q.length >= 2 && h.split(/[\s,，、/·•\-—_()（）]+/).includes(q)) {
      s = Math.max(s, 8);
    }
  }
  return s;
}

export function pickStickerByTag(rawTag) {
  const lib = loadLibrary();
  const live = lib.items.filter((i) => i.md5 && i.file && fs.existsSync(stickerFilePath(i)));
  if (!live.length) return null;

  const q = String(rawTag || "").trim();
  let chosen = null;

  // 1. Exact or 8-char prefix MD5 ID match (from [STICKERS] candidates)
  if (/^[0-9a-f]{6,32}$/i.test(q)) {
    const low = q.toLowerCase();
    chosen = live.find((i) => String(i.md5).toLowerCase() === low || String(i.md5).toLowerCase().startsWith(low)) || null;
  }

  // 2. Semantic match via AuraBot's matchSticker (uniform random tie-breaking)
  if (!chosen && q) {
    let bestScore = 0;
    let bestPool = [];
    for (const it of live) {
      const sc = scoreStickerMatch(it, q);
      if (sc > bestScore) {
        bestScore = sc;
        bestPool = [it];
      } else if (sc === bestScore && sc > 0) {
        bestPool.push(it);
      }
    }
    if (bestScore >= 1.5 && bestPool.length > 0) {
      chosen = bestPool[Math.floor(Math.random() * bestPool.length)];
    }
  }

  // 3. Fallback random from non-NEVER_RANDOM pool only when an empty/wildcard tag was requested
  if (!chosen && !q) {
    const pool = live.filter((i) => !(i.tags || []).includes(NEVER_RANDOM_TAG));
    if (pool.length) {
      chosen = pool[Math.floor(Math.random() * pool.length)];
    }
  }

  if (!chosen) return null;
  const chosenMd5 = chosen.md5;
  let updatedItem = chosen;
  try {
    const persisted = withSettingsLock(() => {
      const freshLib = loadLibrary();
      const row = freshLib.items.find((i) => i.md5 === chosenMd5);
      if (!row) return null;
      row.uses = (Number(row.uses) || 0) + 1;
      row.lastUsed = Date.now();
      saveLibrary(freshLib);
      return row;
    });
    if (persisted) updatedItem = persisted;
  } catch {}
  return toPublicSticker(updatedItem);
}

export function hasExactStickerCodeword(name) {
  const q = String(name || "").trim().toLowerCase();
  if (!q) return false;
  const lib = loadLibrary();
  return lib.items.some((i) => {
    if (!i.md5 || !fs.existsSync(stickerFilePath(i))) return false;
    const id8 = String(i.md5).slice(0, 8).toLowerCase();
    if (id8 === q) return true;
    return [i.name, i.description, ...(Array.isArray(i.tags) ? i.tags : [])]
      .some((t) => String(t || "").trim().toLowerCase() === q);
  });
}
