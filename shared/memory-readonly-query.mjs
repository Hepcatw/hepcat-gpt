import { createHash } from "node:crypto";
import { loadConfig } from "./config.mjs";
import {
  activeAccountId,
  memoryScopeAllowed,
  memoryUserAllowed,
  refreshMemoryAccess,
} from "./memory-access.mjs";
import { validateSourceRefGroup } from "./memory-provenance.mjs";
import { hasSensitiveSecret, parseValidityDateToMs, stripLeadingMemoryTs } from "./memory-v2-helpers.mjs";
import { checkInboundSafety, isBlockedUser } from "./safety-guard.mjs";
import {
  formatShanghaiIso,
  resolveStructuredTimeSpec,
} from "./shanghai-time.mjs";
import {
  extractSearchTokens,
  isFtsAvailable,
  searchFtsVisible,
  syncMemoryFtsForScopes,
} from "./memory-search-fts.mjs";
import { sampleDate, dateWire } from "./memory-date-wire.mjs";
import { computeEventEffectiveEnd, computeEventLifecycle } from "./memory-lifecycle.mjs";
import { createRetrievalBotPolicy, normalizeBotIdList } from "./memory-retrieval-bot-policy.mjs";
import { validateAndNormalizeReadonlyToolArgs } from "./memory-tool-schemas.mjs";

const QQ_RE = /^[1-9]\d{4,14}$/;
export const MAX_TOOL_RESPONSE_BYTES = 6000;
const DATE_SCAN_CAP = 6000;

function fold(s) {
  return String(s || "").normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
}

function wellFormedString(str) {
  const s = String(str ?? "");
  return typeof s.toWellFormed === "function" ? s.toWellFormed() : s;
}

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function sanitizeWellFormedDeep(val) {
  if (typeof val === "string") return wellFormedString(val);
  if (Array.isArray(val)) return val.map(sanitizeWellFormedDeep);
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = sanitizeWellFormedDeep(v);
    }
    return out;
  }
  return val;
}

function clipChars(str, maxChars) {
  const s = wellFormedString(str);
  if (s.length <= maxChars) return { text: s, clipped: false };
  const chars = Array.from(s);
  if (chars.length <= maxChars) return { text: s, clipped: false };
  return { text: `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`, clipped: true };
}

function sanitizeHistoryEntries(rawHistory, maxChars = 160) {
  const arr = Array.isArray(rawHistory) ? rawHistory : [];
  const entries = [];
  let clipped = false;
  for (const entry of arr) {
    if (typeof entry === "string") {
      const sn = safeSnippetTracked(entry, maxChars);
      if (!sn.text) continue;
      if (sn.clipped) clipped = true;
      entries.push({ content: sn.text });
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rawText = typeof entry.content === "string"
      ? entry.content
      : (typeof entry.text === "string" ? entry.text : "");
    const sn = safeSnippetTracked(rawText, maxChars);
    if (!sn.text) continue;
    if (sn.clipped) clipped = true;
    const clean = { content: sn.text };
    if (Number.isFinite(Number(entry.at)) && Number(entry.at) > 0) {
      clean.at = Number(entry.at);
    }
    if (typeof entry.status === "string" && entry.status.trim()) {
      const stSn = safeSnippetTracked(entry.status, 32);
      if (stSn.text) {
        clean.status = stSn.text;
        if (stSn.clipped) clipped = true;
      }
    }
    entries.push(clean);
  }
  return { entries, clipped };
}

function isCurrentFactRow(row, nowMs = Date.now()) {
  if (!row || Number(row.obsolete) !== 0 || Number(row.superseded_by) > 0 || Number(row.revocation_fence) > 0) {
    return false;
  }
  if (row.valid_until) {
    const end = parseValidityDateToMs(row.valid_until, nowMs, true);
    if (end && nowMs > end) return false;
  }
  if (row.valid_from) {
    const vf = parseValidityDateToMs(row.valid_from, nowMs, false);
    if (vf && vf > nowMs) return false;
  }
  return true;
}

function safeSnippetTracked(text, maxChars = 220) {
  const clean = stripLeadingMemoryTs(String(text || "")).replace(/\s+/g, " ").trim();
  if (!clean || hasSensitiveSecret(clean) || checkInboundSafety(clean).blocked) {
    return { text: "", clipped: false };
  }
  return clipChars(clean, maxChars);
}

function safeSnippet(text, maxChars = 220) {
  return safeSnippetTracked(text, maxChars).text;
}

function utf8JsonBytes(obj) {
  return Buffer.byteLength(JSON.stringify(obj), "utf8");
}

function stripTimelineMeta(items) {
  if (!Array.isArray(items)) return items;
  return items.map((item) => {
    if (!item || typeof item !== "object" || !Object.hasOwn(item, "_prio")) return item;
    const { _prio, ...rest } = item;
    return rest;
  });
}

function dropLowestPriorityItem(arr, { protectEdges = false } = {}) {
  if (!Array.isArray(arr) || !arr.length) return false;
  if (arr.length === 1) {
    arr.pop();
    return true;
  }
  const hasPrio = arr.some(x => x && typeof x === "object" && Number.isFinite(x._prio));
  if (hasPrio) {
    let minPrio = Infinity;
    let victimIdx = -1;
    const start = protectEdges && arr.length > 2 ? 1 : 0;
    const end = protectEdges && arr.length > 2 ? arr.length - 1 : arr.length;
    for (let i = start; i < end; i++) {
      const p = Number(arr[i]?._prio ?? 1);
      if (p < minPrio || (p === minPrio && i > victimIdx)) {
        minPrio = p;
        victimIdx = i;
      }
    }
    if (victimIdx >= 0) {
      arr.splice(victimIdx, 1);
      return true;
    }
  }
  if (protectEdges && arr.length > 2) {
    arr.splice(Math.floor(arr.length / 2), 1);
    return true;
  }
  arr.pop();
  return true;
}

function mergeAdjacentBuckets(buckets, maxBuckets) {
  if (!Array.isArray(buckets) || buckets.length <= maxBuckets) return buckets;
  const target = Math.max(1, Math.trunc(maxBuckets));
  const merged = buckets.map(b => ({ ...b }));
  while (merged.length > target) {
    let bestIdx = 0;
    let bestSum = Infinity;
    for (let i = 0; i + 1 < merged.length; i++) {
      const sum = (Number(merged[i].totalCount) || 0) + (Number(merged[i + 1].totalCount) || 0);
      if (sum < bestSum) {
        bestSum = sum;
        bestIdx = i;
      }
    }
    const a = merged[bestIdx];
    const b = merged[bestIdx + 1];
    merged.splice(bestIdx, 2, {
      startIso: a.startIso,
      endIso: b.endIso,
      totalCount: (Number(a.totalCount) || 0) + (Number(b.totalCount) || 0),
      sampledCount: (Number(a.sampledCount) || 0) + (Number(b.sampledCount) || 0),
      firstLogId: a.firstLogId,
      lastLogId: b.lastLogId,
    });
  }
  return merged;
}

function recountBucketSamples(buckets, timeline) {
  if (!Array.isArray(buckets) || !buckets.length) return buckets;
  const items = Array.isArray(timeline) ? timeline : [];
  for (const b of buckets) {
    delete b.startMs;
    delete b.endMs;
    b.sampledCount = 0;
  }
  if (buckets.length === 1) {
    buckets[0].sampledCount = items.length;
    return buckets;
  }
  for (const item of items) {
    const iso = typeof item?.atIso === "string" ? item.atIso : "";
    const id = Number(item?.id);
    let matched = -1;
    if (iso) {
      for (let i = 0; i < buckets.length; i++) {
        const b = buckets[i];
        const inStart = !b.startIso || iso >= b.startIso;
        const inEnd = !b.endIso || (i === buckets.length - 1 ? iso <= b.endIso : iso < b.endIso);
        if (inStart && inEnd) { matched = i; break; }
      }
    }
    if (matched < 0 && Number.isFinite(id)) {
      for (let i = 0; i < buckets.length; i++) {
        const b = buckets[i];
        if (Number.isFinite(b.firstLogId) && Number.isFinite(b.lastLogId) && id >= b.firstLogId && id <= b.lastLogId) {
          matched = i;
          break;
        }
      }
    }
    if (matched < 0) matched = buckets.length - 1;
    buckets[matched].sampledCount += 1;
  }
  return buckets;
}

function buildDateCoverageNote(cov) {
  const scanned = Number(cov.scannedVisibleMessages ?? cov.totalVisibleMessages ?? 0);
  const shown = Number(cov.sampledMessages ?? 0);
  const botFiltered = Number(cov.otherBotFilteredCount ?? 0);
  const botSuffix = botFiltered > 0 ? `（已自动略过 ${botFiltered} 条其他机器人输出）` : "";
  const cursorHint = cov.nextAfterCreatedAt > 0
    ? `afterCreatedAt=${cov.nextAfterCreatedAt}, afterLogId=${cov.nextAfterLogId}, snapshotMaxLogId=${cov.snapshotMaxLogId}`
    : `afterLogId=${cov.nextAfterLogId}`;

  if (cov.isContinuationPage) {
    if (cov.scanTruncated) {
      return `续页扫描再次触及 ${DATE_SCAN_CAP} 条上限，本页基于当前分片 ${scanned} 条返回 ${shown} 条${botSuffix}，可用 ${cursorHint} 继续翻页（非完整时间段）。`;
    }
    if (cov.pageFullCoverage) {
      return `本页返回剩余 ${shown} 条可见消息${botSuffix}，已到达快照末尾；此前页面包含抽样或分片，不能视为已阅读完整时间段。`;
    }
    return `续页当前分片有 ${scanned} 条可见消息，返回 ${shown} 条${botSuffix}，已到达快照末尾但不能视为已阅读完整时间段。`;
  }
  if (cov.scanTruncated) {
    return `该时间段超过 ${DATE_SCAN_CAP} 条扫描上限，当前仅基于前 ${scanned} 条可见消息返回 ${shown} 条${botSuffix}，可用 ${cursorHint} 继续翻页。`;
  }
  if (!shown && botFiltered > 0 && (botFiltered + Number(cov.mediaOnlyCount ?? 0)) >= scanned) {
    return `该时间段 ${scanned} 条可见消息中已略过 ${botFiltered} 条其他机器人输出，未发现普通成员有效文本发言。`;
  }
  if (cov.fullCoverage) {
    return cov.textTruncated
      ? `已返回该时间段全部 ${shown} 条可见消息（部分较长正文已缩略）。`
      : "已返回该时间段全部可见消息。";
  }
  if (cov.budgetTrimmed) {
    return `受 ${MAX_TOOL_RESPONSE_BYTES} 字节上限限制，该时间段 ${scanned} 条可见消息中当前返回 ${shown} 条${botSuffix}，切勿宣称已读完全部细节；可缩小 timeSpec 查看更多原话或按 logId 取证。`;
  }
  return `该时间段共有 ${scanned} 条可见消息，当前返回 ${shown} 条线程与低频保护抽样${botSuffix}，切勿宣称已读完全部细节；可缩小 timeSpec 查看更多原话或按 logId 取证。`;
}

/**
 * Enforces a strict UTF-8 JSON byte cap across ALL return paths of ALL 4 read-only memory tools
 * (including early returns: not_found, ambiguous, identity, error) so responses always stay inline
 * while keeping valid structured JSON, honest coverage/truncation flags, and consistent bucket counts.
 */
export function enforceToolPayloadBudget(toolName, payload, { maxBytes = MAX_TOOL_RESPONSE_BYTES, rawAllLogs = null } = {}) {
  if (!payload || typeof payload !== "object") return payload;
  const limit = Math.max(1024, Math.trunc(Number(maxBytes) || MAX_TOOL_RESPONSE_BYTES));
  const stripInternal = (obj) => {
    if (!obj || typeof obj !== "object") return obj;
    if (Array.isArray(obj.timeline) && obj.timeline.some(x => x && Object.hasOwn(x, "_prio"))) {
      return { ...obj, timeline: stripTimelineMeta(obj.timeline) };
    }
    return obj;
  };
  const fast = stripInternal(payload);
  const fastJson = JSON.stringify(fast);
  if (Buffer.byteLength(fastJson, "utf8") <= limit) {
    if (!LONE_SURROGATE_RE.test(fastJson)) return fast;
    const cleaned = sanitizeWellFormedDeep(fast);
    if (utf8JsonBytes(cleaned) <= limit) return cleaned;
  }

  const out = sanitizeWellFormedDeep(structuredClone(payload));
  const dropped = {};
  let bucketCap = 6;
  const recordDrop = (key, count = 1) => {
    if (count > 0) dropped[key] = (dropped[key] || 0) + count;
  };
  const markTextTruncated = () => {
    out.textTruncated = true;
    if (out.coverage && typeof out.coverage === "object") out.coverage.textTruncated = true;
  };
  const syncMeta = ({ compactNote = false } = {}) => {
    out.budgetTrimmed = true;
    if (out.coverage && typeof out.coverage === "object") {
      out.coverage.budgetTrimmed = true;
      if (Array.isArray(out.timeline)) {
        out.coverage.sampledMessages = out.timeline.length;
        const scannedTotal = Number(out.coverage.scannedVisibleMessages ?? out.coverage.totalVisibleMessages ?? out.timeline.length);
        const pageFull = Boolean(
          !out.coverage.scanTruncated &&
          !(dropped.timeline > 0) &&
          out.timeline.length >= scannedTotal,
        );
        out.coverage.pageFullCoverage = pageFull;
        out.coverage.fullCoverage = Boolean(!out.coverage.isContinuationPage && pageFull);
        if (Array.isArray(rawAllLogs) && rawAllLogs.length && Array.isArray(out.coverage.timeBuckets) && out.coverage.timeBuckets.length > 0) {
          out.coverage.timeBuckets = buildBuckets(rawAllLogs, out.timeline, bucketCap);
        } else if (Array.isArray(out.coverage.timeBuckets) && out.coverage.timeBuckets.length > 0) {
          out.coverage.timeBuckets = mergeAdjacentBuckets(out.coverage.timeBuckets, bucketCap);
          recountBucketSamples(out.coverage.timeBuckets, out.timeline);
        }
      }
      if (Object.keys(dropped).length) out.coverage.dropped = { ...dropped };
      out.coverage.note = compactNote
        ? (out.coverage.isContinuationPage
          ? `续页返回 ${out.coverage.sampledMessages}/${Number(out.coverage.scannedVisibleMessages ?? out.coverage.totalVisibleMessages ?? out.coverage.sampledMessages)} 条，不代表已读完全部时间段。`
          : out.coverage.fullCoverage
          ? `已返回全部 ${out.coverage.sampledMessages} 条（正文已缩略）。`
          : `受字节上限限制仅返回 ${out.coverage.sampledMessages}/${Number(out.coverage.scannedVisibleMessages ?? out.coverage.totalVisibleMessages ?? out.coverage.sampledMessages)} 条，非完整记录。`)
        : buildDateCoverageNote(out.coverage);
    } else if (Object.keys(dropped).length) {
      out.dropped = { ...dropped };
    }
  };
  const exportClean = (opts) => {
    syncMeta(opts);
    return stripInternal(out);
  };
  const fits = (opts) => utf8JsonBytes(exportClean(opts)) <= limit;
  const clipListField = (arr, field, maxChars, markItemTrunc = false) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (!item || typeof item[field] !== "string") continue;
      const c = clipChars(item[field], maxChars);
      if (c.clipped) {
        item[field] = c.text;
        if (markItemTrunc) item.textTruncated = true;
        markTextTruncated();
      }
    }
  };
  const clipStringArray = (arr, maxChars) => {
    if (!Array.isArray(arr)) return;
    for (let i = 0; i < arr.length; i++) {
      if (typeof arr[i] !== "string") continue;
      const c = clipChars(arr[i], maxChars);
      if (c.clipped) {
        arr[i] = c.text;
        markTextTruncated();
      }
    }
  };
  const boundCommonMetadata = ({
    termCap = 48,
    tagCap = 32,
    birthdayCap = 32,
    nameCap = 40,
    personFieldCap = 80,
  } = {}) => {
    clipStringArray(out.topicTerms, termCap);
    if (out.person && typeof out.person === "object") {
      if (typeof out.person.birthday === "string") {
        const c = clipChars(out.person.birthday, birthdayCap);
        if (c.clipped) { out.person.birthday = c.text; markTextTruncated(); }
      }
      clipStringArray(out.person.tags, tagCap);
      for (const f of ["displayName", "roomName", "nickname", "alias", "relationship", "handle"]) {
        if (typeof out.person[f] === "string") {
          const c = clipChars(out.person[f], personFieldCap);
          if (c.clipped) { out.person[f] = c.text; markTextTruncated(); }
        }
      }
    }
    clipListField(out.logs, "senderName", nameCap);
    if (Array.isArray(out.logs)) {
      for (const hit of out.logs) {
        if (Array.isArray(hit?.surroundingContext)) {
          clipListField(hit.surroundingContext, "senderName", nameCap);
        }
      }
    }
    clipListField(out.timeline, "senderName", nameCap);
    clipListField(out.coverage?.topSpeakers, "name", nameCap);
    clipListField(out.memories, "aboutName", nameCap);
  };

  syncMeta();

  // Handle early/non-standard shapes first (error, not_found, ambiguous, identity) without mutating their status!
  if (out.ok === false || out.status === "not_found" || out.status === "ambiguous" || out.purpose === "identity") {
    if (typeof out.personRef === "string") {
      const c = clipChars(out.personRef, 120);
      if (c.clipped) { out.personRef = c.text; markTextTruncated(); }
    }
    if (typeof out.hint === "string") {
      const c = clipChars(out.hint, 200);
      if (c.clipped) { out.hint = c.text; markTextTruncated(); }
    }
    if (typeof out.note === "string") {
      const c = clipChars(out.note, 140);
      if (c.clipped) { out.note = c.text; markTextTruncated(); }
    }
    if (Array.isArray(out.candidates)) {
      for (const f of ["displayName", "roomName", "nickname"]) clipListField(out.candidates, f, 48);
      while (out.candidates.length > 2 && !fits()) {
        out.candidates.pop();
        recordDrop("candidates", 1);
      }
    }
    boundCommonMetadata();
    if (fits()) return exportClean();
  }

  // Stage 1: compact verbose fields first without dropping primary evidence IDs.
  boundCommonMetadata();
  if (fits()) return exportClean();

  if (toolName === "memory_query_by_date") {
    bucketCap = 6;
    if (Array.isArray(out.coverage?.topSpeakers) && out.coverage.topSpeakers.length > 5) {
      recordDrop("topSpeakers", out.coverage.topSpeakers.length - 5);
      out.coverage.topSpeakers = out.coverage.topSpeakers.slice(0, 5);
    }
    clipListField(out.timeline, "text", 72);
    clipListField(out.memories, "content", 110);
    if (fits()) return exportClean();

    bucketCap = 4;
    if (fits({ compactNote: true })) return exportClean({ compactNote: true });
  } else if (toolName === "memory_query_event") {
    if (Array.isArray(out.logs)) {
      out.logs.forEach((hit, idx) => {
        if (!Array.isArray(hit.surroundingContext)) return;
        if (idx >= 3) {
          delete hit.surroundingContext;
        } else {
          hit.surroundingContext = hit.surroundingContext.slice(0, 2);
          clipListField(hit.surroundingContext, "text", 80);
        }
      });
    }
    if (Array.isArray(out.memories)) {
      for (const m of out.memories) {
        if (Array.isArray(m.history)) {
          if (m.history.length > 2) {
            m.history = m.history.slice(-2);
            markTextTruncated();
          }
          clipListField(m.history, "content", 120);
        }
      }
    }
    clipListField(out.logs, "text", 140);
    clipListField(out.memories, "content", 150);
    if (fits()) return exportClean();

    if (Array.isArray(out.logs)) {
      for (const hit of out.logs) delete hit.surroundingContext;
    }
    if (Array.isArray(out.memories)) {
      for (const m of out.memories) delete m.history;
    }
    if (fits()) return exportClean();
  } else if (toolName === "memory_query_person") {
    if (typeof out.wikiCard === "string" && out.wikiCard) {
      const c = clipChars(out.wikiCard, 700);
      if (c.clipped) { out.wikiCard = c.text; markTextTruncated(); }
    }
    clipListField(out.recentMessages, "text", 110);
    clipListField(out.memories, "content", 140);
    clipListField(out.relations, "quote", 60);
    if (fits()) return exportClean();

    if (typeof out.wikiCard === "string" && out.wikiCard) {
      const c = clipChars(out.wikiCard, 420);
      if (c.clipped) { out.wikiCard = c.text; markTextTruncated(); }
    }
    if (Array.isArray(out.person?.tags) && out.person.tags.length > 12) {
      recordDrop("tags", out.person.tags.length - 12);
      out.person.tags = out.person.tags.slice(0, 12);
    }
    if (Array.isArray(out.relations) && out.relations.length > 6) {
      recordDrop("relations", out.relations.length - 6);
      out.relations = out.relations.slice(0, 6);
    }
    if (Array.isArray(out.recentMessages) && out.recentMessages.length > 8) {
      recordDrop("recentMessages", out.recentMessages.length - 8);
      out.recentMessages = out.recentMessages.slice(-8);
    }
    if (fits()) return exportClean();
  } else if (toolName === "memory_query_evidence") {
    clipListField(out.logs, "text", 180, true);
    clipListField(out.memories, "content", 180, true);
    if (fits()) return exportClean();

    clipListField(out.logs, "text", 110, true);
    clipListField(out.memories, "content", 110, true);
    if (fits()) return exportClean();
  }

  // Stage 2: iteratively drop lowest-priority items until within UTF-8 hard cap.
  // For queryByDate, merge buckets down to 2 before dropping timeline items, keeping full-window span!
  if (toolName === "memory_query_by_date" && !fits({ compactNote: true })) {
    bucketCap = 2;
    if (fits({ compactNote: true })) return exportClean({ compactNote: true });
  }
  const shrinkPlan =
    toolName === "memory_query_by_date"
      ? [
          { get: () => out.memories, key: "memories", min: 1 },
          { get: () => out.timeline, key: "timeline", min: 1, protectEdges: true },
          { get: () => out.memories, key: "memories", min: 0 },
          { get: () => out.coverage?.topSpeakers, key: "topSpeakers", min: 0 },
          { get: () => out.coverage?.timeBuckets, key: "timeBuckets", min: 0 },
          { get: () => out.timeline, key: "timeline", min: 0 },
        ]
      : toolName === "memory_query_event"
      ? [
          { get: () => out.logs, key: "logs", min: 3 },
          { get: () => out.memories, key: "memories", min: 3 },
          { get: () => out.logs, key: "logs", min: 1 },
          { get: () => out.memories, key: "memories", min: 1 },
          { get: () => out.logs, key: "logs", min: 0 },
          { get: () => out.memories, key: "memories", min: 0 },
        ]
      : toolName === "memory_query_person"
      ? [
          { get: () => out.relations, key: "relations", min: 0 },
          { get: () => out.recentMessages, key: "recentMessages", min: 2 },
          { get: () => out.memories, key: "memories", min: 4 },
          { get: () => out.recentMessages, key: "recentMessages", min: 0 },
          { get: () => out.memories, key: "memories", min: 1 },
          { get: () => out.memories, key: "memories", min: 0 },
        ]
      : [
          { get: () => out.logs, key: "logs", min: 1 },
          { get: () => out.memories, key: "memories", min: 1 },
          { get: () => out.logs, key: "logs", min: 0 },
          { get: () => out.memories, key: "memories", min: 0 },
        ];

  const useCompactNote = toolName === "memory_query_by_date";
  for (let step = 0; step < 300 && !fits({ compactNote: useCompactNote }); step++) {
    let shrank = false;
    for (const rule of shrinkPlan) {
      const arr = rule.get();
      if (Array.isArray(arr) && arr.length > rule.min) {
        dropLowestPriorityItem(arr, { protectEdges: Boolean(rule.protectEdges) });
        recordDrop(rule.key, 1);
        shrank = true;
        break;
      }
    }
    if (!shrank) break;
  }
  if (fits({ compactNote: useCompactNote })) return exportClean({ compactNote: useCompactNote });

  // Stage 3: tight string floor for adversarial long single fields.
  for (const cap of [90, 60, 40, 24]) {
    if (typeof out.personRef === "string" && out.personRef) {
      const c = clipChars(out.personRef, cap);
      if (c.clipped) { out.personRef = c.text; markTextTruncated(); }
    }
    if (typeof out.wikiCard === "string" && out.wikiCard) {
      const c = clipChars(out.wikiCard, cap);
      if (c.clipped) { out.wikiCard = c.text; markTextTruncated(); }
    }
    if (typeof out.note === "string" && out.note) out.note = clipChars(out.note, cap).text;
    boundCommonMetadata({
      termCap: Math.min(48, cap),
      tagCap: Math.min(32, cap),
      birthdayCap: Math.min(32, cap),
      nameCap: Math.min(40, cap),
      personFieldCap: cap,
    });
    if (Array.isArray(out.topicTerms) && out.topicTerms.length > 6 && cap <= 40) {
      recordDrop("topicTerms", out.topicTerms.length - 6);
      out.topicTerms = out.topicTerms.slice(0, 6);
    }
    if (out.person && typeof out.person === "object") {
      if (typeof out.person.impression === "string" && out.person.impression) {
        const c = clipChars(out.person.impression, cap);
        if (c.clipped) { out.person.impression = c.text; markTextTruncated(); }
      }
      if (Array.isArray(out.person.tags) && out.person.tags.length > 4) out.person.tags = out.person.tags.slice(0, 4);
    }
    clipListField(out.timeline, "text", cap);
    clipListField(out.timeline, "senderName", Math.min(24, cap));
    clipListField(out.memories, "content", cap);
    clipListField(out.logs, "text", cap);
    clipListField(out.recentMessages, "text", cap);
    clipListField(out.relations, "text", cap);
    if (fits({ compactNote: useCompactNote })) return exportClean({ compactNote: useCompactNote });
  }

  return {
    ok: false,
    reason: "response_too_large",
    budgetTrimmed: true,
    ...(out.status ? { status: out.status } : {}),
    ...(Object.keys(dropped).length ? { dropped } : {}),
    note: "结果超出 6000 字节上限且无法在保真范围内压缩，请缩小查询范围或改查单条证据 ID。",
  };
}

