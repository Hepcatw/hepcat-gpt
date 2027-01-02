// The chat ledger is the only copy of the dialogue. Store small, versioned
// extracts separately so rotating a Responses session never resets the story.
import { inSavepoint, readStatement } from "./sqlite-helpers.mjs";
import { memoryScopeAllowed } from "./memory-access.mjs";

export const RESPONSE_IDLE_MS = 30 * 60 * 1000;

export function speakerHeader(seenNames, sid, name = "") {
  const id = String(sid || "").trim();
  const cleanName = String(name || "").trim();
  if (cleanName && cleanName !== id && seenNames?.get(id) !== cleanName) {
    seenNames?.set(id, cleanName);
    return `${cleanName}(${id}): `;
  }
  return `(${id}): `;
}

export function replayBounds(cfg = {}) {
  const target = Math.max(0, Math.min(256, Math.round(Number(cfg?.workingMemoryTurns ?? 10) || 0)));
  if (target <= 0) return { target: 0, low: 0, high: 0 };
  if (cfg?.workingMemoryBatchEnabled === false) return { target, low: target, high: target };
  const margin = target < 3 ? 0 : Math.max(1, Math.min(4, Math.floor(target / 5)));
  return {
    target,
    low: Math.max(1, target - margin),
    high: target + margin,
  };
}

