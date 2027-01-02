/**
 * Shared read-only memory tool definitions and JSON schemas.
 * Consumed by BOTH:
 * - `mcp/memory-readonly-server.mjs` (ACP / hepcat-bot MCP transport)
 * - OpenAI Responses function-tool adapter (hepcat-gpt native function tools)
 */

export const DAY_PART_ENUM = Object.freeze([
  "all",
  "early_morning",
  "morning",
  "noon",
  "afternoon",
  "evening",
  "night",
]);

const DAY_PART_GUIDE =
  "Shanghai (UTC+8) half-open interval [start, end). " +
  "Sub-day windows via dayPart: early_morning=00:00-06:00, morning=05:00-12:00, noon=11:00-14:00, afternoon=12:00-18:00, evening=18:00-24:00, night=20:00-24:00; " +
  "specify dayPart on the initial call whenever targeting a sub-day window. ";

export const TIME_SPEC_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  description:
    DAY_PART_GUIDE + "Structured Shanghai (UTC+8) time window. Provide EXACTLY ONE selector form: " +
    "(1) ISO calendar date { date: 'YYYY-MM-DD', dayPart?, startHour?, endHour?, durationDays? }, " +
    "(2) numeric calendar date { year?, month, day, dayPart?, startHour?, endHour?, durationDays? }, " +
    "(3) relative { unit: 'day'|'week'|'month', offset?: integer, reference?: 'now'|'anchor_date', anchorDate?, weekday?: 1..7 (only with unit='week'), dayOfMonth?: 1..31 (only with unit='month'), dayPart?, startHour?, endHour?, durationDays? } (offset=0 is current unit period, offset=-1 is previous unit period; sub-day modifiers dayPart/startHour/endHour and durationDays apply ONLY to single-day targets: unit='day', unit='week' with weekday, or unit='month' with dayOfMonth; omit sub-day modifiers and durationDays for whole-week or whole-month windows), or " +
    "(4) explicit epoch { startMs, endMs } (for arbitrary or cross-midnight spans). " +
    "Never pass an empty object, unknown fields, natural-language strings, or conflicting selector forms.",
  properties: {
    date: {
      type: "string",
      pattern: "^\\d{4}-\\d{2}-\\d{2}$",
      description: "Strict Shanghai ISO calendar date formatted as YYYY-MM-DD.",
    },
    startMs: { type: "integer" },
    endMs: { type: "integer" },
    year: { type: "integer" },
    month: { type: "integer", minimum: 1, maximum: 12 },
    day: { type: "integer", minimum: 1, maximum: 31 },
    reference: { type: "string", enum: ["now", "anchor_date"] },
    anchorDate: {
      anyOf: [
        { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
        {
          type: "object",
          additionalProperties: false,
          properties: {
            date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
            year: { type: "integer" },
            month: { type: "integer", minimum: 1, maximum: 12 },
            day: { type: "integer", minimum: 1, maximum: 31 },
          },
        },
      ],
    },
    unit: { type: "string", enum: ["day", "week", "month"] },
    offset: { type: "integer" },
    weekday: { type: "integer", minimum: 1, maximum: 7 },
    dayOfMonth: { type: "integer", minimum: 1, maximum: 31 },
    durationDays: { type: "integer", minimum: 1, maximum: 366 },
    dayPart: {
      type: "string",
      enum: [...DAY_PART_ENUM],
      description: DAY_PART_GUIDE,
    },
    partOfDay: {
      type: "string",
      enum: [...DAY_PART_ENUM],
      description: "Alias for dayPart.",
    },
    startHour: { type: "integer", minimum: 0, maximum: 23 },
    endHour: { type: "integer", minimum: 1, maximum: 24 },
  },
});

