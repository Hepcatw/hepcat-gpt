// One alarm per committed human turn. An alarm only retires its own session,
// never creates a new one and never sends anything to OneBot.
import { isOpenAiBackend, loadConfig } from "../../../shared/config.mjs";
import { RESPONSE_IDLE_MS } from "../../../shared/conversation-context.mjs";
import { getChatRevision, getChatSession, retireIdleResponseSession } from "../../../shared/memory.mjs";
import { responseIdleReason } from "./session-rotation.mjs";

export function createIdleRotation({
  liveChatSessions, activeChatRuns, chatQueues, enqueueChat, getChatGen, rotate,
  validateLive, cleanupOldConversation, buffered, stopping, log,
}) {
  // Called inside the same per-chat queue by both the alarm and a late wakeup.
  // After a restart no in-process evidence can be proven. Leave that gap to
  // the scheduled job rather than silently opening an archived API session.
  async function finish(chatKey, existing, cfg, { batchItems, onCommitted } = {}) {
    const reason = responseIdleReason(chatKey);
    const bot = String(cfg.botQQ || "");
    const id = existing?.conversationId;
    if (!reason || !bot || !id || !isOpenAiBackend(cfg)
        || Date.now() - existing.lastActiveAt < RESPONSE_IDLE_MS) return false;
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
          chatKey, existing, cfg, reason, model:live.model, client:live.client, openai:true,
          evidenceIds:new Set(live.evidenceIds), batchItems, log, onCommitted,
          isAborted:stale, onRequest:() => { run.convId = id; },
        });
      }
    } catch {
      // Failed or incomplete evidence stays eligible for scheduled extraction.
      result = { skipped:"failed" };
    }
    const current = loadConfig();
    if (stale() || run.aborted || String(current.botQQ || "") !== bot || !isOpenAiBackend(current)) return false;
    if (!retireIdleResponseSession(chatKey, existing, bot)) return false;
    if (sameLive) {
      if (live.timer) clearTimeout(live.timer);
      liveChatSessions.delete(chatKey);
    }
    await cleanupOldConversation(id).catch(() => {});
    log("Responses idle rotation " + chatKey + " 30m " +
      (result ? result.skipped || "processed" : "no_live_evidence"));
    return true;
  }

  function arm(chatKey, live) {
    if (!live || !responseIdleReason(chatKey)) return;
    const session = getChatSession(chatKey);
    if (!session?.lastActiveAt || !session.turnCount || session.conversationId !== live.id) return;
    const generation = getChatGen(chatKey);
    const due = session.lastActiveAt + RESPONSE_IDLE_MS;
    const stale = () => liveChatSessions.get(chatKey) !== live || getChatGen(chatKey) !== generation;
    function schedule(ms) {
      live.timer = setTimeout(check, Math.max(0, ms));
      live.timer.unref?.();
      live.idleDue = Math.max(due, Date.now() + ms);
      live.checkIdle = check;
    }
    async function check() {
      if (!live.timer || live.checkIdle !== check) return;
      clearTimeout(live.timer);
      live.timer = null;
      if (stale()) return;
      try {
        const left = due - Date.now();
        if (left > 0) return schedule(left);
        const cfg = loadConfig();
        if (String(cfg.botQQ || "") !== live.bot || !isOpenAiBackend(cfg) || stopping()) return;
        if (cfg.paused || cfg.dryRun) return schedule(60_000);
        if (chatQueues.has(chatKey) || buffered(chatKey)) return schedule(2500);
        await enqueueChat(chatKey, async () => {
          if (stale() || stopping()) return;
          if (buffered(chatKey)) return schedule(2500);
          const existing = getChatSession(chatKey);
          if (existing?.conversationId !== live.id || existing.lastActiveAt !== session.lastActiveAt
              || existing.turnCount !== session.turnCount || existing.personaId !== session.personaId) return;
          await finish(chatKey, existing, cfg);
        });
      } catch {
        log("Responses idle rotation deferred for " + chatKey);
      }
    }
    schedule(due - Date.now());
  }

  // Android can suspend monotonic timers. The gateway's existing watchdog
  // compares wall time on resume. No database or provider polling is added.
  function checkOverdue() {
    const now = Date.now();
    for (const live of liveChatSessions.values()) {
      if (live.timer && live.idleDue <= now) void live.checkIdle();
    }
  }

  return {arm, finish, checkOverdue};
}