export function installConversationSchema(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_visible_chat_logs ON chat_log(chat_key,id) WHERE memory_visible=1;
    CREATE VIEW IF NOT EXISTS memory_chat_log AS
      SELECT * FROM chat_log AS l WHERE l.memory_visible = 1
        AND NOT EXISTS (SELECT 1 FROM no_memory_users n WHERE n.user_id = l.sender_id)
        AND (l.chat_key NOT LIKE 'private:%' OR NOT EXISTS (SELECT 1 FROM no_memory_users n
          WHERE n.user_id=replace(substr(l.chat_key,9),':work','')));
    CREATE TABLE IF NOT EXISTS chat_context (
      chat_key TEXT NOT NULL, bot_id TEXT NOT NULL,
      reset_after INTEGER NOT NULL DEFAULT 0, through_id INTEGER NOT NULL DEFAULT 0,
      reset_at INTEGER NOT NULL DEFAULT 0,
      replay_start INTEGER NOT NULL DEFAULT 0,
      replay_target INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(chat_key, bot_id)
    );
    CREATE TABLE IF NOT EXISTS chat_episodes (
      chat_key TEXT NOT NULL, bot_id TEXT NOT NULL, speaker TEXT NOT NULL,
      slot TEXT NOT NULL, value TEXT NOT NULL, log_id INTEGER NOT NULL,
      replaced_by INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
      PRIMARY KEY(bot_id, log_id, slot)
    );
    CREATE INDEX IF NOT EXISTS idx_episode_current
      ON chat_episodes(chat_key,bot_id,speaker,slot,log_id DESC) WHERE replaced_by=0;
    CREATE INDEX IF NOT EXISTS idx_episode_log ON chat_episodes(log_id);
    CREATE TRIGGER IF NOT EXISTS episode_delete AFTER DELETE ON chat_log
      BEGIN DELETE FROM chat_episodes WHERE log_id=old.id; END;
    CREATE TRIGGER IF NOT EXISTS episode_hide AFTER UPDATE OF memory_visible ON chat_log
      WHEN new.memory_visible=0 BEGIN DELETE FROM chat_episodes WHERE log_id=old.id; END;
  `);
}

// Called once during the phone upgrade, before the new gateway starts.
// The accounts in the phone's saved config include inactive accounts. Matching
// room names alone are not sufficient evidence of historical ownership.
export function bindLegacySessions(db, cfg) {
  const id = String(cfg.botQQ || "");
  if (!/^\d{5,15}$/.test(id)) throw Error("Active bot missing");
  const groups = new Set((cfg.allowedGroups || []).map(String));
  const known = new Set([id, ...Object.keys(cfg.accounts || {})]);
  const marker = "phone_legacy_bound_v1";
  const get = () => db.prepare("SELECT value FROM app_meta WHERE key=?").get(marker);
  const status = get();
  if (status) return { ...JSON.parse(status.value), reused: true };
  const info = { rooms: 0, rows: 0, skipped: 0 };
  inSavepoint(db, () => {
    const evidence = db.prepare(`SELECT sender_id, MIN(id) AS first_id, MIN(created_at) AS first_time
      FROM chat_log WHERE chat_key=? AND bot_id='' AND is_bot=1 GROUP BY sender_id`);
    const assign = db.prepare(`UPDATE chat_log SET bot_id=? WHERE chat_key=? AND bot_id=''
      AND (id>=? OR created_at>=?)`);
    for (const {chat_key:key} of db.prepare("SELECT chat_key FROM chat_sessions").all()) {
      const room = key.match(/^group:(\d+)$/)?.[1];
      const dm = key.match(/^private:(\d+)(?::work)?$/)?.[1];
      if (!(room && (groups.has(room) || cfg.allowAllGroups)) && !(dm && dm===String(cfg.ownerQQ))) {
        info.skipped++;
        continue;
      }
      const bots = evidence.all(key).filter(row=>known.has(String(row.sender_id)));
      if (bots.length !== 1 || bots[0].sender_id !== id) { info.skipped++; continue; }
      // On a shared installation preserve anything earlier as unassigned.
      // Include the prompt immediately preceding the first confirmed reply.
      const first = bots[0];
      const minId = known.size===1 ? 0 : first.first_id;
      const result = assign.run(id,key,minId,first.first_time-5*60*1000);
      info.rows += Number(result.changes);
      info.rooms++;
    }
    db.prepare("INSERT INTO app_meta(key,value) VALUES(?,?)").run(marker,JSON.stringify(info));
  });
  return info;
}

export function resetConversationContext(db, chatKey, botId, point = null) {
  // /reset may spend a few seconds finalizing a turn. Keep later messages.
  const last = point?.afterId ?? (db.prepare("SELECT MAX(id) AS id FROM chat_log WHERE chat_key=?").get(chatKey)?.id || 0);
  db.prepare(`INSERT INTO chat_context(chat_key,bot_id,reset_after,through_id,reset_at,replay_start,replay_target) VALUES (?,?,?,?,?,0,0)
    ON CONFLICT(chat_key,bot_id) DO UPDATE SET reset_after=excluded.reset_after,through_id=excluded.through_id,reset_at=excluded.reset_at,replay_start=0,replay_target=0`)
    .run(chatKey, botId, last, last, point?.at ?? Date.now());
  db.prepare("DELETE FROM chat_episodes WHERE chat_key=? AND bot_id=?").run(chatKey, botId);
}

function isAssistant(row, selfId) {
  return Boolean(row.is_bot) || row.sender_id === "bot" || Boolean(selfId && row.sender_id === selfId);
}

// All raw-message feeds use the same account scope and explicit reset boundary,
// including the small timestamped QQ feed.
function replayRows(db, { chatKey, botId, floor, count }) {
  if (!botId) return [];
  return readStatement(db, `SELECT l.id,l.sender_id,l.sender_name,l.message_id,l.text,l.is_bot,l.created_at
      FROM memory_chat_log l WHERE l.chat_key=? AND l.bot_id=?
      AND l.id>? ORDER BY l.id DESC LIMIT ?`)
    .all(chatKey, botId, floor, count);
}

export function recentReplayRows(db, { chatKey, cfg, selfId, count }) {
  if (!memoryScopeAllowed(chatKey)) return [];
  const botId = String(cfg.botQQ || selfId || "").trim();
  if (!botId || !(Math.round(Number(cfg.workingMemoryTurns ?? 10)) > 0) || count <= 0) return [];
  const floor = readStatement(db, "SELECT reset_after FROM chat_context WHERE chat_key=? AND bot_id=?")
    .get(chatKey, botId)?.reset_after || 0;
  return replayRows(db, { chatKey, botId, floor, count }).reverse();
}

function tailStartForTurns(entries, maxTurns) {
  let turns = 0;
  let start = entries.length;
  while (start > 0 && entries.length - start < maxTurns * 4) {
    if (entries[start - 1].role === "user" && entries[start]?.role !== "user" && ++turns > maxTurns) break;
    start -= 1;
  }
  return start;
}

function countUserTurns(entries, fromIndex) {
  let turns = 0;
  for (let i = Math.max(0, fromIndex); i < entries.length; i += 1) {
    if (entries[i].role === "user" && entries[i + 1]?.role !== "user") turns += 1;
  }
  return turns;
}

export function getConversationContext(db, {
  chatKey, items = [], cfg = {}, selfId = "", allowed = () => true,
}) {
  if (!memoryScopeAllowed(chatKey)) return { history: [] };
  const botId = String(cfg.botQQ || selfId || "").trim();
  if (!botId) return { history: [] };
  selfId = String(selfId || botId);
  const isGroup = chatKey.startsWith("group:");
  const { target, low, high } = replayBounds(cfg);
  if (!target) return { history: [] };
  const cursor = readStatement(
    db,
    "SELECT reset_after, replay_start, replay_target FROM chat_context WHERE chat_key=? AND bot_id=?",
  ).get(chatKey, botId);
  const floor = Number(cursor?.reset_after) || 0;
  const prevReplayStart = Number(cursor?.replay_start) || 0;
  const prevReplayTarget = Number(cursor?.replay_target) || 0;
  const rows = replayRows(db, { chatKey, botId, floor, count: high * 4 + items.length + 20 });
  const current = new Set();
  for (const item of items) {
    // Match only the newest copy. OneBot can reuse IDs after reconnects and
    // unnumbered users may genuinely send the same message several times.
    const match = rows.find(row => !current.has(row.id) && row.sender_id === String(item.senderId)
      && (item.messageId ? row.message_id === String(item.messageId) : !row.message_id && row.text === item.text));
    if (match) current.add(match.id);
  }
  const entries = [];
  for (const r of rows.reverse()) {
    const bot = isAssistant(r, selfId);
    if (!r.text.trim() || r.text.trimStart().startsWith("/") || !allowed(r)) continue;
    if (current.has(r.id)) continue;
    entries.push({
      id: Number(r.id) || 0,
      role: bot ? "assistant" : "user",
      senderId: String(r.sender_id || ""),
      senderName: String(r.sender_name || ""),
      text: r.text,
    });
  }
  let start;
  if (prevReplayStart > floor && prevReplayTarget === target) {
    const anchorIdx = entries.findIndex((e) => e.id >= prevReplayStart);
    if (anchorIdx >= 0 && countUserTurns(entries, anchorIdx) <= high && entries.length - anchorIdx <= high * 4) {
      start = anchorIdx;
    } else {
      start = tailStartForTurns(entries, low);
    }
  } else {
    start = tailStartForTurns(entries, target);
  }
  while (start < entries.length && entries[start].role === "assistant") start += 1;
  const sliced = entries.slice(start);
  const newReplayStart = sliced[0]?.id || 0;
  if (newReplayStart > 0 && (newReplayStart !== prevReplayStart || target !== prevReplayTarget)) {
    try {
      db.prepare(`INSERT INTO chat_context(chat_key,bot_id,reset_after,through_id,reset_at,replay_start,replay_target)
        VALUES(?,?,0,0,0,?,?)
        ON CONFLICT(chat_key,bot_id) DO UPDATE SET replay_start=excluded.replay_start, replay_target=excluded.replay_target`)
        .run(chatKey, botId, newReplayStart, target);
    } catch {}
  }
  const names = isGroup ? new Map() : null;
  const history = sliced.map((e) => ({
    role: e.role,
    content: e.role === "user" && isGroup ? speakerHeader(names, e.senderId, e.senderName) + e.text : e.text,
  }));
  return { history };
}