function parseJsonSafe(raw, fallback) {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function resolveOwnerGroupScopes(db, botId) {
  let cfg = null;
  try { cfg = loadConfig(); } catch {}
  const left = new Set(
    (Array.isArray(cfg?.memoryLeftGroups) ? cfg.memoryLeftGroups : [])
      .map((g) => String(g || "").trim())
      .filter(Boolean),
  );
  const scopes = new Set();
  const addGroupScope = (scope) => {
    const s = String(scope || "").trim();
    if (!s.startsWith("group:") || s.endsWith(":work")) return;
    const gid = s.slice("group:".length);
    if (!gid || left.has(gid) || !memoryScopeAllowed(s)) return;
    scopes.add(s);
  };
  for (const g of Array.isArray(cfg?.allowedGroups) ? cfg.allowedGroups : []) {
    const gid = String(g || "").trim();
    if (gid) addGroupScope(`group:${gid}`);
  }
  if (cfg?.allowAllGroups && db && botId) {
    try {
      // Discover candidate group:* keys via covering index on raw tables (avoiding 300k-row correlated view subqueries);
      // addGroupScope enforces !left.has(gid) && memoryScopeAllowed(s), and downstream queries read through authorized views.
      for (const r of db.prepare("SELECT DISTINCT chat_key FROM chat_log WHERE bot_id=? AND chat_key >= 'group:' AND chat_key < 'group;' AND memory_visible!=0").all(botId)) {
        addGroupScope(r.chat_key);
      }
      for (const r of db.prepare("SELECT DISTINCT scope FROM memories WHERE bot_id=? AND scope >= 'group:' AND scope < 'group;' AND obsolete=0").all(botId)) {
        addGroupScope(r.scope);
      }
    } catch {}
  }
  return [...scopes];
}

/**
 * Validates server-injected turn context against live DB access state.
 * Never trusts model-supplied botId, scope, or requesterId.
 */
function verifyTurnContext(ctx) {
  if (!ctx || !ctx.db) return { ok: false, reason: "missing_context" };
  const db = ctx.db;
  refreshMemoryAccess(db);
  const liveBot = activeAccountId(db);
  const botId = String(ctx.botId || "").trim();
  if (!liveBot || !botId || liveBot !== botId) {
    return { ok: false, reason: "account_changed_or_unavailable" };
  }
  const chatKey = String(ctx.chatKey || "").trim();
  if (!chatKey || chatKey.endsWith(":work") || !memoryScopeAllowed(chatKey)) {
    return { ok: false, reason: "scope_not_allowed" };
  }
  const requesterId = String(ctx.requesterId || "").trim();
  const requesterIds = [...new Set([
    ...(Array.isArray(ctx.requesterIds) ? ctx.requesterIds : []),
    ...(requesterId ? [requesterId] : []),
  ].map(id => String(id || "").trim()).filter(Boolean))];
  for (const rid of requesterIds) {
    if (!memoryUserAllowed(rid) || isBlockedUser(rid)) {
      return { ok: false, reason: "requester_blocked" };
    }
  }
  if (typeof ctx.isRevisionStale === "function" && ctx.isRevisionStale()) {
    return { ok: false, reason: "turn_stale" };
  }
  const isGroup = chatKey.startsWith("group:");
  const isPrivate = chatKey.startsWith("private:");
  const ownerQQ = String(ctx.ownerQQ || "").trim();
  const isOwnerPrivate = Boolean(isPrivate && ownerQQ && chatKey === `private:${ownerQQ}`);
  const privatePeer = isPrivate ? chatKey.slice("private:".length) : "";

  let allowedScopes;
  if (Array.isArray(ctx.allowedScopes) && ctx.allowedScopes.length) {
    allowedScopes = ctx.allowedScopes.filter(s => memoryScopeAllowed(s) && !String(s || "").endsWith(":work"));
    if (isGroup) {
      allowedScopes = allowedScopes.filter(s => s === chatKey);
    } else if (isPrivate && !isOwnerPrivate && privatePeer) {
      const allowedPrivate = new Set([chatKey, `user:${privatePeer}`]);
      allowedScopes = allowedScopes.filter(s => allowedPrivate.has(s));
    } else if (isOwnerPrivate) {
      const ownerGroupScopes = resolveOwnerGroupScopes(db, botId);
      allowedScopes = [...new Set([...allowedScopes, ...ownerGroupScopes])];
    }
  } else if (isGroup) {
    allowedScopes = [chatKey];
  } else if (isOwnerPrivate && privatePeer) {
    const ownerGroupScopes = resolveOwnerGroupScopes(db, botId);
    allowedScopes = [chatKey, `user:${privatePeer}`, "global", ...ownerGroupScopes];
  } else if (isPrivate && privatePeer) {
    allowedScopes = [chatKey, `user:${privatePeer}`];
  } else {
    allowedScopes = [chatKey];
  }
  allowedScopes = [...new Set(allowedScopes)];
  if (!allowedScopes.length) {
    return { ok: false, reason: "scope_not_allowed" };
  }
  const logScopes = isOwnerPrivate
    ? [...new Set([chatKey, ...allowedScopes.filter(s => (s.startsWith("group:") || s.startsWith("private:")) && !s.endsWith(":work"))])]
    : [chatKey];

  return {
    ok: true,
    db,
    botId,
    chatKey,
    isGroup,
    isPrivate,
    isOwnerPrivate,
    privatePeer,
    ownerQQ,
    requesterId,
    requesterIds,
    allowedScopes,
    logScopes,
    configuredBotIds: normalizeBotIdList(ctx.memoryOtherBotIds, ctx.ignoredBotIds),
    nowMs: Number.isFinite(Number(ctx.nowMs)) ? Number(ctx.nowMs) : Date.now(),
  };
}

function isTargetAllowedInContext(v, uid) {
  const id = String(uid || "").trim();
  if (!QQ_RE.test(id)) return false;
  if (id === v.botId) return false;
  if (!memoryUserAllowed(id) || isBlockedUser(id)) return false;
  // Privacy rule: outside owner's private DM, NEVER disclose owner personal profile/memories.
  if (!v.isOwnerPrivate && v.ownerQQ && id === v.ownerQQ) return false;
  // In a non-owner private DM, only allow the DM peer themselves.
  if (v.isPrivate && !v.isOwnerPrivate && id !== v.privatePeer) return false;
  return true;
}

function isMemoryRowAllowedInContext(v, r) {
  if (!r) return false;
  const about = String(r.about_qq || "").trim();
  if (!v.isOwnerPrivate && v.ownerQQ && about === v.ownerQQ) return false;
  if (v.isPrivate && !v.isOwnerPrivate) {
    if (r.scope === "global" && about !== v.privatePeer) return false;
    if (about && about !== v.privatePeer) return false;
  }
  return true;
}

const EXPECTED_BOT_SENDER_CHAT_VIS_SQL_RE =
  /\(\s*bot_id\s*,\s*sender_id\s*,\s*chat_key\s*\)\s*WHERE\s+memory_visible\s*(?:!=|<>)\s*0\b/i;

function hasChatBotSenderVisIndex(v) {
  if (typeof v._hasBotSenderChatVisIdx === "boolean") return v._hasBotSenderChatVisIdx;
  const sql = String(
    v.db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='chat_log' AND name='idx_chat_bot_sender_chat_vis'",
    ).get()?.sql || "",
  );
  v._hasBotSenderChatVisIdx = EXPECTED_BOT_SENDER_CHAT_VIS_SQL_RE.test(sql);
  return v._hasBotSenderChatVisIdx;
}

