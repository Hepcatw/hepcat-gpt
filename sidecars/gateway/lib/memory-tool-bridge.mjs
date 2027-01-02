import http from "node:http";
import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { getDb, getActiveBotId, getForgetVersion, getRecallRevision } from "../../../shared/memory.mjs";
import { accessEpoch, memoryUserAllowed, refreshMemoryAccess } from "../../../shared/memory-access.mjs";
import { isBlockedUser } from "../../../shared/safety-guard.mjs";
import { MEMORY_READONLY_TOOL_NAMES, validateAndNormalizeReadonlyToolArgs } from "../../../shared/memory-tool-schemas.mjs";
import { normalizeBotIdList } from "../../../shared/memory-retrieval-bot-policy.mjs";
import {
  MAX_TOOL_RESPONSE_BYTES,
  queryPerson,
  queryByDateTool,
  queryEvent,
  queryEvidence,
} from "../../../shared/memory-readonly-query.mjs";

const MAX_BODY_BYTES = 32 * 1024;
const ALLOWED_TOOLS = MEMORY_READONLY_TOOL_NAMES;
const DEFAULT_MAX_CALLS_PER_TURN = 8;
const MAX_DUPLICATE_REPEATS_PER_TURN = 2;

const FORBIDDEN_ARG_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function stripNullValues(val, depth = 0) {
  if (depth > 6) return undefined;
  if (Array.isArray(val)) {
    return val.slice(0, 100).filter(v => v !== null && v !== undefined).map((v) => stripNullValues(v, depth + 1)).filter((v) => v !== undefined);
  }
  if (val && typeof val === "object") {
    const out = {};
    for (const k of Object.keys(val)) {
      if (FORBIDDEN_ARG_KEYS.has(k)) continue;
      const v = val[k];
      if (v === null || v === undefined) continue;
      const clean = stripNullValues(v, depth + 1);
      if (clean !== undefined) out[k] = clean;
    }
    return out;
  }
  return val;
}

function extractToolDisclosures(result, fallbackChatKey = "") {
  const userIds = new Set();
  const scopes = new Set();
  const addUser = (v) => {
    const id = String(v ?? "").trim();
    if (id) userIds.add(id);
  };
  const addScope = (v) => {
    const s = String(v ?? "").trim();
    if (s) scopes.add(s);
  };
  const inspectItem = (it) => {
    if (!it || typeof it !== "object") return;
    addUser(it.userId);
    addUser(it.aboutQQ);
    addUser(it.subjQQ);
    addUser(it.objQQ);
    addUser(it.speakerQQ);
    addUser(it.senderId);
    addUser(it.speaker);
    addScope(it.scope);
    addScope(it.chatKey);
    if (Array.isArray(it.surroundingContext)) {
      for (const sc of it.surroundingContext) inspectItem(sc);
    }
  };
  if (result && typeof result === "object") {
    addScope(result.scope);
    addScope(result.chatKey);
    if (result.person && typeof result.person === "object") inspectItem(result.person);
    if (result.item && typeof result.item === "object") inspectItem(result.item);
    for (const arr of [
      result.candidates,
      result.relations,
      result.memories,
      result.logs,
      result.timeline,
      result.hits,
      result.topSpeakers,
      result.coverage?.topSpeakers,
      result.recentMessages,
    ]) {
      if (Array.isArray(arr)) {
        for (const el of arr) inspectItem(el);
      }
    }
  }
  if (fallbackChatKey && (userIds.size > 0 || scopes.size > 0 || result?.ok === true)) {
    addScope(fallbackChatKey);
  }
  return {
    userIds: [...userIds],
    scopes: [...scopes],
  };
}

function stableJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(",")}}`;
}

const QQ_TRACE_RE = /^[1-9]\d{4,14}$/;

function sanitizeTraceArgs(val, depth = 0) {
  if (depth > 3 || val === null || val === undefined) return undefined;
  if (typeof val === "string") return val.replace(/\s+/g, " ").trim().slice(0, 120);
  if (typeof val === "number" || typeof val === "boolean") return val;
  if (Array.isArray(val)) {
    return val.slice(0, 20).map((item) => sanitizeTraceArgs(item, depth + 1)).filter((v) => v !== undefined);
  }
  if (typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      const clean = sanitizeTraceArgs(v, depth + 1);
      if (clean !== undefined) out[k] = clean;
    }
    return out;
  }
  return undefined;
}

function formatTimeSpecSummary(ts) {
  if (!ts || typeof ts !== "object") return "";
  if (ts.date) return `${ts.date}${ts.dayPart ? ` (${ts.dayPart})` : ""}`;
  if (ts.year && ts.month && ts.day) {
    return `${ts.year}-${String(ts.month).padStart(2, "0")}-${String(ts.day).padStart(2, "0")}${ts.dayPart ? ` (${ts.dayPart})` : ""}`;
  }
  if (ts.unit !== undefined) {
    const off = Number(ts.offset) || 0;
    const anchor = ts.reference === "anchor_date" && ts.anchorDate?.year
      ? `${ts.anchorDate.year}-${String(ts.anchorDate.month || 1).padStart(2, "0")}-${String(ts.anchorDate.day || 1).padStart(2, "0")} `
      : "";
    return `${anchor}${ts.unit}${off >= 0 ? `+${off}` : off}${ts.weekday ? ` w${ts.weekday}` : ""}${ts.dayPart ? ` (${ts.dayPart})` : ""}`;
  }
  if (ts.startMs || ts.endMs) return `${ts.startMs || 0}~${ts.endMs || 0}`;
  return "";
}

function formatToolTraceQuery(toolName, args = {}) {
  if (toolName === "memory_query_person") {
    const ref = String(args.personRef ?? "").trim();
    const purpose = String(args.purpose || "intro").trim();
    const facets = Array.isArray(args.facets)
      ? args.facets.map((s) => String(s || "").trim()).filter(Boolean).join(",")
      : String(args.facets || "").trim();
    return `[memory_query_person] ${[ref || "(未指定)", purpose, facets].filter(Boolean).join(" · ")}`.slice(0, 160);
  }
  if (toolName === "memory_query_by_date") {
    const tLabel = formatTimeSpecSummary(args.timeSpec);
    const pref = String(args.personRef || "").trim();
    return `[memory_query_by_date] ${[tLabel || "(时间未指定)", pref].filter(Boolean).join(" · ")}`.slice(0, 160);
  }
  if (toolName === "memory_query_event") {
    const rawTerms = Array.isArray(args.topicTerms) ? args.topicTerms : (args.topicTerms ? [args.topicTerms] : []);
    const terms = rawTerms.map((s) => String(s || "").trim()).filter(Boolean).join(" ");
    const pref = String(args.personRef || "").trim();
    return `[memory_query_event] ${[terms, pref].filter(Boolean).join(" · ") || "(全部事件)"}`.slice(0, 160);
  }
  if (toolName === "memory_query_evidence") {
    const lids = (Array.isArray(args.logIds) ? args.logIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0).map((n) => `#${n}`);
    const mids = (Array.isArray(args.memoryIds) ? args.memoryIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0).map((n) => `#${n}`);
    const detail = lids.length && mids.length
      ? `原话${lids.join(",")} · 记忆${mids.join(",")}`
      : (lids.length ? lids.join(",") : (mids.length ? `记忆${mids.join(",")}` : "(空)"));
    return `[memory_query_evidence] ${detail}`.slice(0, 160);
  }
  return `[${toolName}]`.slice(0, 160);
}

