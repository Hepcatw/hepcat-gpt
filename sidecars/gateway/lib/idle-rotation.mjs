// One alarm per committed human turn. An alarm only retires its own session,
// never creates a new one and never sends anything to OneBot.
import { loadConfig } from "../../../shared/config.mjs";
import { getChatRevision, getChatSession, retireIdleResponseSession } from "../../../shared/memory.mjs";
import { resolveChatIdleMin, resolveChatIdleMs, responseIdleReason } from "./session-rotation.mjs";

export function createIdleRotation({
  liveChatSessions, activeChatRuns, chatQueues, enqueueChat, getChatGen, rotate,
  validateLive, cleanupOldConversation, buffered, stopping, log,
}) {
  // Called inside the same per-chat queue by both the alarm and a late wakeup.
  // After a restart no in-process evidence can be proven. Leave that gap to
  // the scheduled job rather than silently opening an archived API session.
  async function finish(chatKey, existing, cfg, { batchItems, onCommitted } = {}) {
    const reason = responseIdleReason(chatKey, cfg);
    const bot = String(cfg.botQQ || "");
    const id = existing?.conversationId;
    const idleMs = resolveChatIdleMs(cfg);
    if (!reason || !bot || !id || Date.now() - existing.lastActiveAt < idleMs) return false;
    const live = liveChatSessions.get(chatKey);
    const run = activeChatRuns.get(chatKey);
    const sameLive = live?.id === id && live.bot === bot;
    const stale = () => liveChatSessions.get(chatKey) !== live || stopping();
    if (!run || run.aborted || stale()) return false;
    let result;
    try {
      if (sameLive && live.evidenceIds.size && live.revision === getChatRevision(chatKey)
          && validateLive(chatKey, existing, live, cfg)) {
        result = await rotate({
          chatKey, existing, cfg, reason, model: live.model, client: live.client, openai: true,
          evidenceIds: new Set(live.evidenceIds), batchItems, log, onCommitted,
          isAborted: stale, onRequest: () => { run.convId = id; },
        });
      }
    } catch {
      // Failed or incomplete evidence stays eligible for scheduled extraction.
      result = { skipped: "failed" };
    }
    const current = loadConfig();
    if (stale() || run.aborted || String(current.botQQ || "") !== bot) return false;
    if (!retireIdleResponseSession(chatKey, existing, bot)) return false;
    if (sameLive) {
      if (live.timer) clearTimeout(live.timer);
      liveChatSessions.delete(chatKey);
    }
    await cleanupOldConversation(id).catch(() => {});
    log("Responses idle rotation " + chatKey + " " + resolveChatIdleMin(cfg) + "m " +
      (result ? result.skipped || "processed" : "no_live_evidence"));
    return true;
  }

  function arm(chatKey, live) {
    const initCfg = loadConfig();
    if (!live || !responseIdleReason(chatKey, initCfg)) return;
    const session = getChatSession(chatKey);
    if (!session?.lastActiveAt || !session.turnCount || session.conversationId !== live.id) return;
    const generation = getChatGen(chatKey);
    const stale = () => liveChatSessions.get(chatKey) !== live || getChatGen(chatKey) !== generation;
    function schedule(ms, dueAt) {
      live.timer = setTimeout(check, Math.max(0, ms));
      live.timer.unref?.();
      live.idleDue = Math.max(dueAt, Date.now() + Math.max(0, ms));
      live.checkIdle = check;
    }
    async function check() {
      if (!live.timer || live.checkIdle !== check) return;
      clearTimeout(live.timer);
      live.timer = null;
      if (stale()) return;
      try {
        const cfg = loadConfig();
        const due = session.lastActiveAt + resolveChatIdleMs(cfg);
        const left = due - Date.now();
        if (left > 0) return schedule(left, due);
        if (String(cfg.botQQ || "") !== live.bot || stopping()) return;
        if (cfg.paused || cfg.dryRun) return schedule(60_000, due);
        if (chatQueues.has(chatKey) || buffered(chatKey)) return schedule(2500, due);
        await enqueueChat(chatKey, async () => {
          if (stale() || stopping()) return;
          if (buffered(chatKey)) return schedule(2500, due);
          const existing = getChatSession(chatKey);
          if (existing?.conversationId !== live.id || existing.lastActiveAt !== session.lastActiveAt
              || existing.turnCount !== session.turnCount || existing.personaId !== session.personaId) return;
          await finish(chatKey, existing, cfg);
        });
      } catch {
        log("Responses idle rotation deferred for " + chatKey);
      }
    }
    const initDue = session.lastActiveAt + resolveChatIdleMs(initCfg);
    schedule(initDue - Date.now(), initDue);
  }

  // Android can suspend monotonic timers. The gateway's existing watchdog
  // compares wall time on resume and applies live chatIdleRotateMin reductions.
  function checkOverdue() {
    const now = Date.now();
    const cfg = loadConfig();
    const liveIdleMs = resolveChatIdleMs(cfg);
    for (const [chatKey, live] of liveChatSessions.entries()) {
      if (!live.timer || !live.checkIdle) continue;
      const session = getChatSession(chatKey);
      const effectiveDue = session?.lastActiveAt ? Math.min(live.idleDue, session.lastActiveAt + liveIdleMs) : live.idleDue;
      if (effectiveDue <= now) void live.checkIdle();
    }
  }

  return { arm, finish, checkOverdue };
}