function hasOutsideScopeProvenance(v, uid, allowedScopeSet) {
  const scopes = [...allowedScopeSet];
  if (!scopes.length) return true;
  const cleanUid = String(uid || "").trim();
  if (!v._outsideProvCache) v._outsideProvCache = new Map();
  const cacheKey = `${cleanUid}\0${scopes.join("\x1f")}`;
  if (v._outsideProvCache.has(cacheKey)) return v._outsideProvCache.get(cacheKey);
  const sph = scopes.map(() => "?").join(",");
  const idxClause = hasChatBotSenderVisIndex(v) ? " INDEXED BY idx_chat_bot_sender_chat_vis" : "";
  const compute = () => {
    const outsideMem = v.db.prepare(
      `SELECT 1 FROM memories WHERE bot_id=? AND about_qq=? AND scope NOT IN (${sph}) AND obsolete=0 LIMIT 1`,
    ).get(v.botId, cleanUid, ...scopes);
    if (outsideMem) return true;
    const outsideField = v.db.prepare(
      `SELECT 1 FROM memory_profile_fields WHERE bot_id=? AND user_id=? AND scope NOT IN (${sph}) AND state IN ('active', 'detached_aged') LIMIT 1`,
    ).get(v.botId, cleanUid, ...scopes);
    if (outsideField) return true;
    // Split chat_key<>? into two strict B-tree range seeks (< and >) explicitly bound
    // to idx_chat_bot_sender_chat_vis so even un-ANALYZEd multi-group DBs never pick idx_chat_roster_cover.
    const outsideLogBefore = v.db.prepare(
      `SELECT 1 FROM chat_log${idxClause} WHERE bot_id=? AND sender_id=? AND memory_visible!=0 AND chat_key<? LIMIT 1`,
    ).get(v.botId, cleanUid, v.chatKey);
    if (outsideLogBefore) return true;
    const outsideLogAfter = v.db.prepare(
      `SELECT 1 FROM chat_log${idxClause} WHERE bot_id=? AND sender_id=? AND memory_visible!=0 AND chat_key>? LIMIT 1`,
    ).get(v.botId, cleanUid, v.chatKey);
    return Boolean(outsideLogAfter);
  };
  const res = compute();
  v._outsideProvCache.set(cacheKey, res);
  return res;
}

/**
 * Reads visible V5 `memory_profile_fields` (`state IN ('active', 'detached_aged')`) scoped strictly
 * to current `chatKey` in groups, `private:<peer>` in non-owner private chats, and authorized scopes
 * in `isOwnerPrivate`.
 */
function loadVisibleProfileFields(v, uid = "") {
  const { db, botId, chatKey, isOwnerPrivate, logScopes } = v;
  const cleanUid = String(uid || "").trim();
  let rows;
  if (isOwnerPrivate) {
    const scopeList = [...new Set(logScopes.filter((s) => memoryScopeAllowed(s) && !String(s).endsWith(":work")))];
    if (cleanUid && memoryScopeAllowed(`private:${cleanUid}`)) {
      scopeList.push(`private:${cleanUid}`);
    }
    const uniqueScopes = [...new Set(scopeList)];
    if (!uniqueScopes.length) return [];
    const sph = uniqueScopes.map(() => "?").join(",");
    rows = cleanUid
      ? db.prepare(`
          SELECT scope, user_id, field, value, primary_log_id, quote, state, source_refs_json, updated_at, said_at
          FROM memory_profile_fields
          WHERE bot_id=? AND user_id=? AND scope IN (${sph}) AND state IN ('active', 'detached_aged') AND value<>''
          ORDER BY updated_at DESC, said_at DESC
        `).all(botId, cleanUid, ...uniqueScopes)
      : db.prepare(`
          SELECT scope, user_id, field, value, primary_log_id, quote, state, source_refs_json, updated_at, said_at
          FROM memory_profile_fields
          WHERE bot_id=? AND scope IN (${sph}) AND state IN ('active', 'detached_aged') AND value<>''
          ORDER BY updated_at DESC, said_at DESC
        `).all(botId, ...uniqueScopes);
  } else {
    rows = cleanUid
      ? db.prepare(`
          SELECT scope, user_id, field, value, primary_log_id, quote, state, source_refs_json, updated_at, said_at
          FROM memory_profile_fields
          WHERE bot_id=? AND user_id=? AND scope=? AND state IN ('active', 'detached_aged') AND value<>''
          ORDER BY updated_at DESC, said_at DESC
        `).all(botId, cleanUid, chatKey)
      : db.prepare(`
          SELECT scope, user_id, field, value, primary_log_id, quote, state, source_refs_json, updated_at, said_at
          FROM memory_profile_fields
          WHERE bot_id=? AND scope=? AND state IN ('active', 'detached_aged') AND value<>''
          ORDER BY updated_at DESC, said_at DESC
        `).all(botId, chatKey);
  }

  const checkLog = db.prepare("SELECT 1 FROM memory_chat_log WHERE bot_id=? AND chat_key=? AND id=?");
  const visible = [];
  for (const r of rows) {
    const targetUid = String(r.user_id || "").trim();
    if (!isTargetAllowedInContext(v, targetUid)) continue;
    if (!memoryScopeAllowed(r.scope) || String(r.scope || "").endsWith(":work")) continue;
    const val = wellFormedString(r.value || "").trim();
    if (!val || hasSensitiveSecret(val) || checkInboundSafety(val).blocked) continue;
    if (r.state === "active") {
      const lid = Number(r.primary_log_id) || 0;
      if (lid <= 0 || !checkLog.get(botId, r.scope, lid)) continue;
      let refs = [];
      try {
        const parsed = JSON.parse(r.source_refs_json || "[]");
        if (Array.isArray(parsed)) refs = parsed;
      } catch {
        continue;
      }
      if (refs.length > 0 && !validateSourceRefGroup(db, { botId, scope: r.scope, refs }).ok) continue;
    }
    visible.push({
      scope: r.scope,
      userId: targetUid,
      field: String(r.field || "").trim(),
      value: val,
      state: r.state,
      updatedAt: Number(r.updated_at) || 0,
    });
  }
  return visible;
}

function makeEmptyCandidate(userId) {
  return {
    userId,
    names: new Set(),
    roomName: "",
    roomFactName: "",
    nickname: "",
    alias: "",
    relationship: "",
    hasProfile: false,
    hasFacts: false,
    inRoom: false,
  };
}

function addCandidateRoomNameAlias(c, rawSenderName) {
  const rn = String(rawSenderName || "").trim();
  if (!rn) return "";
  c.names.add(rn);
  const base = rn.replace(/[（(][^）)]+[）)]$/u, "").trim();
  if (base) c.names.add(base);
  return rn;
}

function applyRoomNameToCandidate(c, rawSenderName) {
  c.inRoom = true;
  const rn = addCandidateRoomNameAlias(c, rawSenderName);
  if (rn) c.roomName = rn;
}

function applyOwnerCrossRoomSpeakerNames(v, uid, ensureFn, distinctChatsStmt, probeRoomStmt, allowedLogScopeSet) {
  const chatRows = distinctChatsStmt.all(v.botId, uid);
  let bestAt = -1;
  let bestId = -1;
  let bestName = "";
  const ownDmKey = `private:${uid}`;
  for (const cr of chatRows) {
    const ck = String(cr.chat_key || "").trim();
    if (!ck || ck.endsWith(":work") || (!allowedLogScopeSet.has(ck) && ck !== ownDmKey) || !memoryScopeAllowed(ck)) continue;
    const hit = probeRoomStmt.get(ck, v.botId, uid);
    if (!hit) continue;
    const c = ensureFn();
    if (!c) return;
    c.inRoom = true;
    const rn = addCandidateRoomNameAlias(c, hit.sender_name);
    const at = Number(hit.created_at) || 0;
    const id = Number(hit.id) || 0;
    if (rn && (at > bestAt || (at === bestAt && id > bestId))) {
      bestAt = at;
      bestId = id;
      bestName = rn;
    }
  }
  if (bestName) {
    const c = ensureFn();
    if (c) c.roomName = bestName;
  }
}

function applyProfileFieldToCandidate(c, f) {
  c.hasProfile = true;
  if (f.field === "nickname") {
    if (!c.nickname) c.nickname = f.value;
    c.names.add(f.value);
  } else if (f.field === "handle") {
    c.names.add(f.value);
  } else if (f.field === "relationship") {
    if (!c.relationship) c.relationship = f.value;
  } else if (f.field === "alias") {
    if (!c.alias) c.alias = f.value;
    for (const a of f.value.split(/[,，、/|]/u)) {
      const clean = a.trim();
      if (clean) c.names.add(clean);
    }
  }
}

function applyProfileRowToCandidate(v, c, p, targetScopeSet) {
  c.hasProfile = true;
  if (!v.isOwnerPrivate && hasOutsideScopeProvenance(v, c.userId, targetScopeSet)) return;
  if (p.nickname) { c.nickname = wellFormedString(p.nickname); c.names.add(c.nickname); }
  if (p.handle) c.names.add(wellFormedString(p.handle));
  if (p.relationship) c.relationship = wellFormedString(p.relationship);
  if (p.alias) {
    c.alias = wellFormedString(p.alias);
    for (const a of p.alias.split(/[,，、/|]/u)) {
      const clean = a.trim();
      if (clean) c.names.add(clean);
    }
  }
}

/**
 * O(1) point-lookup fast path when personRef is a direct numeric QQ ID.
 * Avoids scanning all other group members while preserving 100% identical visibility semantics.
 */
function resolveSingleVisibleCandidate(v, uid) {
  if (!isTargetAllowedInContext(v, uid)) return null;
  if (v._roomCandidatesMap) return v._roomCandidatesMap.get(uid) || null;

  const { db, botId, chatKey, isGroup, isOwnerPrivate, allowedScopes } = v;
  const ph = allowedScopes.map(() => "?").join(",");
  let c = null;
  const ensure = () => {
    if (!c) c = makeEmptyCandidate(uid);
    return c;
  };

  if (isOwnerPrivate) {
    const idxClause = hasChatBotSenderVisIndex(v) ? " INDEXED BY idx_chat_bot_sender_chat_vis" : "";
    const distinctChatsStmt = db.prepare(
      `SELECT DISTINCT chat_key FROM chat_log${idxClause} WHERE bot_id=? AND sender_id=? AND memory_visible!=0`,
    );
    const probeRoomStmt = db.prepare(
      "SELECT sender_name, created_at, id FROM memory_chat_log WHERE chat_key=? AND bot_id=? AND sender_id=? AND is_bot=0 ORDER BY created_at DESC, id DESC LIMIT 1",
    );
    applyOwnerCrossRoomSpeakerNames(v, uid, ensure, distinctChatsStmt, probeRoomStmt, new Set(v.logScopes));
  } else {
    const latestSpeakerRow = db.prepare(
      "SELECT sender_name FROM memory_chat_log WHERE chat_key=? AND bot_id=? AND sender_id=? AND is_bot=0 ORDER BY created_at DESC, id DESC LIMIT 1",
    ).get(chatKey, botId, uid);
    if (latestSpeakerRow) {
      applyRoomNameToCandidate(ensure(), latestSpeakerRow.sender_name);
    }
  }

  const factRows = db.prepare(`
    SELECT DISTINCT about_name, subject
    FROM accessible_facts
    WHERE bot_id=? AND about_qq=? AND scope IN (${ph}) AND obsolete=0 AND source!='diary' AND superseded_by=0 AND revocation_fence=0
  `).all(botId, uid, ...allowedScopes);
  for (const r of factRows) {
    const target = ensure();
    target.hasFacts = true;
    const aboutName = wellFormedString(r.about_name || "").trim();
    const subj = wellFormedString(r.subject || "").trim();
    if (aboutName) {
      target.names.add(aboutName);
      if (!target.roomFactName) target.roomFactName = aboutName;
    }
    if (subj) {
      target.names.add(subj);
      if (!target.roomFactName) target.roomFactName = subj;
    }
  }

  const visibleFields = loadVisibleProfileFields(v, uid);
  for (const f of visibleFields) {
    applyProfileFieldToCandidate(ensure(), f);
  }

  if (isOwnerPrivate || c !== null || (v.isPrivate && uid === v.privatePeer)) {
    const p = db.prepare("SELECT * FROM accessible_profiles WHERE bot_id=? AND user_id=?").get(botId, uid);
    if (p) {
      const targetScopeSet = isGroup ? new Set([chatKey]) : new Set(allowedScopes);
      applyProfileRowToCandidate(v, ensure(), p, targetScopeSet);
    }
  }

  return c;
}