function buildToolTraceEntry({
  priorResult,
  turn,
  db,
  toolName,
  args,
  result,
  elapsedMs = 0,
  cacheHit = false,
  responseBytes = 0,
}) {
  const ok = result?.ok !== false;
  const reason = ok ? "" : String(result?.reason || "");
  const wikiCardText = ok ? String(result?.wikiCard || result?.person?.wikiCard || "").trim() : "";
  const counts = {
    wiki: wikiCardText ? 1 : 0,
    memories: ok && Array.isArray(result?.memories) ? result.memories.length : 0,
    logs: ok
      ? (Array.isArray(result?.recentMessages) ? result.recentMessages.length : 0)
        + (Array.isArray(result?.timeline) ? result.timeline.length : 0)
        + (Array.isArray(result?.logs) ? result.logs.length : 0)
      : 0,
    relations: ok && Array.isArray(result?.relations) ? result.relations.length : 0,
    candidates: ok && Array.isArray(result?.candidates) ? result.candidates.length : 0,
  };

  const shownIdSet = new Set();
  const addShownId = (v) => {
    const n = Number(v);
    if (Number.isInteger(n) && n > 0) shownIdSet.add(n);
  };
  if (Array.isArray(args?.memoryIds)) {
    for (const mid of args.memoryIds) addShownId(mid);
  }
  if (ok) {
    if (Array.isArray(result?.memories)) {
      for (const m of result.memories) addShownId(m?.id);
    }
    for (const srcArr of [result?.wikiSourceIds, result?.person?.wikiSourceIds]) {
      if (Array.isArray(srcArr)) {
        for (const sid of srcArr) addShownId(typeof sid === "object" ? sid?.id : sid);
      }
    }
    if (wikiCardText && db && turn.botId && result?.person?.userId) {
      try {
        const pRow = db.prepare("SELECT wiki_sources_json FROM user_profiles WHERE bot_id=? AND user_id=?").get(turn.botId, String(result.person.userId));
        const parsed = pRow?.wiki_sources_json ? JSON.parse(pRow.wiki_sources_json) : [];
        if (Array.isArray(parsed)) {
          for (const s of parsed) addShownId(typeof s === "object" ? s?.id : s);
        }
      } catch {}
    }
  }

  const disclosures = extractToolDisclosures(ok ? result : priorResult, turn.chatKey);
  const uidSet = new Set();
  const addUid = (v) => {
    const s = String(v ?? "").trim();
    if (s && s !== "bot" && s !== turn.botId) uidSet.add(s);
  };
  addUid(turn.requesterId);
  for (const rid of turn.requesterIds || []) addUid(rid);
  for (const uid of disclosures.userIds) addUid(uid);
  const argPref = String(args?.personRef || "").trim();
  if (QQ_TRACE_RE.test(argPref)) addUid(argPref);
  const logIdSet = new Set();
  if(db && turn.botId && Array.isArray(result?.relations)) {
    for(const rel of result.relations) {
      const edge=db.prepare("SELECT * FROM accessible_relations WHERE bot_id=? AND id=? AND obsolete=0").get(turn.botId,Number(rel.id));
      if(!edge) continue;
      for(const uid of [edge.subj_qq,edge.obj_qq,edge.speaker_qq]) if(uid) uidSet.add(uid);
      for(const r of db.prepare(`SELECT memory_id,live_log_id,speaker_id FROM memory_relation_refs a
        WHERE bot_id=? AND relation_id=? AND source_version=? AND NOT EXISTS (
          SELECT 1 FROM memory_relation_refs b WHERE b.bot_id=a.bot_id AND b.relation_id=a.relation_id
          AND b.source_version=a.source_version AND b.group_no=a.group_no AND b.state NOT IN ('active','detached_aged'))`)
          .all(turn.botId,edge.id,edge.source_version)) {
        if(r.memory_id) shownIdSet.add(r.memory_id);
        if(r.live_log_id) logIdSet.add(r.live_log_id);
        if(r.speaker_id) uidSet.add(r.speaker_id);
      }
    }
  }
  const addLogId = (v) => {
    const n = Number(v);
    if (Number.isInteger(n) && n > 0) logIdSet.add(n);
  };
  if (Array.isArray(args?.logIds)) {
    for (const lid of args.logIds) addLogId(lid);
  }
  if (ok) {
    for (const arr of [result?.recentMessages, result?.timeline, result?.logs]) {
      if (!Array.isArray(arr)) continue;
      for (const l of arr) {
        addLogId(l?.id);
        addLogId(l?.replyToLogId);
        if (Array.isArray(l?.surroundingContext)) {
          for (const sc of l.surroundingContext) addLogId(sc?.id);
        }
      }
    }
  }

  for (const m of priorResult?.memories ?? []) addShownId(m.id);
  for (const row of priorResult?.timeline ?? []) { addLogId(row.id); addLogId(row.replyToLogId); }
  for (const row of priorResult?.logs ?? []) {
    addLogId(row.id);
    addLogId(row.replyToLogId);
    if (Array.isArray(row.surroundingContext)) {
      for (const sc of row.surroundingContext) addLogId(sc?.id);
    }
  }
  const scopeSet = new Set([turn.chatKey, ...disclosures.scopes].map((s) => String(s || "").trim()).filter(Boolean));

  const previews = [];
  const pushPreview = (item) => {
    if (previews.length >= 10) return;
    if (!item || !item.text) return;
    previews.push(item);
  };

  if (ok) {
    const pUid = String(result?.person?.userId || "").trim();
    const pName = String(result?.person?.displayName || result?.person?.nickname || pUid || "").trim();
    // 1. 人物Wiki
    if (wikiCardText) {
      pushPreview({
        kind: "wiki",
        ...(pUid ? { uid: pUid } : {}),
        badge: "人物Wiki",
        text: wikiCardText.replace(/\s+/g, " ").trim().slice(0, 140),
        sub: [pName, result?.wikiUpdatedAtIso].filter(Boolean).join(" · ").slice(0, 80),
      });
    } else if (result?.purpose === "identity" && result?.person) {
      pushPreview({
        kind: "person",
        ...(pUid ? { uid: pUid } : {}),
        badge: "人物档案",
        text: `${pName}${pUid && pName !== pUid ? ` (${pUid})` : ""}`.slice(0, 140),
        sub: [result.person.relationship, result.person.alias].filter(Boolean).join(" · ").slice(0, 80),
      });
    }
    // 2. 候选人物
    if (Array.isArray(result?.candidates)) {
      for (const c of result.candidates) {
        if (previews.length >= 10) break;
        const cuid = String(c?.userId || "").trim();
        pushPreview({
          kind: "candidate",
          ...(cuid ? { uid: cuid } : {}),
          badge: "候选人物",
          text: `${c?.displayName || c?.nickname || cuid}${cuid ? ` (${cuid})` : ""}`.slice(0, 140),
          sub: [c?.roomName && `群名:${c.roomName}`, c?.nickname && `昵称:${c.nickname}`].filter(Boolean).join(" · ").slice(0, 80),
        });
      }
    }
    // 3. 长期记忆
    if (Array.isArray(result?.memories)) {
      for (const m of result.memories) {
        if (previews.length >= 10) break;
        const mid = Number(m?.id) || 0;
        const mUid = String(m?.aboutQQ || pUid || "").trim();
        pushPreview({
          kind: "memory",
          ...(mid > 0 ? { id: mid } : {}),
          ...(mUid ? { uid: mUid } : {}),
          badge: mid > 0 ? `记忆#${mid}` : "记忆",
          text: String(m?.content || m?.text || "").replace(/\s+/g, " ").trim().slice(0, 140),
          sub: [m?.aboutName, m?.scope, m?.saidAtIso || m?.validUntil].filter(Boolean).join(" · ").slice(0, 80),
        });
      }
    }
    // 4. 人物关系
    if (Array.isArray(result?.relations)) {
      for (const r of result.relations) {
        if (previews.length >= 10) break;
        pushPreview({
          kind: "relation",
          ...(pUid ? { uid: pUid } : {}),
          badge: "关系",
          text: String(r?.text || "").replace(/\s+/g, " ").trim().slice(0, 140),
          sub: String(r?.quote ? `依据: ${r.quote}` : "").slice(0, 80),
        });
      }
    }
    // 5. 原始聊天记录
    for (const arr of [result?.recentMessages, result?.timeline, result?.logs]) {
      if (!Array.isArray(arr)) continue;
      for (const l of arr) {
        if (previews.length >= 10) break;
        const lid = Number(l?.id) || 0;
        const rawSenderId = String(l?.senderId || pUid || "").trim();
        const lUid = rawSenderId && rawSenderId !== "bot" && rawSenderId !== turn.botId ? rawSenderId : "";
        const sender = String(l?.senderName || pName || l?.senderId || "").trim();
        const bodyText = String(l?.text || "").replace(/\s+/g, " ").trim();
        if (!bodyText) continue;
        pushPreview({
          kind: "log",
          ...(lid > 0 ? { logId: lid } : {}),
          ...(lUid ? { uid: lUid } : {}),
          badge: lid > 0 ? `原话#${lid}` : "原话",
          text: `${sender ? `${sender}: ` : ""}${bodyText}`.slice(0, 140),
          sub: [l?.chatKey, l?.saidAtIso || l?.atIso].filter(Boolean).join(" · ").slice(0, 80),
        });
      }
    }
  }

  turn.traceSeq += 1;
  const query = formatToolTraceQuery(toolName, args);
  const safeArgs = sanitizeTraceArgs(args) || {};
  return {
    whereKey: turn.chatKey,
    query,
    at: Date.now(),
    shownIds: [...shownIdSet],
    previews,
    meta: {
      _meta: true,
      v: 5,
      entryType: "tool",
      toolName,
      turnId: turn.turnId,
      seq: turn.traceSeq,
      args: safeArgs,
      ok,
      reason,
      elapsedMs: Math.max(0, Math.round(Number(elapsedMs) || 0)),
      responseBytes: Math.max(0, Math.round(Number(responseBytes) || 0)),
      maxBytes: MAX_TOOL_RESPONSE_BYTES,
      budgetTrimmed: Boolean(result?.budgetTrimmed || result?.coverage?.budgetTrimmed),
      cacheHit: Boolean(cacheHit),
      ftsDegraded: Boolean(result?.degraded || result?.ftsAvailable === false),
      delivered: true,
      counts,
      uids: [...uidSet],
      logIds: [...logIdSet],
      scopes: [...scopeSet],
      summaryText: query,
    },
  };
}

