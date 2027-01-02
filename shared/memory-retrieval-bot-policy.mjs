const QQ_RE = /^\d{5,15}$/;

function parseJsonSafe(raw, fallback) {
  if (!raw || typeof raw !== "string") return fallback;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" ? v : fallback;
  } catch {
    return fallback;
  }
}

export function normalizeBotIdList(...lists) {
  const out = new Set();
  for (const list of lists) {
    if (!list) continue;
    const iter = Array.isArray(list) || list instanceof Set ? list : [list];
    for (const item of iter) {
      const id = String(item ?? "").trim();
      if (QQ_RE.test(id)) out.add(id);
    }
  }
  return [...out];
}

export function createRetrievalBotPolicy({
  db,
  botId = "",
  ownerQQ = "",
  requesterIds = [],
  resolvedPersonId = "",
  configuredBotIds = [],
  ignoredBotIds = [],
  memoryOtherBotIds = [],
} = {}) {
  const selfId = String(botId || "").trim();
  const ownerId = String(ownerQQ || "").trim();
  const targetId = String(resolvedPersonId || "").trim();
  const exemptIds = new Set(
    [selfId, ownerId, ...(Array.isArray(requesterIds) ? requesterIds : []), targetId]
      .map((s) => String(s || "").trim())
      .filter((s) => QQ_RE.test(s)),
  );
  const knownBotAccountSet = new Set();
  const manualHumanIds = new Set();

  if (db && selfId) {
    try {
      const rows = db.prepare(`
        SELECT user_id, is_automated, owner_fields_json
        FROM accessible_profiles WHERE bot_id = ?
      `).all(selfId);
      for (const r of rows) {
        const uid = String(r.user_id || "").trim();
        if (!QQ_RE.test(uid) || uid === selfId || uid === ownerId) continue;
        const manualArr = parseJsonSafe(r.owner_fields_json, []);
        const manual = new Set(Array.isArray(manualArr) ? manualArr.map(String) : []);
        if (manual.has("is_automated")) {
          if (Number(r.is_automated) === 0) {
            manualHumanIds.add(uid);
          } else if (Number(r.is_automated) === 1) {
            knownBotAccountSet.add(uid);
          }
        }
      }
    } catch {}
  }

  for (const cid of normalizeBotIdList(configuredBotIds, ignoredBotIds, memoryOtherBotIds)) {
    if (cid === selfId || cid === ownerId) continue;
    manualHumanIds.delete(cid);
    knownBotAccountSet.add(cid);
  }

  const excludedSenderSet = new Set();
  for (const uid of knownBotAccountSet) {
    if (!exemptIds.has(uid)) excludedSenderSet.add(uid);
  }

  return {
    excludedSenderIds: [...excludedSenderSet],
    excludedSenderSet,
    isKnownBotAccount(uid) {
      return knownBotAccountSet.has(String(uid ?? "").trim());
    },
    excludeMemorySpeaker(speakerQQ) {
      const s = String(speakerQQ ?? "").trim();
      return Boolean(s && excludedSenderSet.has(s));
    },
    classifyLog(row) {
      if (!row) return { exclude: false, penalty: 0 };
      const sid = String(row.sender_id ?? "").trim();
      if (row.is_bot) {
        if (!sid || sid === selfId || sid === "bot" || sid === "self" || exemptIds.has(sid)) {
          return { exclude: false, penalty: 0 };
        }
        if (manualHumanIds.has(sid)) return { exclude: false, penalty: 0 };
        return { exclude: true, reason: "account", penalty: 0 };
      }
      if (exemptIds.has(sid)) return { exclude: false, penalty: 0 };
      if (excludedSenderSet.has(sid)) return { exclude: true, reason: "account", penalty: 0 };
      if (manualHumanIds.has(sid)) return { exclude: false, penalty: 0 };
      return { exclude: false, penalty: 0 };
    },
  };
}