/**
 * Builds and caches the visible candidate roster for name/alias resolution within a single turn call.
 * Uses covering-index DISTINCT sender_id + per-speaker LIMIT 1 probe instead of scanning 100k+ rows in GROUP BY.
 */
function getRoomCandidatesMap(v) {
  if (v._roomCandidatesMap) return v._roomCandidatesMap;

  const { db, botId, chatKey, isGroup, isOwnerPrivate, allowedScopes } = v;
  const ph = allowedScopes.map(() => "?").join(",");
  const candidates = new Map();
  const ensure = (uid) => {
    const id = String(uid || "").trim();
    if (!isTargetAllowedInContext(v, id)) return null;
    if (!candidates.has(id)) candidates.set(id, makeEmptyCandidate(id));
    return candidates.get(id);
  };

  // 1) Distinct speakers from covering index + per-room ordered LIMIT 1 visibility/name check on memory_chat_log
  if (isOwnerPrivate) {
    const idxClause = hasChatBotSenderVisIndex(v) ? " INDEXED BY idx_chat_bot_sender_chat_vis" : "";
    const rawSids = db.prepare(
      "SELECT DISTINCT sender_id FROM chat_log WHERE bot_id=? AND is_bot=0 AND memory_visible=1",
    ).all(botId);
    const distinctChatsStmt = db.prepare(
      `SELECT DISTINCT chat_key FROM chat_log${idxClause} WHERE bot_id=? AND sender_id=? AND memory_visible!=0`,
    );
    const probeRoomStmt = db.prepare(
      "SELECT sender_name, created_at, id FROM memory_chat_log WHERE chat_key=? AND bot_id=? AND sender_id=? AND is_bot=0 ORDER BY created_at DESC, id DESC LIMIT 1",
    );
    const allowedLogScopeSet = new Set(v.logScopes);
    for (const row of rawSids) {
      const sid = String(row.sender_id || "").trim();
      if (!isTargetAllowedInContext(v, sid)) continue;
      applyOwnerCrossRoomSpeakerNames(v, sid, () => ensure(sid), distinctChatsStmt, probeRoomStmt, allowedLogScopeSet);
    }
  } else {
    const rawSids = db.prepare(
      "SELECT DISTINCT sender_id FROM chat_log WHERE bot_id=? AND chat_key=? AND is_bot=0 AND memory_visible=1",
    ).all(botId, chatKey);
    const probeLatest = db.prepare(
      "SELECT sender_name FROM memory_chat_log WHERE chat_key=? AND bot_id=? AND sender_id=? AND is_bot=0 ORDER BY created_at DESC, id DESC LIMIT 1",
    );
    for (const row of rawSids) {
      const sid = String(row.sender_id || "").trim();
      if (!isTargetAllowedInContext(v, sid)) continue;
      const hit = probeLatest.get(chatKey, botId, sid);
      if (!hit) continue;
      const c = ensure(sid);
      if (c) applyRoomNameToCandidate(c, hit.sender_name);
    }
  }

  // 2) Visible active facts in allowedScopes
  const factPeople = db.prepare(`
    SELECT DISTINCT about_qq, about_name, subject
    FROM accessible_facts
    WHERE bot_id=? AND scope IN (${ph}) AND obsolete=0 AND source!='diary' AND superseded_by=0 AND revocation_fence=0 AND about_qq<>''
  `).all(botId, ...allowedScopes);
  for (const r of factPeople) {
    const c = ensure(r.about_qq);
    if (!c) continue;
    c.hasFacts = true;
    const aboutName = wellFormedString(r.about_name || "").trim();
    const subj = wellFormedString(r.subject || "").trim();
    if (aboutName) {
      c.names.add(aboutName);
      if (!c.roomFactName) c.roomFactName = aboutName;
    }
    if (subj) {
      c.names.add(subj);
      if (!c.roomFactName) c.roomFactName = subj;
    }
  }

  // 2.5) Visible V5 memory_profile_fields strictly scoped to current room / authorized scopes
  const visibleProfileFields = loadVisibleProfileFields(v);
  for (const f of visibleProfileFields) {
    const c = ensure(f.userId);
    if (!c) continue;
    applyProfileFieldToCandidate(c, f);
  }

  // 3) Enrich ONLY already-scoped visible candidates (or all accessible_profiles in owner DM)
  const profiles = db.prepare("SELECT * FROM accessible_profiles WHERE bot_id=?").all(botId);
  const targetScopeSet = isGroup ? new Set([chatKey]) : new Set(allowedScopes);
  for (const p of profiles) {
    const uid = String(p.user_id || "").trim();
    if (!isOwnerPrivate && !candidates.has(uid)) {
      if (!(v.isPrivate && uid === v.privatePeer)) continue;
    }
    const c = ensure(uid);
    if (!c) continue;
    applyProfileRowToCandidate(v, c, p, targetScopeSet);
  }

  v._roomCandidatesMap = candidates;
  return candidates;
}

/**
 * Resolves a personRef (QQ or name/alias/room card) strictly within visible rows of (botId, allowedScopes).
 * Returns { status: "resolved", userId, displayName } | { status: "ambiguous", candidates } | { status: "not_found" }.
 */
function resolveVisiblePerson(v, personRef) {
  const raw = String(personRef || "").trim();
  if (!raw) return { status: "not_found", candidates: [] };

  // Direct QQ match: O(1) point lookup for target uid without scanning full room roster
  const qqMatch = raw.match(/^(?:@)?(\d{5,15})$/);
  if (qqMatch) {
    const uid = qqMatch[1];
    const found = resolveSingleVisibleCandidate(v, uid);
    if (!found) return { status: "not_found", candidates: [] };
    return {
      status: "resolved",
      userId: found.userId,
      displayName: found.roomName || found.nickname || found.roomFactName || found.userId,
      candidate: found,
    };
  }

  const candidates = getRoomCandidatesMap(v);

  // Exact folded name/alias match first, then substring containment fallback (with ambiguity guard)
  const needle = fold(raw);
  const exactMatches = [];
  const partialMatches = [];
  for (const c of candidates.values()) {
    const foldedNames = [...c.names].map(fold).filter(Boolean);
    if (foldedNames.includes(needle)) {
      exactMatches.push(c);
    } else if (needle.length >= 2 && foldedNames.some(n => n.includes(needle) || (n.length >= 2 && needle.includes(n)))) {
      partialMatches.push(c);
    }
  }

  const hits = exactMatches.length ? exactMatches : partialMatches;
  if (!hits.length) return { status: "not_found", candidates: [] };
  if (hits.length === 1) {
    const c = hits[0];
    return {
      status: "resolved",
      userId: c.userId,
      displayName: c.roomName || c.nickname || c.roomFactName || c.userId,
      candidate: c,
    };
  }
  return {
    status: "ambiguous",
    candidates: hits.slice(0, 8).map(c => ({
      userId: c.userId,
      displayName: c.roomName || c.nickname || c.roomFactName || c.userId,
      roomName: c.roomName || "",
      nickname: c.nickname || "",
    })),
  };
}

/**
 * Checks whether an account-level user_profiles.wiki_card is safe to disclose inside the current scope.
 * Prevents cross-group / private-to-group Wiki card leakage (Codex Trap #3).
 */
function resolveScopedWikiCard(v, profileRow) {
  if (!profileRow || !String(profileRow.wiki_card || "").trim()) {
    return { wikiCard: "", wikiUpdatedAt: 0, wikiCardScoped: false, textTruncated: false, reason: "empty" };
  }
  const cardSn = safeSnippetTracked(profileRow.wiki_card, 1200);
  const card = cardSn.text;
  if (!card) return { wikiCard: "", wikiUpdatedAt: 0, wikiCardScoped: false, textTruncated: false, reason: "filtered" };
  const updatedAt = Number(profileRow.wiki_updated_at) || 0;

  // Owner private DM may view compiled cards across scopes.
  // Non-owner private DMs MUST still verify wiki_sources_json against allowedScopes so cross-group cards never leak!
  if (v.isOwnerPrivate) {
    return { wikiCard: card, wikiUpdatedAt: updatedAt, wikiCardScoped: true, textTruncated: cardSn.clipped, reason: "owner_private_scope" };
  }

  // In public groups and non-owner private DMs: verify EVERY source in wiki_sources_json belongs strictly to
  // allowed target scope(s), is owned by this user, and is currently valid (not obsolete/superseded/fenced/expired).
  const targetScopes = v.isGroup ? new Set([v.chatKey]) : new Set(v.allowedScopes);
  const sources = parseJsonSafe(profileRow.wiki_sources_json, []);
  if (Array.isArray(sources) && sources.length > 0) {
    const validIds = sources.map(s => Number(s?.id)).filter(id => Number.isInteger(id) && id > 0);
    if (!validIds.length || validIds.length !== sources.length) {
      return { wikiCard: "", wikiUpdatedAt: 0, wikiCardScoped: false, textTruncated: false, reason: "unverified_sources" };
    }
    const uniqueSourceIds = [...new Set(validIds)];
    const ph = uniqueSourceIds.map(() => "?").join(",");
    const rows = v.db.prepare(
      `SELECT id, scope, about_qq, speaker_qq, obsolete, superseded_by, revocation_fence, valid_from, valid_until
       FROM memories WHERE bot_id=? AND id IN (${ph})`,
    ).all(v.botId, ...uniqueSourceIds);
    const targetUid = String(profileRow.user_id || "").trim();
    const allInScope = rows.length === uniqueSourceIds.length && rows.every(r =>
      targetScopes.has(r.scope) &&
      String(r.about_qq || "").trim() === targetUid &&
      Number(r.obsolete) === 0 &&
      Number(r.superseded_by) === 0 &&
      Number(r.revocation_fence) === 0 &&
      isCurrentFactRow(r, v.nowMs) &&
      memoryScopeAllowed(r.scope) &&
      memoryUserAllowed(r.speaker_qq) &&
      isMemoryRowAllowedInContext(v, r),
    );
    if (allInScope) {
      return {
        wikiCard: card,
        wikiUpdatedAt: updatedAt,
        wikiCardScoped: true,
        textTruncated: cardSn.clipped,
        reason: v.isGroup ? "verified_group_sources" : "verified_private_sources",
      };
    }
    return { wikiCard: "", wikiUpdatedAt: 0, wikiCardScoped: false, textTruncated: false, reason: "cross_scope_sources_withheld" };
  }

  // Legacy card without wiki_sources_json: ONLY allow if user has ZERO active memories/logs outside target scope(s)
  // for this bot account (fail-closed otherwise).
  if (!hasOutsideScopeProvenance(v, String(profileRow.user_id), targetScopes)) {
    return { wikiCard: card, wikiUpdatedAt: updatedAt, wikiCardScoped: true, textTruncated: cardSn.clipped, reason: "single_room_provenance" };
  }
  return { wikiCard: "", wikiUpdatedAt: 0, wikiCardScoped: false, textTruncated: false, reason: "mixed_room_provenance_withheld" };
}

/**
 * Tool 1: memory_query_person
 * Answers profile, introduction and identity questions.
 */