/**
 * Localhost-only, per-session & per-turn authenticated IPC bridge for the
 * read-only memory MCP adapter (`mcp/memory-readonly-server.mjs`).
 *
 * Security invariants:
 * - Binds strictly to 127.0.0.1 on an ephemeral port (never LAN-accessible).
 * - Each mounted chat session gets its own random 256-bit bearer token scoped
 *   strictly to a single `chatKey`.
 * - Every tool call looks up the *currently active foreground turn* for that
 *   `chatKey` (set before prompt submission, cleared immediately in `finally`).
 * - Server injects `(botId, chatKey, requesterId, isOwner, ownerQQ, allowedScopes)`
 *   directly from the active turn and runs queries on the gateway's own `getDb()`
 *   connection (inheriting connection-level TEMP VIEWs).
 * - Model-supplied `botId`, `scope`, `chatKey`, or `requesterId` are NEVER trusted.
 * - Next speaker in the same group gets a fresh turn entry; prior speaker's
 *   permissions or context can never leak across turns.
 */
const PROVISIONAL_LEASE_GRACE_MS = 5 * 60_000;
const MAX_REVOKED_TOMBSTONES = 512;

function computeAuthorizedRevision(chatKey, allowedScopes = null) {
  const key = String(chatKey || "").trim();
  const scopes = new Set();
  if (key) scopes.add(key);
  if (key.startsWith("private:")) {
    const peer = key.slice(8).replace(/:work$/, "").trim();
    if (peer) scopes.add(`user:${peer}`);
  }
  if (Array.isArray(allowedScopes)) {
    for (const sc of allowedScopes) {
      const clean = String(sc || "").trim();
      if (clean) scopes.add(clean);
    }
  }
  const db = getDb();
  void db;
  const sorted = [...scopes].sort();
  const scopeParts = sorted.map((sc) => `${sc}=${getRecallRevision(sc)}`);
  return [String(accessEpoch()), String(getForgetVersion()), ...scopeParts].join("|");
}