export const MEMORY_READONLY_TOOLS = Object.freeze([
  {
    name: "memory_query_person",
    description:
      "Read-only lookup of a member record within authorized scopes (current group in groups, DM peer in non-owner DMs, all authorized scopes including per-room active display names in owner private DM). " +
      "Default purpose='intro' returns scoped Wiki card, active memories, relations, profile fields, and recent visible messages. " +
      "purpose='topic' returns the same payload with memories ranked by facets. " +
      "purpose='identity' returns ONLY bare userId and name/alias mapping (zero memories, zero Wiki card, zero relations).",
    inputSchema: {
      type: "object",
      properties: {
        personRef: {
          type: "string",
          description: "Target member identifier: numeric QQ ID string (preferred when available in context) or visible display name/alias in this chat.",
        },
        purpose: {
          type: "string",
          enum: ["identity", "intro", "topic"],
          description: "Return-payload selector: 'intro' (default) returns full profile, scoped Wiki card, memories, relations, and recent messages; 'topic' ranks memories by facets; 'identity' returns ONLY bare userId and name/alias mapping.",
        },
        facets: {
          type: "array",
          items: { type: "string" },
          description: "Optional lexical filter terms when purpose='topic'.",
        },
        maxRecent: {
          type: "integer",
          minimum: 0,
          maximum: 25,
          description: "Max recent visible messages from this member to include (default 12).",
        },
      },
      required: ["personRef"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_query_by_date",
    description:
      DAY_PART_GUIDE + "Read-only chronological timeline and active-memory lookup over a structured Shanghai (UTC+8) time window. " +
      "timeline samples messages from the current active chat room (chatKey), while memories span the turn's authorized scopes (in owner private DM, use memory_query_event to search chat logs across authorized groups). " +
      "Other automated bots are excluded by default unless personRef targets that bot (coverage.otherBotFilteredCount reports excluded bot lines). " +
      "purpose='recap' prioritizes message timeline sampling; purpose='schedule' prioritizes time-bounded/scheduled memories; purpose='auto' selects automatically. " +
      "timeSpec MUST be a non-empty structured object (ISO date, year/month/day, relative unit/offset, or startMs/endMs; never an empty object or natural-language string).",
    inputSchema: {
      type: "object",
      properties: {
        purpose: { type: "string", enum: ["auto", "recap", "schedule"], description: "Default 'auto'. 'recap' prioritizes timeline sampling; 'schedule' prioritizes time-bounded memories." },
        timeSpec: TIME_SPEC_SCHEMA,
        personRef: {
          type: "string",
          description: "Optional QQ ID or visible display name/alias to filter messages and memories to one member.",
        },
        budget: {
          type: "integer",
          minimum: 10,
          maximum: 60,
          description: "Max sampled timeline lines (default 45).",
        },
        limit: {
          type: "integer",
          minimum: 10,
          maximum: 60,
          description: "Alias for budget.",
        },
        maxLogId: { type: "integer", minimum: 0 },
        snapshotMaxLogId: {
          type: "integer",
          minimum: 0,
          description: "Stable upper-bound log ID snapshot from previous page (alias for maxLogId).",
        },
        afterCreatedAt: {
          type: "integer",
          minimum: 0,
          description: "Composite pagination cursor timestamp (ms) from previous coverage.nextAfterCreatedAt.",
        },
        afterLogId: {
          type: "integer",
          minimum: 0,
          description: "Composite pagination cursor log ID paired with afterCreatedAt from previous coverage.nextAfterLogId.",
        },
      },
      required: ["timeSpec"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_query_event",
    description:
      "Read-only lexical (FTS5) and structured-filter lookup across visible memories and chat logs within authorized scopes (current room in groups and non-owner DMs; all authorized scopes and group logs in owner private DM). " +
      "At least one of topicTerms, personRef, or timeSpec is required. " +
      "Other automated bots are excluded by default unless personRef targets that bot.",
    inputSchema: {
      type: "object",
      properties: {
        topicTerms: {
          type: "array",
          items: { type: "string" },
          description: "Lexical search terms matched against visible memories and chat logs (up to 12 non-empty strings).",
        },
        personRef: {
          type: "string",
          description: "Optional QQ ID or visible display name/alias of the member involved.",
        },
        timeSpec: TIME_SPEC_SCHEMA,
        includeHistory: {
          type: "boolean",
          description: "Include revision history on updated memories (default true).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 30,
          description: "Max results per section (default 15).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_query_evidence",
    description:
      "Read-only primary-source lookup by explicit record IDs returned by prior memory queries within authorized scopes (current room in groups and non-owner DMs; all authorized scopes and group logs in owner private DM). At least one non-empty positive-integer ID list (memoryIds or logIds) is required.",
    inputSchema: {
      type: "object",
      properties: {
        logIds: {
          type: "array",
          items: { type: "integer" },
          description: "Up to 20 positive integer chat_log IDs to inspect.",
        },
        memoryIds: {
          type: "array",
          items: { type: "integer" },
          description: "Up to 20 positive integer memory IDs to inspect.",
        },
      },
      additionalProperties: false,
    },
  },
]);

export const MEMORY_READONLY_TOOL_NAMES = new Set(MEMORY_READONLY_TOOLS.map(t => t.name));

const PERSON_ID_ALIASES = Object.freeze([
  "qq",
  "userId",
  "user_id",
  "targetQQ",
  "target_qq",
]);

const PERSON_NAME_ALIASES = Object.freeze([
  "name",
  "nickname",
]);

const TOPIC_TERMS_ALIASES = Object.freeze([
  "keywords",
  "terms",
  "topics",
  "topic",
  "keyword",
]);

const TIME_SPEC_KEYS = Object.freeze(Object.keys(TIME_SPEC_SCHEMA.properties));

const ALLOWED_TOOL_KEYS = Object.freeze(
  Object.fromEntries(
    MEMORY_READONLY_TOOLS.map((t) => [t.name, new Set(Object.keys(t.inputSchema.properties))]),
  ),
);

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const VALIDATION_ERROR_SYM = Symbol("readonlyToolValidationError");

function isAsciiDigitsId(str) {
  const s = str.startsWith("@") ? str.slice(1) : str;
  if (s.length < 5 || s.length > 15) return false;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function parsePersonRefScalar(val) {
  if (typeof val === "string") {
    return { ok: true, value: val.trim() };
  }
  if (typeof val === "number") {
    if (Number.isSafeInteger(val) && val > 0) {
      return { ok: true, value: String(val) };
    }
    return { ok: false, reason: "invalid_person_ref_type" };
  }
  return { ok: false, reason: "invalid_person_ref_type" };
}

function parseStringTermsField(val, reason) {
  if (typeof val === "string") {
    const t = val.trim();
    return { ok: true, list: t ? [t] : [] };
  }
  if (Array.isArray(val)) {
    const list = [];
    for (const item of val) {
      if (item === null || item === undefined) continue;
      if (typeof item !== "string") return { ok: false, reason };
      const t = item.trim();
      if (t) list.push(t);
    }
    return { ok: true, list };
  }
  return { ok: false, reason };
}

function parseEvidenceIdField(val) {
  const items = Array.isArray(val) ? val : [val];
  const ids = [];
  for (const item of items) {
    if (typeof item !== "number" || !Number.isSafeInteger(item) || item <= 0) {
      return { ok: false, reason: "invalid_evidence_id" };
    }
    if (!ids.includes(item)) ids.push(item);
  }
  return { ok: true, ids };
}

export function validateAndNormalizeReadonlyToolArgs(toolName, rawArgs) {
  if (!MEMORY_READONLY_TOOL_NAMES.has(toolName)) {
    return { ok: false, reason: "unknown_tool" };
  }
  if (rawArgs && typeof rawArgs === "object" && rawArgs[VALIDATION_ERROR_SYM]?.ok === false) {
    return rawArgs[VALIDATION_ERROR_SYM];
  }
  if (rawArgs !== undefined && rawArgs !== null && (typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
    return { ok: false, reason: "invalid_tool_arguments" };
  }

  // Note: null/undefined top-level fields are treated as omitted for OpenAI Responses API
  // function-calling compatibility (strict:false models emit null for unused optional fields).
  const out = {};
  if (rawArgs) {
    for (const k of Object.keys(rawArgs)) {
      if (FORBIDDEN_PROTO_KEYS.has(k)) {
        return { ok: false, reason: "unknown_tool_argument", field: k };
      }
      const v = rawArgs[k];
      if (v === undefined || v === null) continue;
      out[k] = v;
    }
  }

  if (
    toolName === "memory_query_person" ||
    toolName === "memory_query_by_date" ||
    toolName === "memory_query_event"
  ) {
    let canonRef = "";
    const hadCanonRef = Object.hasOwn(out, "personRef");
    if (hadCanonRef) {
      const parsed = parsePersonRefScalar(out.personRef);
      if (!parsed.ok) return parsed;
      canonRef = parsed.value;
    }
    const idValues = new Set();
    for (const key of PERSON_ID_ALIASES) {
      if (!Object.hasOwn(out, key)) continue;
      const parsed = parsePersonRefScalar(out[key]);
      if (!parsed.ok) return parsed;
      if (parsed.value) {
        if (!isAsciiDigitsId(parsed.value)) {
          return { ok: false, reason: "invalid_person_ref_type" };
        }
        idValues.add(parsed.value.startsWith("@") ? parsed.value.slice(1) : parsed.value);
      }
      delete out[key];
    }
    if (idValues.size > 1) {
      return { ok: false, reason: "conflicting_person_ref" };
    }
    const explicitId = idValues.size === 1 ? [...idValues][0] : "";
    const normalizedCanonDigits = canonRef && isAsciiDigitsId(canonRef)
      ? (canonRef.startsWith("@") ? canonRef.slice(1) : canonRef)
      : "";
    if (canonRef && explicitId && (normalizedCanonDigits || canonRef) !== explicitId) {
      return { ok: false, reason: "conflicting_person_ref" };
    }
    const nameValues = new Set();
    for (const key of PERSON_NAME_ALIASES) {
      if (!Object.hasOwn(out, key)) continue;
      const parsed = parsePersonRefScalar(out[key]);
      if (!parsed.ok) return parsed;
      if (parsed.value) nameValues.add(parsed.value);
      delete out[key];
    }
    if (nameValues.size > 1) {
      return { ok: false, reason: "conflicting_person_ref" };
    }
    if (canonRef && !explicitId && !isAsciiDigitsId(canonRef) && nameValues.size > 0 && !nameValues.has(canonRef)) {
      return { ok: false, reason: "conflicting_person_ref" };
    }
    const resolvedRef = (normalizedCanonDigits || canonRef) || explicitId || (nameValues.size === 1 ? [...nameValues][0] : "");
    if (resolvedRef) {
      out.personRef = resolvedRef;
    } else if (toolName === "memory_query_person") {
      if (hadCanonRef) out.personRef = "";
    } else {
      delete out.personRef;
    }
  }

  if (toolName === "memory_query_by_date" || toolName === "memory_query_event") {
    const presentTopTimeKeys = TIME_SPEC_KEYS.filter((k) => Object.hasOwn(out, k));
    if (Object.hasOwn(out, "timeSpec")) {
      if (typeof out.timeSpec !== "object" || out.timeSpec === null || Array.isArray(out.timeSpec)) {
        return { ok: false, reason: "time_spec_must_be_object" };
      }
      if (presentTopTimeKeys.length > 0) {
        return { ok: false, reason: "conflicting_time_spec" };
      }
    } else if (presentTopTimeKeys.length > 0) {
      const lifted = {};
      for (const k of presentTopTimeKeys) {
        lifted[k] = out[k];
        delete out[k];
      }
      out.timeSpec = lifted;
    }
  }

  if (toolName === "memory_query_person") {
    if (Object.hasOwn(out, "purpose")) {
      if (typeof out.purpose !== "string" || !["identity", "intro", "topic"].includes(out.purpose.trim())) {
        return { ok: false, reason: "invalid_purpose" };
      }
      out.purpose = out.purpose.trim();
    } else {
      out.purpose = "intro";
    }
    if (Object.hasOwn(out, "facets")) {
      const pf = parseStringTermsField(out.facets, "invalid_facets");
      if (!pf.ok) return pf;
      out.facets = pf.list;
    }
    if (Object.hasOwn(out, "maxRecent")) {
      if (typeof out.maxRecent !== "number" || !Number.isSafeInteger(out.maxRecent) || out.maxRecent < 0) {
        return { ok: false, reason: "invalid_numeric_argument", field: "maxRecent" };
      }
    }
  } else if (toolName === "memory_query_by_date") {
    if (Object.hasOwn(out, "purpose")) {
      if (typeof out.purpose !== "string" || !["auto", "recap", "schedule"].includes(out.purpose.trim())) {
        return { ok: false, reason: "invalid_purpose" };
      }
      out.purpose = out.purpose.trim();
    }
    for (const numField of ["budget", "limit", "maxLogId", "snapshotMaxLogId", "afterCreatedAt", "afterLogId"]) {
      if (Object.hasOwn(out, numField)) {
        if (typeof out[numField] !== "number" || !Number.isSafeInteger(out[numField]) || out[numField] < 0) {
          return { ok: false, reason: "invalid_numeric_argument", field: numField };
        }
      }
    }
    if (Object.hasOwn(out, "limit")) {
      if (Object.hasOwn(out, "budget") && out.budget !== out.limit) {
        return { ok: false, reason: "conflicting_numeric_alias", field: "limit" };
      }
      out.budget = out.limit;
      delete out.limit;
    }
    if (Object.hasOwn(out, "snapshotMaxLogId")) {
      if (Object.hasOwn(out, "maxLogId") && out.maxLogId !== out.snapshotMaxLogId) {
        return { ok: false, reason: "conflicting_numeric_alias", field: "snapshotMaxLogId" };
      }
      out.maxLogId = out.snapshotMaxLogId;
      delete out.snapshotMaxLogId;
    }
  } else if (toolName === "memory_query_event") {
    const termSets = [];
    if (Object.hasOwn(out, "topicTerms")) {
      const pt = parseStringTermsField(out.topicTerms, "invalid_topic_terms");
      if (!pt.ok) return pt;
      if (pt.list.length > 0) termSets.push(pt.list);
      out.topicTerms = pt.list;
    }
    for (const key of TOPIC_TERMS_ALIASES) {
      if (!Object.hasOwn(out, key)) continue;
      const pt = parseStringTermsField(out[key], "invalid_topic_terms");
      if (!pt.ok) return pt;
      if (pt.list.length > 0) termSets.push(pt.list);
      delete out[key];
    }
    if (termSets.length > 1) {
      const firstSig = JSON.stringify(termSets[0]);
      if (termSets.some((s) => JSON.stringify(s) !== firstSig)) {
        return { ok: false, reason: "conflicting_topic_terms" };
      }
    }
    if (termSets.length > 0) {
      out.topicTerms = termSets[0];
    }
    if (Object.hasOwn(out, "includeHistory") && typeof out.includeHistory !== "boolean") {
      return { ok: false, reason: "invalid_include_history" };
    }
    if (Object.hasOwn(out, "limit")) {
      if (typeof out.limit !== "number" || !Number.isSafeInteger(out.limit) || out.limit < 1) {
        return { ok: false, reason: "invalid_numeric_argument", field: "limit" };
      }
    }
  } else if (toolName === "memory_query_evidence") {
    const normalizeIdPair = (pluralKey, singularKey) => {
      let pluralIds = null;
      let singularIds = null;
      if (Object.hasOwn(out, pluralKey)) {
        const p = parseEvidenceIdField(out[pluralKey]);
        if (!p.ok) return p;
        pluralIds = p.ids;
      }
      if (Object.hasOwn(out, singularKey)) {
        const s = parseEvidenceIdField(out[singularKey]);
        if (!s.ok) return s;
        singularIds = s.ids;
        delete out[singularKey];
      }
      if (pluralIds && pluralIds.length > 0 && singularIds && singularIds.length > 0) {
        if (JSON.stringify(pluralIds) !== JSON.stringify(singularIds)) {
          return { ok: false, reason: "conflicting_evidence_ids" };
        }
      }
      const finalIds = (pluralIds && pluralIds.length > 0) ? pluralIds : (singularIds || pluralIds);
      if (finalIds !== null) out[pluralKey] = finalIds;
      return { ok: true };
    };
    const mCheck = normalizeIdPair("memoryIds", "memoryId");
    if (!mCheck.ok) return mCheck;
    const lCheck = normalizeIdPair("logIds", "logId");
    if (!lCheck.ok) return lCheck;
  }

  const allowedKeys = ALLOWED_TOOL_KEYS[toolName];
  for (const k of Object.keys(out)) {
    if (!allowedKeys.has(k)) {
      return { ok: false, reason: "unknown_tool_argument", field: k };
    }
  }

  return { ok: true, args: out };
}

export function normalizeReadonlyToolArgs(toolName, rawArgs) {
  const res = validateAndNormalizeReadonlyToolArgs(toolName, rawArgs);
  if (res.ok) return res.args;
  const errHolder = {};
  Object.defineProperty(errHolder, VALIDATION_ERROR_SYM, {
    value: res,
    enumerable: false,
    configurable: false,
  });
  return errHolder;
}

export function toOpenAiMemoryFunctionTools() {
  return MEMORY_READONLY_TOOLS.map(t => ({
    type: "function",
    name: t.name,
    description: t.description,
    parameters: t.inputSchema,
    strict: false,
  }));
}