function queryPersonRaw(ctx, {
  personRef = "",
  purpose = "intro", // "identity" | "intro" | "topic"
  facets = [],
  maxRecent = 12,
} = {}) {
  const v = verifyTurnContext(ctx);
  if (!v.ok) return { ok: false, reason: v.reason };

  const rawPurpose = purpose === undefined || purpose === null ? "intro" : String(purpose).trim();
  if (!["identity", "intro", "topic"].includes(rawPurpose)) {
    return { ok: false, reason: "invalid_purpose" };
  }
  const cleanPurpose = rawPurpose;

  const cleanPersonRef = String(personRef ?? "").trim();
  if (!cleanPersonRef) {
    return {
      ok: false,
      reason: "missing_person_ref",
      hint: "Required parameter personRef (QQ number or visible nickname) was empty; pass { personRef: '<QQ or nickname>', purpose: 'intro' }.",
    };
  }

  const resolved = resolveVisiblePerson(v, cleanPersonRef);
  if (resolved.status === "not_found") {
    return { ok: true, status: "not_found", personRef: cleanPersonRef };
  }
  if (resolved.status === "ambiguous") {
    return {
      ok: true,
      status: "ambiguous",
      personRef: cleanPersonRef,
      candidates: resolved.candidates,
      note: "群内存在多个重名或近名成员，请先向用户确认具体指哪一位，切勿猜测。",
    };
  }

  const uid = resolved.userId;
  const cand = resolved.candidate;
  const { db, botId, chatKey, isGroup, allowedScopes } = v;
  const profileRow = db.prepare("SELECT * FROM accessible_profiles WHERE bot_id=? AND user_id=?").get(botId, uid) || null;
  const targetScopeSet = isGroup ? new Set([chatKey]) : new Set(allowedScopes);
  const hasCrossRoomProvenance = !v.isOwnerPrivate && hasOutsideScopeProvenance(v, uid, targetScopeSet);
  const scopedFieldRows = loadVisibleProfileFields(v, uid);
  const scopedByField = new Map();
  const scopedImpressions = [];
  for (const f of scopedFieldRows) {
    if (f.field === "impression") {
      if (!scopedImpressions.includes(f.value)) scopedImpressions.push(f.value);
    } else if (!scopedByField.has(f.field)) {
      scopedByField.set(f.field, f.value);
    }
  }
  const manualFields = new Set(Array.isArray(parseJsonSafe(profileRow?.owner_fields_json, [])) ? parseJsonSafe(profileRow?.owner_fields_json, []) : []);
  const pickProfileField = (field) => {
    const scopedVal = scopedByField.get(field) || "";
    if (hasCrossRoomProvenance) return wellFormedString(scopedVal);
    const profVal = wellFormedString(profileRow?.[field] || "");
    if (manualFields.has(field) && profVal) return profVal;
    return profVal || wellFormedString(scopedVal);
  };

  const roomSafeDisplayName = wellFormedString(cand.roomName || scopedByField.get("nickname") || cand.roomFactName || uid);
  const identity = hasCrossRoomProvenance
    ? {
        userId: uid,
        displayName: roomSafeDisplayName,
        roomName: wellFormedString(cand.roomName || ""),
        ...(scopedByField.get("nickname") ? { nickname: wellFormedString(scopedByField.get("nickname")) } : {}),
        ...(scopedByField.get("alias") ? { alias: wellFormedString(scopedByField.get("alias")) } : {}),
        ...(scopedByField.get("relationship") ? { relationship: wellFormedString(scopedByField.get("relationship")) } : {}),
        ...(scopedByField.get("handle") ? { handle: wellFormedString(scopedByField.get("handle")) } : {}),
      }
    : {
        userId: uid,
        displayName: wellFormedString(cand.roomName || pickProfileField("nickname") || cand.roomFactName || uid),
        roomName: wellFormedString(cand.roomName || ""),
        nickname: pickProfileField("nickname"),
        alias: pickProfileField("alias"),
        relationship: pickProfileField("relationship"),
        handle: pickProfileField("handle"),
      };

  if (cleanPurpose === "identity") {
    return {
      ok: true,
      status: "resolved",
      purpose: "identity",
      person: {
        userId: uid,
        displayName: identity.displayName,
        roomName: identity.roomName,
        ...(identity.nickname ? { nickname: identity.nickname } : {}),
        ...(identity.alias ? { alias: identity.alias } : {}),
      },
    };
  }

  let textTruncated = false;
  const relations=[];
  const scopes=v.isOwnerPrivate?[...allowedScopes,""]:[chatKey];
  const lookup=db.prepare("SELECT sender_name FROM memory_chat_log WHERE bot_id=? AND chat_key=? AND sender_id=? AND sender_name<>'' ORDER BY id DESC LIMIT 1");
  const candidateNames = isGroup && !hasCrossRoomProvenance
    ? [...new Set([cand.roomName, cand.roomFactName].filter(Boolean))]
    : [];
  let hasUnlinkedNameRelation = false;
  if (candidateNames.length > 0) {
    const cSlots = candidateNames.map(() => "?").join(",");
    hasUnlinkedNameRelation = Boolean(
      db.prepare(
        `SELECT 1 FROM accessible_relations WHERE bot_id=? AND obsolete=0 AND chat_key=?
         AND ((obj_qq='' AND obj_name IN (${cSlots})) OR (subj_qq='' AND subj_name IN (${cSlots}))) LIMIT 1`,
      ).get(botId, chatKey, ...candidateNames, ...candidateNames),
    );
  }
  const fallback = hasUnlinkedNameRelation
    ? candidateNames.filter((n) => {
        const hit = resolveVisiblePerson(v, n);
        return hit.status === "resolved" && hit.userId === uid;
      })
    : [];
  const names=fallback.length?fallback:[""];
  const slots=names.map(()=>"?").join(",");
  const relRows=db.prepare(`SELECT * FROM accessible_relations WHERE bot_id=? AND obsolete=0
    AND chat_key IN (${scopes.map(()=>"?").join(",")}) AND (subj_qq=? OR obj_qq=? OR
      (obj_qq='' AND obj_name IN (${slots})) OR (subj_qq='' AND subj_name IN (${slots})))
    ORDER BY id DESC LIMIT 20`).all(botId,...scopes,uid,uid,...names,...names);
  for(const r of relRows) {
    if(!v.isOwnerPrivate && v.ownerQQ && [r.subj_qq,r.obj_qq,r.speaker_qq].includes(v.ownerQQ)) continue;
    if(v.isPrivate && !v.isOwnerPrivate && [r.subj_qq,r.obj_qq].some(id=>id&&id!==v.privatePeer)) continue;
    for(const side of ["subj","obj"]) {
      const id=r[side+"_qq"];
      const label=id && lookup.get(botId,r.chat_key,id)?.sender_name;
      if(label && !hasSensitiveSecret(label)&&!checkInboundSafety(label).blocked) r[side+"_name"]=label;
    }
    const textSn = safeSnippetTracked(`${r.subj_name} ${r.pred} ${r.obj_name}`, 120);
    if (!textSn.text) continue;
    if (textSn.clipped) textTruncated = true;
    const quoteSn = safeSnippetTracked(r.quote, 90);
    if (quoteSn.clipped) textTruncated = true;
    relations.push({ id: r.id, subjQQ:r.subj_qq,objQQ:r.obj_qq,text: textSn.text, ...(quoteSn.text ? { quote: quoteSn.text } : {}) });
  }

  const ph = allowedScopes.map(() => "?").join(",");
  const memRows = db.prepare(`
    SELECT id, scope, subject, about_qq, about_name, speaker_qq, content, status, tier, importance, source,
           said_at, created_at, valid_from, valid_until
    FROM accessible_facts
    WHERE bot_id=? AND about_qq=? AND scope IN (${ph}) AND obsolete=0 AND source!='diary' AND superseded_by=0 AND revocation_fence=0
    ORDER BY tier ASC, COALESCE(NULLIF(said_at,0), created_at) DESC, id DESC
    LIMIT 45
  `).all(botId, uid, ...allowedScopes);

  const facetTokens = (Array.isArray(facets) ? facets : [facets])
    .flatMap(f => extractSearchTokens(f));

  const memories = [];
  for (const r of memRows) {
    if (!isMemoryRowAllowedInContext(v, r)) continue;
    const contentSn = safeSnippetTracked(r.content, 200);
    const content = contentSn.text;
    if (!content) continue;
    if (contentSn.clipped) textTruncated = true;
    const saidAt = Number(r.said_at || r.created_at) || 0;
    const item = {
      id: r.id,
      scope: r.scope,
      content,
      status: r.status || "fact",
      tier: Number(r.tier) || 0,
      saidAt,
      saidAtIso: saidAt ? formatShanghaiIso(saidAt) : "",
      ...(r.valid_from ? { validFrom: r.valid_from } : {}),
      ...(r.valid_until ? { validUntil: r.valid_until } : {}),
    };
    if (facetTokens.length) {
      const hay = fold(content);
      item._facetHits = facetTokens.filter(t => hay.includes(t)).length;
    }
    memories.push(item);
  }
  if (cleanPurpose === "topic" && facetTokens.length) {
    memories.sort((a, b) => (b._facetHits || 0) - (a._facetHits || 0) || b.saidAt - a.saidAt);
  }
  const cleanMemories = memories.slice(0, 28).map(({ _facetHits, ...rest }) => rest);

  // Scoped wiki card (with anti-cross-group leak protection)
  const wikiInfo = resolveScopedWikiCard(v, profileRow);
  if (wikiInfo.textTruncated) textTruncated = true;



  // Recent visible substantive messages in this scope (prioritizing post-wiki / post-cursor updates)
  const parsedMaxRecent = maxRecent === undefined || maxRecent === null ? 12 : Number(maxRecent);
  const safeMaxRecent = Math.max(0, Math.min(25, Number.isFinite(parsedMaxRecent) ? Math.trunc(parsedMaxRecent) : 12));
  const recentLogs = [];
  const ownerLogPh = v.logScopes.map(() => "?").join(",");
  if (safeMaxRecent > 0) {
    const afterTs = wikiInfo.wikiCardScoped && wikiInfo.wikiUpdatedAt > 0 ? wikiInfo.wikiUpdatedAt : 0;
    const logSql = isGroup
      ? `SELECT id, sender_name, text, created_at, reply_to_id FROM memory_chat_log
         WHERE bot_id=? AND chat_key=? AND sender_id=? AND is_bot=0
         ORDER BY created_at DESC, id DESC LIMIT ?`
      : v.isOwnerPrivate
      ? `SELECT id, chat_key, sender_name, text, created_at, reply_to_id FROM memory_chat_log
         WHERE bot_id=? AND sender_id=? AND is_bot=0 AND chat_key IN (${ownerLogPh})
         ORDER BY created_at DESC, id DESC LIMIT ?`
      : `SELECT id, chat_key, sender_name, text, created_at, reply_to_id FROM memory_chat_log
         WHERE bot_id=? AND sender_id=? AND is_bot=0 AND chat_key=?
         ORDER BY created_at DESC, id DESC LIMIT ?`;
    const logParams = isGroup
      ? [botId, chatKey, uid, safeMaxRecent * 3]
      : (v.isOwnerPrivate ? [botId, uid, ...v.logScopes, safeMaxRecent * 3] : [botId, uid, chatKey, safeMaxRecent * 3]);
    const rawLogs = db.prepare(logSql).all(...logParams);
    for (const l of rawLogs) {
      const sn = safeSnippetTracked(l.text, 180);
      const text = sn.text;
      if (!text || text.length < 3 || text.startsWith("/")) continue;
      if (sn.clipped) textTruncated = true;
      recentLogs.push({
        id: l.id,
        saidAt: Number(l.created_at) || 0,
        saidAtIso: l.created_at ? formatShanghaiIso(Number(l.created_at)) : "",
        afterWiki: afterTs > 0 ? Number(l.created_at) > afterTs : undefined,
        text,
      });
      if (recentLogs.length >= safeMaxRecent) break;
    }
    recentLogs.reverse();
  }

  const totalLogsRow = db.prepare(
    v.isOwnerPrivate
      ? `SELECT COUNT(*) AS n, MAX(created_at) AS latest FROM memory_chat_log WHERE bot_id=? AND sender_id=? AND is_bot=0 AND chat_key IN (${ownerLogPh})`
      : "SELECT COUNT(*) AS n, MAX(created_at) AS latest FROM memory_chat_log WHERE bot_id=? AND chat_key=? AND sender_id=? AND is_bot=0",
  ).get(...(v.isOwnerPrivate ? [botId, uid, ...v.logScopes] : [botId, chatKey, uid]));

  // Final revision recheck before returning
  if (typeof ctx.isRevisionStale === "function" && ctx.isRevisionStale()) {
    return { ok: false, reason: "turn_stale" };
  }

  const scopedImpText = scopedImpressions.join("；");
  const rawImp = hasCrossRoomProvenance
    ? scopedImpText
    : (manualFields.has("impression") && profileRow?.impression
      ? String(profileRow.impression)
      : (!isGroup && profileRow?.impression
        ? (scopedImpText && !String(profileRow.impression).includes(scopedImpText)
          ? `${profileRow.impression}；${scopedImpText}`
          : String(profileRow.impression))
        : scopedImpText));
  const impSn = rawImp ? safeSnippetTracked(rawImp, 200) : { text: "", clipped: false };
  if (impSn.clipped) textTruncated = true;
  const resolvedBirthday = pickProfileField("birthday");
  const rawTags = hasCrossRoomProvenance ? [] : parseJsonSafe(profileRow?.tags_json, []);
  const cleanTags = Array.isArray(rawTags) ? rawTags.map(t => wellFormedString(t)).filter(Boolean) : [];

  return {
    ok: true,
    status: "resolved",
    purpose: cleanPurpose,
    ...(textTruncated ? { textTruncated: true } : {}),
    person: hasCrossRoomProvenance
      ? {
          ...identity,
          ...(resolvedBirthday ? { birthday: resolvedBirthday } : {}),
          ...(impSn.text ? { impression: impSn.text } : {}),
        }
      : {
          ...identity,
          ...(resolvedBirthday ? { birthday: resolvedBirthday } : {}),
          tags: cleanTags,
          ...(impSn.text ? { impression: impSn.text } : {}),
        },
    wikiCard: wikiInfo.wikiCard,
    wikiUpdatedAtIso: wikiInfo.wikiUpdatedAt ? formatShanghaiIso(wikiInfo.wikiUpdatedAt) : "",
    wikiCardScoped: wikiInfo.wikiCardScoped,
    ...(wikiInfo.wikiCardScoped ? {} : { wikiCardNote: wikiInfo.reason }),
    memories: cleanMemories,
    relations,
    recentMessages: recentLogs,
    stats: {
      totalVisibleMemories: cleanMemories.length,
      totalVisibleLogsInScope: Number(totalLogsRow?.n) || 0,
      latestLogIso: totalLogsRow?.latest ? formatShanghaiIso(Number(totalLogsRow.latest)) : "",
    },
  };
}

export function queryPerson(ctx, args = {}) {
  const norm = validateAndNormalizeReadonlyToolArgs("memory_query_person", args);
  if (!norm.ok) return norm;
  return enforceToolPayloadBudget("memory_query_person", queryPersonRaw(ctx, norm.args));
}

function buildBuckets(allRows, sampledRows, maxBuckets = 6) {
  if (!allRows.length) return [];
  const sampledSet = new Set(sampledRows.map(r => r.id));
  const minTs = Number(allRows[0].created_at) || 0;
  const maxTs = Number(allRows[allRows.length - 1].created_at) || minTs;
  const span = Math.max(1, maxTs - minTs);
  const bucketCount = Math.min(Math.max(1, maxBuckets), Math.max(1, Math.ceil(allRows.length / 150)));
  const bucketMs = Math.max(60_000, Math.ceil(span / bucketCount));

  const map = new Map();
  for (const r of allRows) {
    const ts = Number(r.created_at) || minTs;
    const idx = Math.min(bucketCount - 1, Math.max(0, Math.floor((ts - minTs) / bucketMs)));
    if (!map.has(idx)) {
      const bStart = minTs + idx * bucketMs;
      const startIso = formatShanghaiIso(bStart);
      const rawEnd = Math.min(maxTs + 1000, bStart + bucketMs);
      let endIso = formatShanghaiIso(rawEnd);
      if (endIso <= startIso) {
        // Ensure same-minute buckets display a non-zero [start, nextMinute) range.
        endIso = formatShanghaiIso((Math.floor(bStart / 60_000) + 1) * 60_000);
      }
      map.set(idx, {
        startIso,
        endIso,
        totalCount: 0,
        sampledCount: 0,
        firstLogId: r.id,
        lastLogId: r.id,
      });
    }
    const b = map.get(idx);
    b.totalCount += 1;
    if (sampledSet.has(r.id)) b.sampledCount += 1;
    b.lastLogId = r.id;
  }
  return mergeAdjacentBuckets([...map.values()], maxBuckets);
}

/**
 * Tool 2: memory_query_by_date
 * Chronological timeline and active-memory lookup over a structured Shanghai (UTC+8) time window.
 * Accepts ONLY structured numeric/enum timeSpec (zero natural-language regex!).
 */