export function createMemoryToolBridge({ log = () => {}, onToolDisclosure: bridgeOnToolDisclosure = null } = {}) {
  let server = null;
  let port = 0;
  let startingPromise = null;
  let leaseGenerationSeq = 0;

  // token -> { token, botId, chatKey, generation, workerGeneration, sessionId, state, createdAt, boundAt, revokedAt }
  const activeLeases = new Map();
  // `${botId}\0${chatKey}` -> current bound token
  const boundLeaseByScope = new Map();
  // `${botId}\0${chatKey}` -> count of active (bound + provisional) leases for this scope
  const activeLeaseCountByScope = new Map();
  // `${botId}\0${chatKey}` -> highest bound generation for scopes that still have >= 1 active lease
  const latestBoundGenByScope = new Map();
  // `${botId}\0${chatKey}` -> bounded LRU (<= MAX_REVOKED_TOMBSTONES) of highest bound generation for scopes with 0 active leases
  const inactiveScopeGenHistory = new Map();
  // Legacy wrapper index: chatKey -> token
  const legacyChatToken = new Map();
  // Bounded LRU tombstones so GET /alive returns deterministic 410 Gone for revoked leases
  const revokedTombstones = new Map();
  // chatKey -> active turn record
  const activeTurns = new Map();
  const stats = {
    requestCount: 0,
    executionCount: 0,
    cacheHitCount: 0,
    errorCount: 0,
    totalCalls: 0,
    byTool: {
      memory_query_person: 0,
      memory_query_by_date: 0,
      memory_query_event: 0,
      memory_query_evidence: 0,
    },
    deduplicated: 0,
    duplicateBlocked: 0,
    budgetBlocked: 0,
    trimmedResponses: 0,
    maxResponseBytes: 0,
    totalResponseBytes: 0,
  };

  function scopeKey(botId, chatKey) {
    return `${String(botId || "").trim()}\0${String(chatKey || "").trim()}`;
  }

  function recordTombstone(token, lease, reason = "lease_revoked") {
    revokedTombstones.delete(token);
    revokedTombstones.set(token, {
      reason,
      revokedAt: lease?.revokedAt || Date.now(),
      chatKey: lease?.chatKey || "",
      botId: lease?.botId || "",
      sessionId: lease?.sessionId || "",
    });
    while (revokedTombstones.size > MAX_REVOKED_TOMBSTONES) {
      const oldest = revokedTombstones.keys().next().value;
      if (oldest === undefined) break;
      revokedTombstones.delete(oldest);
    }
  }

  function createSessionLease({ botId = "", chatKey = "", workerGeneration = 0 } = {}) {
    const key = String(chatKey || "").trim();
    if (!key || key.endsWith(":work")) return null;
    const cleanBot = String(botId || "").trim();
    const token = crypto.randomBytes(32).toString("hex");
    leaseGenerationSeq += 1;
    const lease = {
      token,
      botId: cleanBot,
      chatKey: key,
      generation: leaseGenerationSeq,
      workerGeneration: Number(workerGeneration) || 0,
      sessionId: "",
      state: "provisional",
      createdAt: Date.now(),
      boundAt: 0,
      revokedAt: 0,
    };
    activeLeases.set(token, lease);
    const sk = scopeKey(cleanBot, key);
    const prevCount = activeLeaseCountByScope.get(sk) || 0;
    activeLeaseCountByScope.set(sk, prevCount + 1);
    if (inactiveScopeGenHistory.has(sk)) {
      const savedGen = inactiveScopeGenHistory.get(sk);
      inactiveScopeGenHistory.delete(sk);
      if (savedGen > (latestBoundGenByScope.get(sk) || 0)) {
        latestBoundGenByScope.set(sk, savedGen);
      }
    }
    return { ...lease };
  }

  function revokeSingleLease(lease, reason = "lease_revoked") {
    if (!lease || !activeLeases.has(lease.token)) return false;
    lease.state = "revoked";
    lease.revokedAt = Date.now();
    activeLeases.delete(lease.token);
    const sk = scopeKey(lease.botId, lease.chatKey);
    if (boundLeaseByScope.get(sk) === lease.token) {
      boundLeaseByScope.delete(sk);
    }
    const nextCount = (activeLeaseCountByScope.get(sk) || 1) - 1;
    if (nextCount <= 0) {
      activeLeaseCountByScope.delete(sk);
      const savedGen = latestBoundGenByScope.get(sk) || 0;
      latestBoundGenByScope.delete(sk);
      if (savedGen > 0) {
        inactiveScopeGenHistory.delete(sk);
        inactiveScopeGenHistory.set(sk, savedGen);
        while (inactiveScopeGenHistory.size > MAX_REVOKED_TOMBSTONES) {
          const oldestInactive = inactiveScopeGenHistory.keys().next().value;
          if (oldestInactive === undefined) break;
          inactiveScopeGenHistory.delete(oldestInactive);
        }
      }
    } else {
      activeLeaseCountByScope.set(sk, nextCount);
    }
    if (legacyChatToken.get(lease.chatKey) === lease.token) {
      legacyChatToken.delete(lease.chatKey);
    }
    recordTombstone(lease.token, lease, reason);
    // Only clear activeTurns if the active turn actually belongs to this revoked lease token!
    const cur = activeTurns.get(lease.chatKey);
    if (cur && cur.sessionToken && cur.sessionToken === lease.token) {
      cur.cache?.clear?.();
      activeTurns.delete(lease.chatKey);
    }
    return true;
  }

  function bindSessionLease(token, sessionId) {
    const cleanToken = String(token || "").trim();
    const cleanSid = String(sessionId || "").trim();
    if (!cleanToken || !cleanSid) return null;
    const lease = activeLeases.get(cleanToken);
    if (!lease || lease.state === "revoked") return null;
    if (lease.state === "provisional" && (Date.now() - lease.createdAt) > PROVISIONAL_LEASE_GRACE_MS) {
      revokeSingleLease(lease, "provisional_expired");
      return null;
    }
    const sk = scopeKey(lease.botId, lease.chatKey);
    const prevToken = boundLeaseByScope.get(sk);
    const prevLease = prevToken ? activeLeases.get(prevToken) : null;
    const highestGen = Math.max(
      Number(latestBoundGenByScope.get(sk)) || 0,
      Number(inactiveScopeGenHistory.get(sk)) || 0,
      Number(prevLease?.generation) || 0,
    );
    if (
      lease.generation < highestGen ||
      (prevToken && prevToken !== cleanToken && lease.generation <= highestGen)
    ) {
      revokeSingleLease(lease, "stale_generation");
      return null;
    }
    lease.state = "bound";
    lease.sessionId = cleanSid;
    lease.boundAt = Date.now();
    inactiveScopeGenHistory.delete(sk);
    latestBoundGenByScope.set(sk, lease.generation);
    boundLeaseByScope.set(sk, cleanToken);
    if (prevToken && prevToken !== cleanToken) {
      if (prevLease) revokeSingleLease(prevLease, "lease_superseded");
    }
    return { ...lease };
  }

  function getBoundSessionLease({ botId = "", chatKey = "", sessionId = "" } = {}) {
    const key = String(chatKey || "").trim();
    const cleanBot = String(botId || "").trim();
    const cleanSid = String(sessionId || "").trim();
    if (!key || !cleanSid) return null;
    const token = boundLeaseByScope.get(scopeKey(cleanBot, key));
    if (!token) return null;
    const lease = activeLeases.get(token);
    if (!lease || lease.state !== "bound" || lease.sessionId !== cleanSid || lease.botId !== cleanBot) {
      return null;
    }
    return { ...lease };
  }

  function revokeSessionLease(tokenOrFilter, { reason = "lease_revoked" } = {}) {
    if (!tokenOrFilter) return 0;
    if (typeof tokenOrFilter === "string") {
      const clean = tokenOrFilter.trim();
      if (!clean) return 0;
      const lease = activeLeases.get(clean);
      return lease && revokeSingleLease(lease, reason) ? 1 : 0;
    }
    if (typeof tokenOrFilter !== "object") return 0;
    const {
      token = "",
      botId = undefined,
      chatKey = undefined,
      sessionId = undefined,
      excludeToken = "",
      excludeBotId = undefined,
      workerGeneration = undefined,
      all = false,
    } = tokenOrFilter;
    const cleanTok = String(token || "").trim();
    if (cleanTok) {
      const lease = activeLeases.get(cleanTok);
      return lease && lease.token !== excludeToken && revokeSingleLease(lease, reason) ? 1 : 0;
    }
    const cleanExTok = String(excludeToken || "").trim();
    const toRevoke = [];
    for (const lease of activeLeases.values()) {
      if (cleanExTok && lease.token === cleanExTok) continue;
      if (!all) {
        if (botId !== undefined && lease.botId !== String(botId || "").trim()) continue;
        if (chatKey !== undefined && lease.chatKey !== String(chatKey || "").trim()) continue;
        if (sessionId !== undefined && lease.sessionId !== String(sessionId || "").trim()) continue;
        if (excludeBotId !== undefined) {
          const exBot = String(excludeBotId || "").trim();
          if (!lease.botId || lease.botId === exBot) continue;
        }
        if (workerGeneration !== undefined && lease.workerGeneration !== Number(workerGeneration)) continue;
        if (botId === undefined && chatKey === undefined && sessionId === undefined && excludeBotId === undefined && workerGeneration === undefined) {
          continue;
        }
      }
      toRevoke.push(lease);
    }
    let count = 0;
    for (const lease of toRevoke) {
      if (revokeSingleLease(lease, reason)) count += 1;
    }
    return count;
  }

  function listActiveLeases() {
    return [...activeLeases.values()].map((l) => ({ ...l }));
  }

  function checkLeaseAlive(token) {
    const clean = String(token || "").trim();
    if (!clean) return { status: 401, body: { ok: false, reason: "unknown_lease" } };
    const lease = activeLeases.get(clean);
    if (lease) {
      if (lease.state === "bound") {
        return { status: 200, body: { ok: true, state: "bound" } };
      }
      if (lease.state === "provisional") {
        if ((Date.now() - lease.createdAt) <= PROVISIONAL_LEASE_GRACE_MS) {
          return { status: 200, body: { ok: true, state: "provisional" } };
        }
        revokeSingleLease(lease, "provisional_expired");
        return { status: 410, body: { ok: false, reason: "lease_revoked" } };
      }
    }
    if (revokedTombstones.has(clean)) {
      return { status: 410, body: { ok: false, reason: "lease_revoked" } };
    }
    return { status: 401, body: { ok: false, reason: "unknown_lease" } };
  }

  // Backward-compatible wrappers for unit tests; gateway uses explicit session leases.
  function getOrCreateSessionToken(chatKey) {
    const key = String(chatKey || "").trim();
    if (!key || key.endsWith(":work")) return "";
    const existing = legacyChatToken.get(key);
    if (existing && activeLeases.has(existing)) {
      return existing;
    }
    const created = createSessionLease({ botId: "", chatKey: key });
    if (!created) return "";
    const live = activeLeases.get(created.token);
    if (live) {
      live.state = "bound";
      live.boundAt = Date.now();
    }
    legacyChatToken.set(key, created.token);
    return created.token;
  }

  function revokeSessionToken(tokenOrChatKey) {
    const key = String(tokenOrChatKey || "").trim();
    if (!key) return false;
    const byTok = activeLeases.get(key);
    if (byTok) {
      const chat = byTok.chatKey;
      revokeSingleLease(byTok, "lease_revoked");
      const cur = activeTurns.get(chat);
      if (cur && (!cur.sessionToken || cur.sessionToken === key)) {
        cur.cache?.clear?.();
        activeTurns.delete(chat);
      }
      return true;
    }
    const count = revokeSessionLease({ chatKey: key }, { reason: "lease_revoked" });
    let clearedTurn = false;
    const cur = activeTurns.get(key);
    if (cur && !cur.sessionToken) {
      cur.cache?.clear?.();
      activeTurns.delete(key);
      clearedTurn = true;
    }
    return count > 0 || clearedTurn;
  }

  function notifyDisclosure(turn, toolName, result) {
    if (!result || result.ok !== true) return;
    const turnCb = typeof turn.onToolDisclosure === "function" ? turn.onToolDisclosure : null;
    const bridgeCb = typeof bridgeOnToolDisclosure === "function" ? bridgeOnToolDisclosure : null;
    if (!turnCb && !bridgeCb) return;
    const { userIds, scopes } = extractToolDisclosures(result, turn.chatKey);
    const payload = {
      sessionKey: turn.sessionKey || turn.chatKey,
      chatKey: turn.chatKey,
      turnId: turn.turnId,
      toolName,
      userIds,
      scopes,
    };
    if (turnCb) {
      try { turnCb(payload); } catch {}
    }
    if (bridgeCb && bridgeCb !== turnCb) {
      try { bridgeCb(payload); } catch {}
    }
  }

  function recordToolCallTrace(turn, db, params) {
    const entry = buildToolTraceEntry({ turn, db, ...params });
    turn.traceRecords.push(entry);
    if (typeof turn.onToolCallLog === "function") {
      try { turn.onToolCallLog(entry); } catch {}
    }
    return entry;
  }

  function beginTurn({
    chatKey,
    sessionKey = "",
    sessionToken = "",
    botId,
    requesterId = "",
    requesterIds = null,
    isOwner = false,
    ownerQQ = "",
    allowedScopes = null,
    ignoredBotIds = null,
    memoryOtherBotIds = null,
    ttlMs = 10 * 60_000,
    maxCalls = DEFAULT_MAX_CALLS_PER_TURN,
    maxRequests = undefined,
    nowMs = Date.now(),
    isAborted = () => false,
    onToolDisclosure = null,
    onToolCallLog = null,
  }) {
    const key = String(chatKey || "").trim();
    const cleanBot = String(botId || "").trim();
    if (!key || key.endsWith(":work") || !cleanBot) return null;
    const turnId = crypto.randomBytes(12).toString("hex");
    const cleanAllowedScopes = Array.isArray(allowedScopes) ? [...allowedScopes] : null;
    const initialRevision = computeAuthorizedRevision(key, cleanAllowedScopes);
    const safeMaxCalls = Math.max(1, Math.min(20, Math.trunc(Number(maxCalls) || DEFAULT_MAX_CALLS_PER_TURN)));
    const safeMaxRequests = Math.max(
      safeMaxCalls,
      Math.min(40, Math.trunc(Number(maxRequests) || Math.max(safeMaxCalls * 2, safeMaxCalls + 4))),
    );
    const fixedNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const cleanRequesterId = String(requesterId || "").trim();
    const cleanRequesterIds = [...new Set([
      ...(Array.isArray(requesterIds) ? requesterIds : []),
      ...(cleanRequesterId ? [cleanRequesterId] : []),
    ].map(id => String(id || "").trim()).filter(Boolean))];
    const record = {
      turnId,
      botId: cleanBot,
      chatKey: key,
      sessionKey: String(sessionKey || key).trim() || key,
      sessionToken: String(sessionToken || "").trim(),
      requesterId: cleanRequesterId,
      requesterIds: cleanRequesterIds,
      isOwner: Boolean(isOwner),
      ownerQQ: String(ownerQQ || "").trim(),
      allowedScopes: cleanAllowedScopes,
      ignoredBotIds: normalizeBotIdList(ignoredBotIds),
      memoryOtherBotIds: normalizeBotIdList(memoryOtherBotIds),
      initialRevision,
      isAborted,
      onToolDisclosure: typeof onToolDisclosure === "function" ? onToolDisclosure : null,
      onToolCallLog: typeof onToolCallLog === "function" ? onToolCallLog : null,
      traceSeq: 0,
      traceRecords: [],
      startedAt: Date.now(),
      nowMs: fixedNow,
      expiresAt: Date.now() + Math.max(10_000, Number(ttlMs) || 600_000),
      requestCount: 0,
      executionCount: 0,
      maxCalls: safeMaxCalls,
      maxRequests: safeMaxRequests,
      cache: new Map(),
      seenDateMemories: new Set(),
    };
    activeTurns.set(key, record);
    return {
      turnId,
      getTraceRecords: () => [...record.traceRecords],
      clearTraceRecords: () => { record.traceRecords.length = 0; },
      end: () => {
        const cur = activeTurns.get(key);
        if (cur && cur.turnId === turnId) {
          cur.cache?.clear?.();
          activeTurns.delete(key);
        }
      },
    };
  }

  function dispatchToolCall(token, toolName, rawArgs) {
    const presentedToken = String(token || "").trim();
    const sess = activeLeases.get(presentedToken);
    if (!sess) return { status: 401, body: { ok: false, reason: "unauthorized_session" } };
    if (sess.state === "provisional" && (Date.now() - sess.createdAt) > PROVISIONAL_LEASE_GRACE_MS) {
      revokeSingleLease(sess, "provisional_expired");
      return { status: 401, body: { ok: false, reason: "unauthorized_session" } };
    }
    if (!ALLOWED_TOOLS.has(toolName)) {
      return { status: 403, body: { ok: false, reason: "tool_not_allowed" } };
    }
    const turn = activeTurns.get(sess.chatKey);
    if (!turn) {
      return { status: 403, body: { ok: false, reason: "no_active_turn" } };
    }
    if (turn.sessionToken && turn.sessionToken !== presentedToken) {
      return { status: 403, body: { ok: false, reason: "lease_mismatch" } };
    }
    if (sess.botId && turn.botId && sess.botId !== turn.botId) {
      return { status: 403, body: { ok: false, reason: "account_switched" } };
    }
    if (Date.now() > turn.expiresAt || (typeof turn.isAborted === "function" && turn.isAborted())) {
      return { status: 403, body: { ok: false, reason: "turn_expired_or_aborted" } };
    }
    const db = getDb();
    const liveBot = getActiveBotId(db);
    if (!liveBot || liveBot !== turn.botId) {
      return { status: 403, body: { ok: false, reason: "account_switched" } };
    }
    const isRevisionStale = () => computeAuthorizedRevision(turn.chatKey, turn.allowedScopes) !== turn.initialRevision;
    if (isRevisionStale()) {
      return { status: 409, body: { ok: false, reason: "turn_revision_stale" } };
    }
    refreshMemoryAccess(db);
    for (const rid of turn.requesterIds || []) {
      if (!memoryUserAllowed(rid) || isBlockedUser(rid)) {
        return { status: 200, body: { ok: false, reason: "requester_blocked" } };
      }
    }

    // Strip null/undefined OpenAI JSON args and any spoofed privilege/scope fields from model arguments.
    const isValidRawObject = rawArgs === undefined || rawArgs === null || (typeof rawArgs === "object" && !Array.isArray(rawArgs));
    const strippedArgs = isValidRawObject && rawArgs
      ? stripNullValues(rawArgs)
      : {};
    delete strippedArgs.botId;
    delete strippedArgs.bot_id;
    delete strippedArgs.scope;
    delete strippedArgs.chatKey;
    delete strippedArgs.chat_key;
    delete strippedArgs.groupId;
    delete strippedArgs.group_id;
    delete strippedArgs.requesterId;
    delete strippedArgs.requesterIds;
    delete strippedArgs.isOwner;
    delete strippedArgs.ownerQQ;
    delete strippedArgs.allowedScopes;
    delete strippedArgs.ignoredBotIds;
    delete strippedArgs.memoryOtherBotIds;
    delete strippedArgs.configuredBotIds;

    turn.requestCount += 1;
    stats.requestCount += 1;
    if (turn.requestCount > turn.maxRequests) {
      stats.budgetBlocked += 1;
      const body = {
        ok: false,
        reason: "turn_request_budget_exceeded",
        hint: "Total memory tool request limit reached for this turn; answer concisely using evidence already gathered.",
      };
      recordToolCallTrace(turn, db, {
        toolName,
        args: strippedArgs,
        result: body,
        elapsedMs: 0,
        cacheHit: false,
        responseBytes: Buffer.byteLength(JSON.stringify(body), "utf8"),
      });
      return { status: 200, body };
    }

    const normRes = isValidRawObject
      ? validateAndNormalizeReadonlyToolArgs(toolName, strippedArgs)
      : { ok: false, reason: "invalid_tool_arguments" };
    if (!normRes.ok) {
      stats.errorCount += 1;
      stats.totalCalls += 1;
      if (Object.hasOwn(stats.byTool, toolName)) stats.byTool[toolName] += 1;
      recordToolCallTrace(turn, db, {
        toolName,
        args: strippedArgs,
        result: normRes,
        elapsedMs: 0,
        cacheHit: false,
        responseBytes: Buffer.byteLength(JSON.stringify(normRes), "utf8"),
      });
      return { status: 200, body: normRes };
    }
    const args = normRes.args;

    const cacheKey = `${toolName}:${stableJson(args)}`;
    const cached = turn.cache.get(cacheKey);
    if (cached) {
      if (isRevisionStale()) {
        return { status: 409, body: { ok: false, reason: "turn_revision_stale" } };
      }
      cached.hits += 1;
      if (cached.hits > MAX_DUPLICATE_REPEATS_PER_TURN) {
        stats.duplicateBlocked += 1;
        const body = {
          ok: false,
          reason: "duplicate_tool_call_limit",
          hint: "Already returned identical result in this turn; synthesize your answer from the prior result or adjust query parameters.",
        };
        if (!isRevisionStale()) {
          recordToolCallTrace(turn, db, {
            toolName,
            args,
            priorResult: cached.result,
            result: body,
            elapsedMs: 0,
            cacheHit: false,
            responseBytes: Buffer.byteLength(JSON.stringify(body), "utf8"),
          });
        }
        return { status: 200, body };
      }
      stats.cacheHitCount += 1;
      stats.deduplicated += 1;
      if (!isRevisionStale()) {
        notifyDisclosure(turn, toolName, cached.result);
        recordToolCallTrace(turn, db, {
          toolName,
          args,
          result: cached.result,
          elapsedMs: 0,
          cacheHit: true,
          responseBytes: cached.bytes,
        });
      }
      return { status: 200, body: cached.wire };
    }

    if (turn.executionCount >= turn.maxCalls) {
      stats.budgetBlocked += 1;
      const body = {
        ok: false,
        reason: "turn_tool_budget_exceeded",
        hint: "Memory tool call budget reached for this turn; answer concisely using evidence already gathered.",
      };
      recordToolCallTrace(turn, db, {
        toolName,
        args,
        result: body,
        elapsedMs: 0,
        cacheHit: false,
        responseBytes: Buffer.byteLength(JSON.stringify(body), "utf8"),
      });
      return { status: 200, body };
    }

    const ctx = {
      db,
      botId: turn.botId,
      chatKey: turn.chatKey,
      requesterId: turn.requesterId,
      requesterIds: turn.requesterIds,
      isOwner: turn.isOwner,
      ownerQQ: turn.ownerQQ,
      allowedScopes: turn.allowedScopes,
      ignoredBotIds: turn.ignoredBotIds,
      memoryOtherBotIds: turn.memoryOtherBotIds,
      nowMs: turn.nowMs,
      isRevisionStale,
    };

    turn.executionCount += 1;
    stats.executionCount += 1;
    stats.totalCalls += 1;
    if (Object.hasOwn(stats.byTool, toolName)) stats.byTool[toolName] += 1;

    const t0 = performance.now();
    try {
      let result, datePlan;
      if (toolName === "memory_query_person") result = queryPerson(ctx, args);
      else if (toolName === "memory_query_by_date") {
        datePlan = queryByDateTool(ctx, args, turn.seenDateMemories);
        result = datePlan.result;
      }
      else if (toolName === "memory_query_event") result = queryEvent(ctx, args);
      else if (toolName === "memory_query_evidence") result = queryEvidence(ctx, args);
      else result = { ok: false, reason: "unknown_tool" };
      const elapsedMs = Math.max(0, Math.round(performance.now() - t0));
      if (isRevisionStale() || result?.reason === "turn_stale") {
        return { status: 409, body: { ok: false, reason: "turn_revision_stale" } };
      }
      const wire = datePlan?.wire ?? result;
      const bytes = Buffer.byteLength(JSON.stringify(wire), "utf8");
      stats.totalResponseBytes += bytes;
      if (bytes > stats.maxResponseBytes) stats.maxResponseBytes = bytes;
      if (result?.budgetTrimmed) stats.trimmedResponses += 1;
      const cacheable = result?.ok === true && result?.ftsIncomplete !== true;
      if (result?.ok === false) {
        stats.errorCount += 1;
      } else if (cacheable) {
        turn.cache.set(cacheKey, { result, wire, hits: 1, bytes });
      }
      if (!isRevisionStale()) {
        recordToolCallTrace(turn, db, {
          toolName,
          args,
          result,
          elapsedMs,
          cacheHit: false,
          responseBytes: bytes,
        });
        notifyDisclosure(turn, toolName, result);
      }
      for (const version of datePlan?.sentVersions ?? []) turn.seenDateMemories.add(version);
      return { status: 200, body: wire };
    } catch (err) {
      const elapsedMs = Math.max(0, Math.round(performance.now() - t0));
      stats.errorCount += 1;
      log("[memory-tool-bridge] tool error:", toolName, err?.message || String(err));
      const body = { ok: false, reason: "query_error" };
      if (!isRevisionStale()) {
        recordToolCallTrace(turn, db, {
          toolName,
          args,
          result: body,
          elapsedMs,
          cacheHit: false,
          responseBytes: Buffer.byteLength(JSON.stringify(body), "utf8"),
        });
      }
      return { status: 500, body };
    }
  }

  async function ensureStarted() {
    if (server && port > 0) return { url: `http://127.0.0.1:${port}`, port };
    if (startingPromise) return startingPromise;
    startingPromise = new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        const route = String(req.url || "").split("?")[0];
        const auth = String(req.headers.authorization || "");
        const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
        if (req.method === "GET" && route === "/alive") {
          const alive = checkLeaseAlive(token);
          res.writeHead(alive.status, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(alive.body));
          return;
        }
        if (req.method !== "POST" || route !== "/query") {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, reason: "not_found" }));
          return;
        }
        let bytes = 0;
        const chunks = [];
        let aborted = false;
        req.on("data", (chunk) => {
          bytes += chunk.length;
          if (bytes > MAX_BODY_BYTES) {
            aborted = true;
            res.writeHead(413, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, reason: "payload_too_large" }));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        req.on("end", () => {
          if (aborted) return;
          let payload;
          try {
            payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, reason: "invalid_json" }));
            return;
          }
          const out = dispatchToolCall(token, String(payload?.tool || ""), payload?.args);
          res.writeHead(out.status, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(out.body));
        });
      });
      srv.on("error", (err) => {
        startingPromise = null;
        reject(err);
      });
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        server = srv;
        port = typeof addr === "object" && addr ? addr.port : 0;
        server.unref?.();
        resolve({ url: `http://127.0.0.1:${port}`, port });
      });
    });
    return startingPromise;
  }

  function getBridgeUrl() {
    return port > 0 ? `http://127.0.0.1:${port}` : "";
  }

  async function close() {
    revokeSessionLease({ all: true }, { reason: "bridge_closed" });
    for (const turn of activeTurns.values()) {
      turn.cache?.clear?.();
    }
    activeTurns.clear();
    activeLeases.clear();
    boundLeaseByScope.clear();
    legacyChatToken.clear();
    const srv = server;
    server = null;
    port = 0;
    startingPromise = null;
    if (!srv) return;
    await new Promise((resolve) => srv.close(() => resolve()));
  }

  function getStats() {
    return {
      ...stats,
      byTool: { ...stats.byTool },
      avgResponseBytes: stats.totalCalls ? Math.round(stats.totalResponseBytes / stats.totalCalls) : 0,
    };
  }

  return {
    ensureStarted,
    getBridgeUrl,
    createSessionLease,
    bindSessionLease,
    getBoundSessionLease,
    revokeSessionLease,
    checkLeaseAlive,
    listActiveLeases,
    getOrCreateSessionToken,
    revokeSessionToken,
    beginTurn,
    dispatchToolCall,
    getStats,
    close,
  };
}