function queryByDateRaw(ctx, {
  purpose = "auto",
  timeSpec = null,
  personRef = "",
  budget = undefined,
  limit = undefined,
  maxLogId = 0,
  snapshotMaxLogId = 0,
  afterLogId = 0,
  afterCreatedAt = 0,
} = {}) {
  const v = verifyTurnContext(ctx);
  if (!v.ok) return { ok: false, reason: v.reason };

  const resolvedTime = resolveStructuredTimeSpec(timeSpec, v.nowMs);
  if (!resolvedTime.ok) {
    return {
      ok: false,
      reason: resolvedTime.reason,
      hint: "timeSpec must be a non-empty structured object with one form: { date: 'YYYY-MM-DD', dayPart? }, { year, month, day, dayPart? }, { unit: 'day'|'week'|'month', offset, weekday?, dayPart? }, or { startMs, endMs }",
    };
  }

  let personFilter = null;
  if (personRef) {
    const rp = resolveVisiblePerson(v, personRef);
    if (rp.status === "ambiguous") {
      return { ok: true, status: "ambiguous", candidates: rp.candidates };
    }
    if (rp.status === "not_found") {
      return { ok: true, status: "not_found", personRef };
    }
    personFilter = rp.userId;
  }

  const { db, botId, chatKey, isGroup, allowedScopes } = v;
  const { startMs, endMs, dayKey, endDayKey } = resolvedTime;
  const ph = allowedScopes.map(() => "?").join(",");
  const botPolicy = createRetrievalBotPolicy({
    db,
    botId,
    ownerQQ: v.ownerQQ,
    requesterIds: v.requesterIds,
    resolvedPersonId: personFilter || "",
    allowedScopes,
    configuredBotIds: v.configuredBotIds,
  });

  // Snapshot boundary for stable pagination
  const snapshotRow = db.prepare(
    "SELECT COALESCE(MAX(id), 0) AS maxId FROM memory_chat_log WHERE bot_id=? AND chat_key=?",
  ).get(botId, chatKey);
  const liveMaxId = Number(snapshotRow?.maxId) || 0;
  const reqCeiling = Number(snapshotMaxLogId) > 0 ? Number(snapshotMaxLogId) : (Number(maxLogId) > 0 ? Number(maxLogId) : 0);
  const ceilingId = reqCeiling > 0 ? Math.min(reqCeiling, liveMaxId) : liveMaxId;
  const floorId = Math.max(0, Math.trunc(Number(afterLogId) || 0));
  const rawAfterTs = Number(afterCreatedAt);
  let cursorCreatedAt = Number.isSafeInteger(rawAfterTs) && rawAfterTs > 0 ? rawAfterTs : 0;
  if (!cursorCreatedAt && floorId > 0) {
    const anchorRow = db.prepare(
      "SELECT created_at FROM memory_chat_log WHERE bot_id=? AND chat_key=? AND id=?",
    ).get(botId, chatKey, floorId);
    const ts = Number(anchorRow?.created_at) || 0;
    if (ts >= startMs && ts < endMs) cursorCreatedAt = ts;
  }

  // SQL only prefilters. Date precision, permissions and rank are resolved before limiting.
  const memClauses = [
    "bot_id = ?", `scope IN (${ph})`, "obsolete = 0", "source != 'diary'", "superseded_by = 0", "revocation_fence = 0",
    `((COALESCE(NULLIF(said_at,0),created_at) >= ? AND COALESCE(NULLIF(said_at,0),created_at) < ?)
      OR (event_start_at > 0 AND event_start_at < ?
          AND (event_end_at > ? OR event_start_at > ?))
      OR (valid_from <> '' AND valid_from <= ? AND (valid_from >= ? OR valid_until >= ?))
      OR (valid_until <> '' AND valid_until >= ? AND valid_until <= ?))`,
  ];
  const memParams = [botId, ...allowedScopes, startMs, endMs, endMs, startMs,
    startMs - 86400000, endDayKey, dayKey.slice(0,7), dayKey.slice(0,7), dayKey.slice(0,7), endDayKey];
  if (personFilter) {
    memClauses.push("(about_qq = ? OR speaker_qq = ?)");
    memParams.push(personFilter, personFilter);
  }
  if (!v.isOwnerPrivate && v.ownerQQ) {
    memClauses.push("about_qq != ?");
    memParams.push(v.ownerQQ);
  }
  if (v.isPrivate && !v.isOwnerPrivate) {
    memClauses.push("(about_qq = '' OR about_qq = ?)");
    memParams.push(v.privatePeer);
    memClauses.push("(scope != 'global' OR about_qq = ?)");
    memParams.push(v.privatePeer);
  }
  let textTruncated = false;
  const firstDay = parseValidityDateToMs(dayKey);
  const lastDay = parseValidityDateToMs(endDayKey, v.nowMs, true);
  const onDate = ms => ms >= firstDay && ms <= lastDay;
  const memories = [];
  const versions = new Map();
  const rankCounts = new Map();
  let memoryLimitReached = false;
  let omitted = 0;
  const rows = db.prepare(`
    SELECT id, scope, subject, about_qq, about_name, speaker_qq, content, status,
      said_at, created_at, valid_from, valid_until, event_start_at, event_end_at,
      event_status, original_start_at, event_closed_at, event_close_reason, revocation_fence
    FROM accessible_facts WHERE ${memClauses.join(" AND ")}
    ORDER BY COALESCE(NULLIF(said_at,0), created_at) DESC, id DESC
  `).iterate(...memParams);
  for (const r of rows) {
    if (!isMemoryRowAllowedInContext(v, r)) continue;
    if (botPolicy.excludeMemorySpeaker(r.speaker_qq)) continue;
    const ts = Number(r.said_at || r.created_at);
    const said = ts >= startMs && ts < endMs;
    const event = r.event_start_at > 0 && r.event_start_at < endMs && computeEventEffectiveEnd(r) > startMs;
    const from = parseValidityDateToMs(r.valid_from);
    const until = parseValidityDateToMs(r.valid_until, v.nowMs, true);
    const boundary = !r.event_start_at && (onDate(from) || onDate(until));
    const background = !r.event_start_at && from <= lastDay && until >= firstDay;
    if (!said && !event && !boundary && (!background || purpose === "recap")) continue;
    const lc = computeEventLifecycle(r, v.nowMs);
    if (lc.lifecycle === "revoked") continue;
    const sn = safeSnippetTracked(r.content, 140);
    if (!sn.text) continue;
    const version = createHash("sha256").update(JSON.stringify([botId, allowedScopes, r])).digest("hex");
    if (ctx.seenDateMemories?.has(version)) { omitted++; continue; }
    const priority = said || event || boundary ? 3 : 1;
    const rank = purpose === "schedule" ? (event ? 3 : boundary ? 2 : 1) : (said ? 3 : event ? 2 : 1);
    // Rows arrive newest first. Bound each rank even for a year-long window.
    const tier = priority * 10 + rank;
    const count = rankCounts.get(tier) || 0;
    if (count >= 18) { memoryLimitReached = true; continue; }
    rankCounts.set(tier, count + 1);
    versions.set(r.id, version);
    memories.push({
      id: r.id, scope: r.scope,
      ...(r.about_qq ? { aboutQQ: r.about_qq } : {}),
      ...(r.speaker_qq ? { speakerQQ: r.speaker_qq } : {}),
      aboutName: clipChars(r.about_name || r.subject || "", 32).text,
      content: sn.text, status: r.status || "fact", saidAtIso: formatShanghaiIso(ts),
      ...(r.valid_from ? { validFrom: r.valid_from } : {}),
      ...(r.valid_until ? { validUntil: r.valid_until } : {}),
      ...(r.event_start_at ? { eventStartIso: formatShanghaiIso(r.event_start_at) } : {}),
      ...(r.event_end_at ? { eventEndIso: formatShanghaiIso(r.event_end_at) } : {}),
      ...(lc.hasEvent ? { eventStatus: r.event_status || lc.lifecycle, lifecycle: lc.lifecycle } : {}),
      _prio: priority, _rank: rank,
      _clipped: sn.clipped,
    });
  }
  memories.sort((a,b) => b._prio - a._prio || b._rank - a._rank);
  memoryLimitReached ||= memories.length > 18;
  memories.splice(18);
  textTruncated = memories.some(m => m._clipped);

  // Layer 2: live visible chat_log in [startMs, endMs) ordered strictly by (created_at ASC, id ASC).
  // Composite cursor (created_at, id) guarantees zero skipped/duplicated rows even when IDs are out-of-order
  // relative to created_at or when multiple rows share an identical millisecond timestamp.
  const logClauses = [
    "bot_id = ?",
    "chat_key = ?",
    "created_at >= ?",
    "created_at < ?",
    "id <= ?",
  ];
  const logParams = [botId, chatKey, startMs, endMs, ceilingId];
  if (cursorCreatedAt > 0) {
    logClauses.push("(created_at > ? OR (created_at = ? AND id > ?))");
    logParams.push(cursorCreatedAt, cursorCreatedAt, floorId);
  } else if (floorId > 0) {
    logClauses.push("id > ?");
    logParams.push(floorId);
  }
  if (personFilter) {
    logClauses.push("sender_id = ?");
    logParams.push(personFilter);
  }
  const rawWindowLogs = db.prepare(`
    SELECT id, sender_id, sender_name, message_id, reply_to_id, text, created_at, is_bot
    FROM memory_chat_log
    WHERE ${logClauses.join(" AND ")}
    ORDER BY created_at ASC, id ASC
    LIMIT ${DATE_SCAN_CAP + 1}
  `).all(...logParams);
  const scanTruncated = rawWindowLogs.length > DATE_SCAN_CAP;
  const scannedWindowLogs = scanTruncated ? rawWindowLogs.slice(0, DATE_SCAN_CAP) : rawWindowLogs;
  const lastScanned = scanTruncated && scannedWindowLogs.length ? scannedWindowLogs[scannedWindowLogs.length - 1] : null;
  const nextAfterLogId = lastScanned ? Number(lastScanned.id) || 0 : 0;
  const nextAfterCreatedAt = lastScanned ? Number(lastScanned.created_at) || 0 : 0;
  const allLogs = scannedWindowLogs.filter(r => {
    if (!v.isOwnerPrivate && v.ownerQQ && String(r.sender_id) === v.ownerQQ && (!isGroup || personFilter === v.ownerQQ)) return false;
    if (v.isPrivate && !v.isOwnerPrivate && !r.is_bot && String(r.sender_id) !== v.privatePeer) return false;
    return Boolean(safeSnippet(r.text, 220));
  });

  // Top active speakers summary (exclude self bot, identified bot accounts, and single machine-receipt lines)
  const speakerTally = new Map();
  for (const r of allLogs) {
    if (r.is_bot || botPolicy.isKnownBotAccount(r.sender_id) || botPolicy.classifyLog(r).exclude) continue;
    const key = String(r.sender_id);
    const cur = speakerTally.get(key) || { userId: key, name: r.sender_name || key, count: 0 };
    cur.count += 1;
    if (r.sender_name) cur.name = r.sender_name;
    speakerTally.set(key, cur);
  }
  const topSpeakers = [...speakerTally.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 6);

  const isContinuationPage = Boolean(cursorCreatedAt > 0 || floorId > 0);
  const requestedBudget = budget !== undefined ? Number(budget) : (limit !== undefined ? Number(limit) : 45);
  // Keep inline MCP tool responses comfortably below ACP file-spill thresholds (~8 KB) so restricted
  // group sessions (which cannot call read_file on spill artifacts) always receive the timeline inline.
  const safeBudget = Math.max(10, Math.min(60, Number.isFinite(requestedBudget) && requestedBudget > 0 ? Math.trunc(requestedBudget) : 45));
  const { sampled, bins } = sampleDate(allLogs, safeBudget, startMs, endMs, botPolicy);
  const filteredCandidateCount = bins.reduce((sum, b) => sum + (Array.isArray(b.candidates) ? b.candidates.length : 0), 0);
  const sampledFull = sampled.length >= filteredCandidateCount;
  const otherBotFilteredCount = bins.reduce((sum, b) => sum + (b.otherBot || 0), 0);
  const pageFullCoverage = !scanTruncated && sampledFull;
  const fullCoverage = !isContinuationPage && pageFullCoverage;

  const timeline = sampled.map(r => {
    const sn = safeSnippetTracked(r.text, 90);
    if (sn.clipped) textTruncated = true;
    return {
      id: r.id,
      atIso: formatShanghaiIso(Number(r.created_at) || startMs),
      senderId: r.sender_id,
      senderName: clipChars(r.sender_name || r.sender_id, 32).text,
      ...(r.replyToLogId ? { replyToLogId: r.replyToLogId } : {}),
      ...(r.is_bot ? { isBot: true } : {}),
      ...(r.reply_to_id ? { replyToId: r.reply_to_id } : {}),
      text: sn.text,
      _prio: r._prio || 1,
    };
  });

  if (typeof ctx.isRevisionStale === "function" && ctx.isRevisionStale()) {
    return { ok: false, reason: "turn_stale" };
  }

  const coverage = {
    isContinuationPage,
    pageFullCoverage,
    fullCoverage,
    windowTotalKnown: !isContinuationPage && !scanTruncated,
    scanTruncated,
    hasMore: scanTruncated,
    ...(nextAfterCreatedAt > 0 ? { nextAfterCreatedAt } : {}),
    ...(nextAfterLogId > 0 ? { nextAfterLogId } : {}),
    textTruncated,
    budgetTrimmed: false,
    scannedVisibleMessages: allLogs.length,
    totalVisibleMessages: allLogs.length,
    totalIsLowerBound: scanTruncated || isContinuationPage,
    sampledMessages: timeline.length,
    activeSpeakers: speakerTally.size,
    topSpeakers,
    timeBuckets: buildBuckets(allLogs, timeline),
    mediaOnlyCount: bins.reduce((sum,b) => sum + b.media, 0),
    ...(otherBotFilteredCount > 0 ? { otherBotFilteredCount } : {}),
    ...(omitted ? { omittedDuplicateMemories: omitted } : {}),
    ...(memoryLimitReached ? { memoryLimitReached } : {}),
    snapshotMaxLogId: ceilingId,
    note: "",
  };
  coverage.note = buildDateCoverageNote(coverage);

  return {
    payload: {
      ok: true,
      window: {
        startMs,
        endMs,
        startIso: resolvedTime.startIso,
        endIso: resolvedTime.endIso,
        dayKey,
        endDayKey,
        precision: resolvedTime.precision,
      },
      memories,
      timeline,
      coverage,
    },
    rawAllLogs: allLogs, filteredCandidateCount, bins, versions,
  };
}

// Both representations are projections of the same survivors. Never budget the
// verbose trace first when serving a compact tool response.
function planDate(ctx, args, compact) {
  const raw = queryByDateRaw(ctx, args);
  if (!raw.payload) {
    const result = enforceToolPayloadBudget("memory_query_by_date", raw);
    return { result, wire: result };
  }
  const { payload, bins, versions, rawAllLogs, filteredCandidateCount } = raw;
  const { timeline, memories, coverage } = payload;
  const schedule = args.purpose === "schedule" || timeline.length <= 2;
  if (compact) coverage.topSpeakers = [];
  const dropped = {};
  const clipSteps = [60, 40, 24];
  for (;;) {
    coverage.sampledMessages = timeline.length;
    coverage.pageFullCoverage = !coverage.scanTruncated && timeline.length >= filteredCandidateCount;
    coverage.fullCoverage = !coverage.isContinuationPage && coverage.pageFullCoverage;
    coverage.note = buildDateCoverageNote(coverage);
    if (!compact) coverage.timeBuckets = buildBuckets(rawAllLogs, timeline);
    const result = { ...payload, timeline: stripTimelineMeta(timeline),
      memories: memories.map(({ _prio, _rank, _clipped, ...m }) => m) };
    const wire = compact ? dateWire(result, bins) : result;
    const json = JSON.stringify(wire);
    if (Buffer.byteLength(json) <= MAX_TOOL_RESPONSE_BYTES &&
        (!compact || Buffer.byteLength(JSON.stringify({ content: [{ type: "text", text: json }] })) < 8000)) {
      if (compact) coverage.timeBuckets = buildBuckets(rawAllLogs, timeline);
      return { result, wire, sentVersions: memories.map(m => versions.get(m.id)) };
    }
    let key;
    if (memories.at(-1)?._prio === 1) key = "memories";
    else if (coverage.topSpeakers.length) key = "topSpeakers";
    else if (!schedule && memories.length > 1) key = "memories";
    else if (timeline.length && (schedule || timeline.length > 1 || !memories.length)) key = "timeline";
    else if (memories.length) key = "memories";
    else {
      const error = { ok: false, reason: "response_too_large" };
      return { result: error, wire: error };
    }
    if (key === "timeline" && !schedule && timeline.every(r => r._prio >= 4) && clipSteps.length) {
      const cap = clipSteps.shift();
      for (const row of timeline) {
        const sn = clipChars(row.text, cap);
        if (sn.clipped) coverage.textTruncated = true;
        row.text = sn.text;
      }
      payload.budgetTrimmed = coverage.budgetTrimmed = true;
      continue;
    }
    if (key === "timeline") dropLowestPriorityItem(timeline);
    else (payload[key] ?? coverage[key]).pop();
    dropped[key] = (dropped[key] || 0) + 1;
    coverage.dropped = dropped;
    payload.budgetTrimmed = coverage.budgetTrimmed = true;
  }
}

export function queryByDate(ctx, args = {}) {
  const norm = validateAndNormalizeReadonlyToolArgs("memory_query_by_date", args);
  if (!norm.ok) return norm;
  return planDate(ctx, norm.args, false).result;
}

export function queryByDateTool(ctx, args = {}, seenDateMemories) {
  const norm = validateAndNormalizeReadonlyToolArgs("memory_query_by_date", args);
  if (!norm.ok) {
    return { result: norm, wire: norm, sentVersions: [] };
  }
  return planDate({ ...ctx, seenDateMemories }, norm.args, true);
}

/**
 * Tool 3: memory_query_event
 * Lexical (FTS5) and structured-filter lookup across visible memories and chat logs.
 * Uses FTS5 visible-domain search + speaker-first prioritization + surrounding visible context.
 */
function queryEventRaw(ctx, {
  topicTerms = [],
  personRef = "",
  timeSpec = null,
  includeHistory = true,
  limit = 15,
} = {}) {
  const v = verifyTurnContext(ctx);
  if (!v.ok) return { ok: false, reason: v.reason };

  const cleanTerms = (Array.isArray(topicTerms) ? topicTerms : [topicTerms])
    .map(t => String(t || "").trim())
    .filter(Boolean)
    .slice(0, 12);

  let person = null;
  if (personRef) {
    const rp = resolveVisiblePerson(v, personRef);
    if (rp.status === "ambiguous") {
      return { ok: true, status: "ambiguous", personRef, candidates: rp.candidates };
    }
    if (rp.status === "not_found") {
      return { ok: true, status: "not_found", personRef };
    }
    person = rp;
  }

  let timeRange = null;
  if (timeSpec !== undefined && timeSpec !== null) {
    const rt = resolveStructuredTimeSpec(timeSpec, v.nowMs);
    if (!rt.ok) return { ok: false, reason: rt.reason };
    timeRange = rt;
  }

  if (!cleanTerms.length && !person && !timeRange) {
    return { ok: false, reason: "missing_query_criteria" };
  }

  const { db, botId, chatKey, isGroup, allowedScopes } = v;
  const ftsReady = isFtsAvailable(db);
  const safeLimit = Math.max(1, Math.min(30, Number(limit) || 15));
  const ph = allowedScopes.map(() => "?").join(",");
  const botPolicy = createRetrievalBotPolicy({
    db,
    botId,
    ownerQQ: v.ownerQQ,
    requesterIds: v.requesterIds,
    resolvedPersonId: person?.userId || "",
    allowedScopes,
    configuredBotIds: v.configuredBotIds,
  });

  // Single merged FTS backfill for this entire tool invocation (instead of repeating per sub-query).
  let ftsIncomplete = false;
  if (ftsReady && cleanTerms.length) {
    const syncScopes = [...new Set([...allowedScopes, chatKey])];
    const syncRes = syncMemoryFtsForScopes(db, { botId, scopes: syncScopes, syncMems: true, syncLogs: true });
    ftsIncomplete = Boolean(syncRes?.incomplete);
  }

  // 1) Memories matching topicTerms / person / timeRange (including history_json if requested).
  // Do NOT pre-filter by said_at in FTS5 so future scheduled events spoken earlier are preserved
  // for event-window overlap filtering below; for SQL scans when timeRange is set, push the full
  // 4-way overlap predicate into WHERE before LIMIT so newer out-of-window memories never crowd out historical hits!
  const memTimeClause = timeRange
    ? ` AND (
          (COALESCE(NULLIF(said_at, 0), created_at) >= ? AND COALESCE(NULLIF(said_at, 0), created_at) < ?)
          OR (
            event_start_at > 0
            AND event_start_at < ?
            AND (CASE WHEN event_end_at > event_start_at THEN event_end_at ELSE event_start_at + 86400000 END) > ?
          )
          OR (valid_from <> '' AND valid_from <= ? AND (valid_until = '' OR valid_until >= ?))
          OR (valid_until <> '' AND valid_until >= ? AND valid_until <= ?)
        )`
    : "";
  const memTimeParams = timeRange
    ? [
        timeRange.startMs,
        timeRange.endMs,
        timeRange.endMs,
        timeRange.startMs,
        timeRange.endDayKey,
        timeRange.dayKey,
        timeRange.dayKey,
        timeRange.endDayKey,
      ]
    : [];
  const memTimeOrderPrefix = timeRange
    ? `CASE
         WHEN (COALESCE(NULLIF(said_at, 0), created_at) >= ? AND COALESCE(NULLIF(said_at, 0), created_at) < ?)
           OR (event_start_at > 0 AND event_start_at < ? AND (CASE WHEN event_end_at > event_start_at THEN event_end_at ELSE event_start_at + 86400000 END) > ?)
         THEN 0
         ELSE 1
       END ASC, `
    : "";
  const memTimeOrderParams = timeRange
    ? [timeRange.startMs, timeRange.endMs, timeRange.endMs, timeRange.startMs]
    : [];

  const memMap = new Map();
  if (ftsReady && cleanTerms.length) {
    const ftsRes = searchFtsVisible(db, {
      botId,
      scopes: allowedScopes,
      terms: cleanTerms,
      sourceKind: "mem",
      aboutQQ: person?.userId || "",
      excludeSenderIds: botPolicy.excludedSenderIds,
      startMs: null,
      endMs: null,
      limit: Math.max(safeLimit * 8, 80),
      autoSync: false,
    });
    for (const r of ftsRes.memories) memMap.set(r.id, r);
  }
  // Also always scan target person's own active memories in allowedScopes (bounded, catches paraphrases!)
  if (person) {
    const ownMems = db.prepare(`
      SELECT * FROM accessible_facts
      WHERE bot_id=? AND scope IN (${ph}) AND about_qq=?
        AND obsolete=0 AND source!='diary' AND superseded_by=0 AND revocation_fence=0${memTimeClause}
      ORDER BY ${memTimeOrderPrefix}COALESCE(NULLIF(said_at,0), created_at) DESC, id DESC
      LIMIT 60
    `).all(botId, ...allowedScopes, person.userId, ...memTimeParams, ...memTimeOrderParams);
    for (const r of ownMems) {
      if (botPolicy.excludeMemorySpeaker(r.speaker_qq)) continue;
      if (!memMap.has(r.id)) memMap.set(r.id, r);
    }
  } else if (!ftsReady && cleanTerms.length) {
    // Graceful non-FTS fallback for memories (bounded visible scan)
    const fallbackExcl = botPolicy.excludedSenderIds;
    const fbSql = fallbackExcl.length
      ? `SELECT * FROM accessible_facts
         WHERE bot_id=? AND scope IN (${ph})
           AND obsolete=0 AND source!='diary' AND superseded_by=0 AND revocation_fence=0
           AND COALESCE(speaker_qq, '') NOT IN (${fallbackExcl.map(() => "?").join(",")})${memTimeClause}
         ORDER BY ${memTimeOrderPrefix}COALESCE(NULLIF(said_at,0), created_at) DESC, id DESC
         LIMIT 200`
      : `SELECT * FROM accessible_facts
         WHERE bot_id=? AND scope IN (${ph})
           AND obsolete=0 AND source!='diary' AND superseded_by=0 AND revocation_fence=0${memTimeClause}
         ORDER BY ${memTimeOrderPrefix}COALESCE(NULLIF(said_at,0), created_at) DESC, id DESC
         LIMIT 200`;
    const fbParams = fallbackExcl.length
      ? [botId, ...allowedScopes, ...fallbackExcl, ...memTimeParams, ...memTimeOrderParams]
      : [botId, ...allowedScopes, ...memTimeParams, ...memTimeOrderParams];
    const fallbackMems = db.prepare(fbSql).all(...fbParams);
    for (const r of fallbackMems) {
      if (botPolicy.excludeMemorySpeaker(r.speaker_qq)) continue;
      const hay = fold([r.subject, r.about_name, r.content, r.quote].join(" "));
      if (cleanTerms.some(t => hay.includes(fold(t)))) memMap.set(r.id, r);
    }
  } else if (!cleanTerms.length && timeRange) {
    // Time-window-only query: push overlap predicate directly into SQL WHERE before LIMIT so 1000+ newer
    // out-of-window memories never truncate historical hits, and prioritize direct window/event hits first!
    const timeExcl = botPolicy.excludedSenderIds;
    const timeMemSql = timeExcl.length
      ? `SELECT * FROM accessible_facts
         WHERE bot_id=? AND scope IN (${ph})
           AND obsolete=0 AND source!='diary' AND superseded_by=0 AND revocation_fence=0
           AND COALESCE(speaker_qq, '') NOT IN (${timeExcl.map(() => "?").join(",")})${memTimeClause}
         ORDER BY ${memTimeOrderPrefix}COALESCE(NULLIF(said_at,0), created_at) DESC, id DESC
         LIMIT 200`
      : `SELECT * FROM accessible_facts
         WHERE bot_id=? AND scope IN (${ph})
           AND obsolete=0 AND source!='diary' AND superseded_by=0 AND revocation_fence=0${memTimeClause}
         ORDER BY ${memTimeOrderPrefix}COALESCE(NULLIF(said_at,0), created_at) DESC, id DESC
         LIMIT 200`;
    const timeMemParams = timeExcl.length
      ? [botId, ...allowedScopes, ...timeExcl, ...memTimeParams, ...memTimeOrderParams]
      : [botId, ...allowedScopes, ...memTimeParams, ...memTimeOrderParams];
    for (const r of db.prepare(timeMemSql).all(...timeMemParams)) {
      if (botPolicy.excludeMemorySpeaker(r.speaker_qq)) continue;
      if (!memMap.has(r.id)) memMap.set(r.id, r);
    }
  }

  const queryTokens = cleanTerms.flatMap(extractSearchTokens);
  const scoreText = (text) => {
    const hay = fold(text);
    let score = 0;
    for (const t of cleanTerms) {
      const ft = fold(t);
      if (ft && hay.includes(ft)) score += 4;
    }
    for (const tok of queryTokens) {
      if (tok && hay.includes(tok)) score += 1;
    }
    return score;
  };

  let textTruncated = false;
  const memoryHits = [];
  for (const r of memMap.values()) {
    if (
      Number(r.obsolete) !== 0 ||
      String(r.source || "") === "diary" ||
      Number(r.superseded_by) !== 0 ||
      Number(r.revocation_fence) !== 0
    ) continue;
    if (!isMemoryRowAllowedInContext(v, r)) continue;
    if (botPolicy.excludeMemorySpeaker(r.speaker_qq)) continue;
    const lc = computeEventLifecycle(r, v.nowMs);
    if (lc.lifecycle === "revoked") continue;
    const contentSn = safeSnippetTracked(r.content, 280);
    const content = contentSn.text;
    if (!content) continue;
    if (contentSn.clipped) textTruncated = true;
    const saidAt = Number(r.said_at || r.created_at) || 0;
    const evStart = Number(r.event_start_at) || 0;
    const evEnd = computeEventEffectiveEnd(r);
    const eventOverlaps = Boolean(timeRange && evStart > 0 && evStart < timeRange.endMs && evEnd > timeRange.startMs);
    const saidInWindow = Boolean(timeRange && saidAt >= timeRange.startMs && saidAt < timeRange.endMs);
    if (timeRange && !saidInWindow) {
      const vf = String(r.valid_from || "");
      const vu = String(r.valid_until || "");
      const overlaps = eventOverlaps
        || (vf && vf <= timeRange.endDayKey && (!vu || vu >= timeRange.dayKey))
        || (vu && vu >= timeRange.dayKey && vu <= timeRange.endDayKey);
      if (!overlaps) continue;
    }
    const lexScore = cleanTerms.length ? scoreText(content + " " + (r.quote || "")) : 1;
    if (cleanTerms.length && lexScore === 0) continue;
    const personBoost = person && String(r.about_qq) === person.userId ? 6 : 0;
    const directWindowBoost = timeRange && (saidInWindow || eventOverlaps) ? 4 : 0;
    const histRes = includeHistory ? sanitizeHistoryEntries(parseJsonSafe(r.history_json, []), 160) : { entries: [], clipped: false };
    if (histRes.clipped) textTruncated = true;
    const history = histRes.entries;
    memoryHits.push({
      sourceKind: "memory",
      id: r.id,
      scope: r.scope,
      ...(r.about_qq ? { aboutQQ: r.about_qq } : {}),
      aboutName: wellFormedString(r.about_name || r.subject || ""),
      ...(r.speaker_qq ? { speakerQQ: r.speaker_qq } : {}),
      content,
      status: r.status || "fact",
      tier: Number(r.tier) || 0,
      saidAt,
      saidAtIso: saidAt ? formatShanghaiIso(saidAt) : "",
      ...(r.valid_from ? { validFrom: r.valid_from } : {}),
      ...(r.valid_until ? { validUntil: r.valid_until } : {}),
      ...(Number(r.event_start_at) > 0 ? { eventStartAt: Number(r.event_start_at), eventStartIso: formatShanghaiIso(Number(r.event_start_at)) } : {}),
      ...(Number(r.event_end_at) > 0 ? { eventEndAt: Number(r.event_end_at) } : {}),
      ...(Number(r.original_start_at) > 0 ? { originalStartAt: Number(r.original_start_at), originalStartIso: formatShanghaiIso(Number(r.original_start_at)) } : {}),
      ...(r.event_status ? { eventStatus: r.event_status } : {}),
      lifecycle: lc.lifecycle,
      outcome: lc.outcome,
      ...(Number(r.event_closed_at) > 0 ? { eventClosedAt: Number(r.event_closed_at), eventCloseReason: r.event_close_reason || "" } : {}),
      ...(r.follow_up_closed_reason ? { followUpClosedReason: r.follow_up_closed_reason } : {}),
      ...(history.length ? { history: history.slice(-3) } : {}),
      _score: lexScore + personBoost + directWindowBoost,
    });
  }
  memoryHits.sort((a, b) => b._score - a._score || b.saidAt - a.saidAt);

  // 2) Chat log FTS5 search: speaker-first priority + full-room visible match
  const logMap = new Map();
  const logScopes = v.logScopes;
  let ftsDegraded = false;
  if (cleanTerms.length) {
    if (ftsReady) {
      if (person) {
        const ownLogs = searchFtsVisible(db, {
          botId,
          scopes: logScopes,
          terms: cleanTerms,
          sourceKind: "log",
          senderId: person.userId,
          startMs: timeRange?.startMs ?? null,
          endMs: timeRange?.endMs ?? null,
          limit: 40,
          autoSync: false,
        });
        for (const r of ownLogs.logs) logMap.set(r.id, { row: r, ownSpeaker: true });
      }
      let roomLogs = searchFtsVisible(db, {
        botId,
        scopes: logScopes,
        terms: cleanTerms,
        sourceKind: "log",
        excludeSenderIds: botPolicy.excludedSenderIds,
        startMs: timeRange?.startMs ?? null,
        endMs: timeRange?.endMs ?? null,
        limit: 60,
        autoSync: false,
      });
      let survivingRoomLogs = roomLogs.logs.filter(r => !botPolicy.classifyLog(r).exclude);
      if (roomLogs.logs.length >= 60 && survivingRoomLogs.length < safeLimit) {
        roomLogs = searchFtsVisible(db, {
          botId,
          scopes: logScopes,
          terms: cleanTerms,
          sourceKind: "log",
          excludeSenderIds: botPolicy.excludedSenderIds,
          startMs: timeRange?.startMs ?? null,
          endMs: timeRange?.endMs ?? null,
          limit: 180,
          autoSync: false,
        });
        survivingRoomLogs = roomLogs.logs.filter(r => !botPolicy.classifyLog(r).exclude);
      }
      for (const r of survivingRoomLogs) {
        if (!logMap.has(r.id)) logMap.set(r.id, { row: r, ownSpeaker: Boolean(person && r.sender_id === person.userId) });
      }
    } else {
      ftsDegraded = true;
    }
  } else if (person) {
    // Person + optional timeRange without topicTerms: fetch visible logs by that person
    const sph = logScopes.map(() => "?").join(",");
    const sql = timeRange
      ? `SELECT id, chat_key, sender_id, sender_name, message_id, reply_to_id, text, created_at, is_bot
         FROM memory_chat_log WHERE bot_id=? AND chat_key IN (${sph}) AND sender_id=? AND created_at>=? AND created_at<?
         ORDER BY created_at DESC, id DESC LIMIT 30`
      : `SELECT id, chat_key, sender_id, sender_name, message_id, reply_to_id, text, created_at, is_bot
         FROM memory_chat_log WHERE bot_id=? AND chat_key IN (${sph}) AND sender_id=?
         ORDER BY created_at DESC, id DESC LIMIT 30`;
    const params = timeRange
      ? [botId, ...logScopes, person.userId, timeRange.startMs, timeRange.endMs]
      : [botId, ...logScopes, person.userId];
    for (const r of db.prepare(sql).all(...params)) {
      logMap.set(r.id, { row: r, ownSpeaker: true });
    }
  } else if (timeRange) {
    // Time-window-only query: fetch visible chat logs across authorized logScopes within [startMs, endMs)
    const sph = logScopes.map(() => "?").join(",");
    const excl = botPolicy.excludedSenderIds;
    const exclClause = excl.length ? ` AND sender_id NOT IN (${excl.map(() => "?").join(",")})` : "";
    const timeLogSql = `SELECT id, chat_key, sender_id, sender_name, message_id, reply_to_id, text, created_at, is_bot
       FROM memory_chat_log
       WHERE bot_id=? AND chat_key IN (${sph}) AND created_at>=? AND created_at<?${exclClause}
       ORDER BY created_at DESC, id DESC LIMIT ?`;
    const timeLogParams = [botId, ...logScopes, timeRange.startMs, timeRange.endMs, ...excl, Math.max(safeLimit * 3, 45)];
    for (const r of db.prepare(timeLogSql).all(...timeLogParams)) {
      logMap.set(r.id, { row: r, ownSpeaker: false });
    }
  }

  const logHits = [];
  for (const { row: r, ownSpeaker } of logMap.values()) {
    if (v.isPrivate && !v.isOwnerPrivate && String(r.chat_key || "") !== chatKey) continue;
    if (!v.isOwnerPrivate && v.ownerQQ && String(r.sender_id || "") === v.ownerQQ && !isGroup) continue;
    const botCheck = botPolicy.classifyLog(r);
    if (botCheck.exclude) continue;
    const textSn = safeSnippetTracked(r.text, 240);
    const text = textSn.text;
    if (!text) continue;
    if (textSn.clipped) textTruncated = true;
    const lexScore = cleanTerms.length ? scoreText(text) : 1;
    const personMentionBoost = person && !ownSpeaker && [...person.candidate.names].some(n => n && text.includes(n)) ? 3 : 0;
    const score = lexScore + (ownSpeaker ? 8 : 0) + personMentionBoost - (botCheck.penalty || 0);
    logHits.push({
      sourceKind: "chat_log",
      id: r.id,
      chatKey: r.chat_key,
      senderId: r.sender_id,
      senderName: wellFormedString(r.sender_name || r.sender_id),
      ...(ownSpeaker ? { ownSpeaker: true } : {}),
      saidAt: Number(r.created_at) || 0,
      saidAtIso: formatShanghaiIso(Number(r.created_at) || 0),
      ...(r.reply_to_id ? { replyToId: r.reply_to_id } : {}),
      text,
      _score: score,
    });
  }
  logHits.sort((a, b) => b._score - a._score || b.saidAt - a.saidAt);

  // Attach visible surrounding context (±2 messages) for top 3 log hits + resolve authorized replyToLogId
  const topLogs = logHits.slice(0, safeLimit);
  const findReplyParent = db.prepare(`
    SELECT id, sender_id, sender_name, text, created_at, is_bot FROM memory_chat_log
    WHERE bot_id=? AND chat_key=? AND message_id=? AND id < ? ORDER BY id DESC LIMIT 1
  `);
  const parentRowByHitId = new Map();
  for (const hit of topLogs) {
    if (!hit.replyToId) continue;
    const pRow = findReplyParent.get(botId, hit.chatKey, String(hit.replyToId), hit.id);
    if (!pRow) continue;
    if (!v.isOwnerPrivate && v.ownerQQ && String(pRow.sender_id || "") === v.ownerQQ && !isGroup) continue;
    if (!safeSnippet(pRow.text, 120)) continue;
    hit.replyToLogId = pRow.id;
    parentRowByHitId.set(hit.id, pRow);
  }
  const aroundBefore = db.prepare(`
    SELECT id, sender_id, sender_name, text, created_at, is_bot FROM memory_chat_log
    WHERE bot_id=? AND chat_key=? AND id < ? ORDER BY id DESC LIMIT 2
  `);
  const aroundAfter = db.prepare(`
    SELECT id, sender_id, sender_name, text, created_at, is_bot FROM memory_chat_log
    WHERE bot_id=? AND chat_key=? AND id > ? ORDER BY id ASC LIMIT 2
  `);
  for (let i = 0; i < Math.min(3, topLogs.length); i++) {
    const hit = topLogs[i];
    const pRow = parentRowByHitId.get(hit.id) || null;
    const parentInWindow = Boolean(
      pRow && (!timeRange || (Number(pRow.created_at) >= timeRange.startMs && Number(pRow.created_at) < timeRange.endMs)),
    );
    const before = aroundBefore.all(botId, hit.chatKey, hit.id).reverse();
    const after = aroundAfter.all(botId, hit.chatKey, hit.id);
    const neighbors = [...before, ...after].filter(c => {
      if (!v.isOwnerPrivate && v.ownerQQ && String(c.sender_id || "") === v.ownerQQ && !isGroup) return false;
      if (pRow && c.id === pRow.id) return false;
      if (timeRange && (Number(c.created_at) < timeRange.startMs || Number(c.created_at) >= timeRange.endMs)) return false;
      return !botPolicy.classifyLog(c).exclude;
    });
    const rawCtx = parentInWindow ? [pRow, ...neighbors] : neighbors;
    const ctxRows = rawCtx
      .map(c => {
        const sn = safeSnippetTracked(c.text, 120);
        if (sn.clipped) textTruncated = true;
        return {
          id: c.id,
          atIso: formatShanghaiIso(Number(c.created_at) || 0),
          senderId: c.sender_id,
          senderName: wellFormedString(c.sender_name || c.sender_id),
          text: sn.text,
          ...(pRow && c.id === pRow.id ? { isReplyParent: true } : {}),
        };
      })
      .filter(c => c.text);
    if (ctxRows.length) hit.surroundingContext = ctxRows;
  }

  if (typeof ctx.isRevisionStale === "function" && ctx.isRevisionStale()) {
    return { ok: false, reason: "turn_stale" };
  }

  return {
    ok: true,
    ftsAvailable: ftsReady,
    degraded: ftsDegraded,
    ...(ftsIncomplete ? { ftsIncomplete: true } : {}),
    ...(textTruncated ? { textTruncated: true } : {}),
    person: person ? { userId: person.userId, displayName: person.displayName } : null,
    topicTerms: cleanTerms,
    memories: memoryHits.slice(0, safeLimit).map(({ _score, ...rest }) => rest),
    logs: topLogs.map(({ _score, ...rest }) => rest),
    note: ftsDegraded
      ? "当前运行环境不支持全文索引，聊天记录全文检索已降级，请勿把空结果当成没有聊过。"
      : ftsIncomplete
      ? "历史全文索引仍在分批补齐中，当前检索可能尚未覆盖更早的历史记录，请勿把空结果当成历史上从未发生。"
      : "请按时间顺序核对每条记录的 saidAtIso、状态与后续更正；区分计划/推测/已改期/未确认，不要把未确认推测说成正式安排。",
  };
}

export function queryEvent(ctx, args = {}) {
  const norm = validateAndNormalizeReadonlyToolArgs("memory_query_event", args);
  if (!norm.ok) return norm;
  return enforceToolPayloadBudget("memory_query_event", queryEventRaw(ctx, norm.args));
}

/**
 * Tool 4: memory_query_evidence
 * Returns ONLY live, currently authorized chat_log / memory rows by explicit IDs.
 * Never exposes deleted, hidden, aged-out, cross-account, or blocked rows.
 */
function queryEvidenceRaw(ctx, { logIds = [], memoryIds = [] } = {}) {
  const v = verifyTurnContext(ctx);
  if (!v.ok) return { ok: false, reason: v.reason };

  if (!Array.isArray(logIds) || !Array.isArray(memoryIds)) {
    return { ok: false, reason: "invalid_evidence_id" };
  }
  for (const item of [...logIds, ...memoryIds]) {
    if (typeof item !== "number" || !Number.isSafeInteger(item) || item <= 0) {
      return { ok: false, reason: "invalid_evidence_id" };
    }
  }
  const cleanLogIds = [...new Set(logIds)].slice(0, 20);
  const cleanMemIds = [...new Set(memoryIds)].slice(0, 20);
  if (!cleanLogIds.length && !cleanMemIds.length) {
    return { ok: false, reason: "missing_evidence_ids" };
  }

  const { db, botId, chatKey, isGroup, allowedScopes } = v;
  const ph = allowedScopes.map(() => "?").join(",");

  let textTruncated = false;
  const logs = [];
  if (cleanLogIds.length) {
    const lph = cleanLogIds.map(() => "?").join(",");
    const logScopes = v.logScopes;
    const sph = logScopes.map(() => "?").join(",");
    const rows = db.prepare(`
      SELECT id, chat_key, sender_id, sender_name, message_id, reply_to_id, text, created_at, is_bot
      FROM memory_chat_log
      WHERE bot_id=? AND chat_key IN (${sph}) AND id IN (${lph})
      ORDER BY created_at ASC, id ASC
    `).all(botId, ...logScopes, ...cleanLogIds);
    for (const r of rows) {
      if (v.isPrivate && !v.isOwnerPrivate && String(r.chat_key || "") !== chatKey) continue;
      if (!v.isOwnerPrivate && v.ownerQQ && String(r.sender_id || "") === v.ownerQQ && !isGroup) continue;
      const sn = safeSnippetTracked(r.text, 280);
      if (!sn.text) continue;
      if (sn.clipped) textTruncated = true;
      logs.push({
        id: r.id,
        chatKey: r.chat_key,
        senderId: r.sender_id,
        senderName: wellFormedString(r.sender_name || r.sender_id),
        atIso: formatShanghaiIso(Number(r.created_at) || 0),
        ...(r.reply_to_id ? { replyToId: r.reply_to_id } : {}),
        ...(sn.clipped ? { textTruncated: true } : {}),
        text: sn.text,
      });
    }
  }

  const memories = [];
  if (cleanMemIds.length) {
    const mph = cleanMemIds.map(() => "?").join(",");
    const rows = db.prepare(`
      SELECT id, scope, subject, about_qq, about_name, speaker_qq, content, status, tier, said_at, created_at, valid_from, valid_until
      FROM accessible_facts
      WHERE bot_id=? AND scope IN (${ph}) AND obsolete=0 AND source!='diary' AND superseded_by=0 AND revocation_fence=0 AND id IN (${mph})
      ORDER BY id ASC
    `).all(botId, ...allowedScopes, ...cleanMemIds);
    for (const r of rows) {
      if (!isMemoryRowAllowedInContext(v, r)) continue;
      const sn = safeSnippetTracked(r.content, 240);
      if (!sn.text) continue;
      if (sn.clipped) textTruncated = true;
      const saidAt = Number(r.said_at || r.created_at) || 0;
      memories.push({
        id: r.id,
        scope: r.scope,
        ...(r.about_qq ? { aboutQQ: r.about_qq } : {}),
        ...(r.speaker_qq ? { speakerQQ: r.speaker_qq } : {}),
        aboutName: wellFormedString(r.about_name || r.subject || ""),
        content: sn.text,
        ...(sn.clipped ? { textTruncated: true } : {}),
        status: r.status || "fact",
        saidAtIso: saidAt ? formatShanghaiIso(saidAt) : "",
        ...(r.valid_from ? { validFrom: r.valid_from } : {}),
        ...(r.valid_until ? { validUntil: r.valid_until } : {}),
      });
    }
  }

  if (typeof ctx.isRevisionStale === "function" && ctx.isRevisionStale()) {
    return { ok: false, reason: "turn_stale" };
  }

  const foundLogIds = new Set(logs.map(r => r.id));
  const foundMemIds = new Set(memories.map(r => r.id));
  return {
    ok: true,
    ...(textTruncated ? { textTruncated: true } : {}),
    logs,
    memories,
    unavailableLogCount: cleanLogIds.filter(id => !foundLogIds.has(id)).length,
    unavailableMemoryCount: cleanMemIds.filter(id => !foundMemIds.has(id)).length,
  };
}

export function queryEvidence(ctx, args = {}) {
  const norm = validateAndNormalizeReadonlyToolArgs("memory_query_evidence", args);
  if (!norm.ok) return norm;
  return enforceToolPayloadBudget("memory_query_evidence", queryEvidenceRaw(ctx, norm.args));
}

export { syncMemoryFtsForScopes, isFtsAvailable };
