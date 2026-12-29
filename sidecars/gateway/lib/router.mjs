// Thinking-tier automatic router (supports OpenAI GPT-5/GPT-6 reasoning.effort in both private & group chats).
import {
  MODEL_PLACEHOLDER_MAP,
  isOpenAiBackend,
  normalizeModelFamily,
  resolveModelId,
} from "../../../shared/config.mjs";
import { classifyThinkingTier, detectExplicitTierDirective } from "../../../shared/local-extras.mjs";
import { getRecentChatLog } from "../../../shared/memory.mjs";

const VALID_TIERS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);

export function isOpenAiReasoningModel(modelId) {
  return /^(?:gpt-[5-9]|o[1-9])/i.test(String(modelId || "").trim());
}

export function createThinkingRouter(ctx) {
  const {
    getSelfId,
    manualTierLocks,
    onceTierHints,
    lastRoutedTier,
    log,
  } = ctx;

  const TIER_CONTEXT_TTL_MS = 15 * 60 * 1000;

  function applyTierToModelId(baseModelId, tier, cfg = {}) {
    const cleanTier = String(tier || "").trim().toLowerCase();
    const base = String(baseModelId || resolveModelId(cfg) || "").trim();
    if (isOpenAiBackend(cfg) || isOpenAiReasoningModel(base)) {
      return base || resolveModelId(cfg);
    }
    if (!cleanTier || !["low", "medium", "high", "xhigh"].includes(cleanTier)) {
      return base || resolveModelId(cfg);
    }
    for (const [, table] of Object.entries(MODEL_PLACEHOLDER_MAP)) {
      if (Object.values(table).includes(base)) {
        return table[cleanTier] || table.low || base;
      }
    }
    const stripped = base.replace(/-(low|medium|high|xhigh)$/i, "");
    const normalizedFamily = normalizeModelFamily(stripped || cfg?.modelFamily || "gemini-helium");
    const mapped = MODEL_PLACEHOLDER_MAP[normalizedFamily]?.[cleanTier];
    if (mapped) return mapped;
    return `${stripped || normalizedFamily}-${cleanTier}`;
  }

  function resolveChatModelId(cfg, chatKey) {
    const override = cfg?.chatModels && chatKey ? cfg.chatModels[chatKey] : "";
    if (override && typeof override === "string") return override.trim();
    return resolveModelId(cfg);
  }

  function buildRouterRecentContext(chatKey, currentMessageIds = [], currentUserText = "", ownerQQ = "", botName = "助手") {
    try {
      const rows = getRecentChatLog(chatKey, 10) || [];
      if (!rows || rows.length === 0) return "";
      const msgIdSet = new Set((currentMessageIds || []).map((id) => String(id || "")).filter(Boolean));
      const currentLines = new Set(
        String(currentUserText || "")
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean),
      );
      const preceding = [];
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i];
        const mid = String(r.message_id || "");
        const txt = String(r.text || "").trim();
        if (!txt || txt.startsWith("/")) continue;
        if (preceding.length === 0 && ((mid && msgIdSet.has(mid)) || currentLines.has(txt))) {
          continue;
        }
        preceding.unshift(r);
        if (preceding.length >= 3) break;
      }
      return preceding
        .map((r) => {
          const sid = String(r.sender_id || "");
          const isSelfMsg = sid === "bot" || sid === "self" || (getSelfId() && sid === String(getSelfId()));
          const who = isSelfMsg
            ? (botName || "助手")
            : (ownerQQ && sid === String(ownerQQ) ? "主人" : (r.sender_name || sid));
          const txt = String(r.text || "").replace(/\s+/g, " ").trim().slice(0, 110);
          return `${who}: ${txt}`;
        })
        .join("\n");
    } catch {
      return "";
    }
  }

  function isAutoRouterModel(modelId, cfg = null) {
    const m = String(modelId || "").trim();
    if (cfg && isOpenAiBackend(cfg)) {
      return isOpenAiReasoningModel(m);
    }
    return isOpenAiReasoningModel(m) || /neon/i.test(m);
  }

  async function resolveTurnModelWithRouter(cfg, chatKey, isOwnerPrivate, routeHint = null) {
    const baseModel = resolveChatModelId(cfg, chatKey);
    const openAiMode = isOpenAiBackend(cfg);

    // For legacy ACP mode keep owner-private restriction; for OpenAI mode allow both private & group chats.
    if (!openAiMode && !isOwnerPrivate) {
      return { model: baseModel, reasoningEffort: "", routed: null };
    }

    // 1. Manual /think lock for this chatKey (private or group)
    const lock = manualTierLocks.get(chatKey);
    if (lock && VALID_TIERS.has(String(lock.tier || "").toLowerCase())) {
      const tier = String(lock.tier).toLowerCase();
      const model = applyTierToModelId(baseModel, tier, cfg);
      const routed = { tier, source: "manual_lock", reason: "/think 锁档", model, at: Date.now() };
      lastRoutedTier.set(chatKey, routed);
      log(`Thinking router ${chatKey}: ${tier} via manual_lock -> ${model}${openAiMode ? ` (effort=${tier})` : ""}`);
      return { model, reasoningEffort: openAiMode ? tier : "", routed };
    }

    // 2. Explicit tier directive inside message (only from owner or private chat)
    if (routeHint?.userText && (isOwnerPrivate || routeHint.allowExplicitDirective)) {
      const explicit = detectExplicitTierDirective(routeHint.userText);
      if (explicit && VALID_TIERS.has(explicit)) {
        const model = applyTierToModelId(baseModel, explicit, cfg);
        const routed = { tier: explicit, source: "explicit_directive", reason: "消息显式指定档位", model, at: Date.now() };
        lastRoutedTier.set(chatKey, routed);
        log(`Thinking router ${chatKey}: ${explicit} via explicit_directive -> ${model}${openAiMode ? ` (effort=${explicit})` : ""}`);
        return { model, reasoningEffort: openAiMode ? explicit : "", routed };
      }
    }

    // 3. One-shot tier hint
    const once = onceTierHints.get(chatKey);
    if (once) {
      onceTierHints.delete(chatKey);
      if (once.tier && Date.now() <= once.expiresAt) {
        const tier = String(once.tier).toLowerCase();
        const model = applyTierToModelId(baseModel, tier, cfg);
        const routed = { tier, source: "model_once_hint", reason: "next_turn_hint", model, at: Date.now() };
        lastRoutedTier.set(chatKey, routed);
        log(`Thinking router ${chatKey}: ${tier} via model_once_hint -> ${model}${openAiMode ? ` (effort=${tier})` : ""}`);
        return { model, reasoningEffort: openAiMode ? tier : "", routed };
      }
    }

    // 4. Automatic tier routing (OpenAI GPT-5/GPT-6 reasoning models or Neon)
    if (!isAutoRouterModel(baseModel, cfg)) {
      return { model: baseModel, reasoningEffort: "", routed: null };
    }

    if (cfg.autoThinkingRouter === false || !routeHint) {
      return { model: baseModel, reasoningEffort: "", routed: null };
    }

    const prev = lastRoutedTier.get(chatKey);
    const prevTier = prev && (Date.now() - prev.at <= TIER_CONTEXT_TTL_MS) ? prev.tier : "";
    const isWorkMode = String(chatKey || "").endsWith(":work");
    const recentContext = routeHint.isPoke
      ? ""
      : buildRouterRecentContext(chatKey, routeHint.messageIds, routeHint.userText, cfg.ownerQQ, cfg.botName);

    const decision = await classifyThinkingTier(
      {
        userText: routeHint.userText || "",
        quotedText: routeHint.quotedText || "",
        recentContext,
        isPoke: Boolean(routeHint.isPoke),
        hasImages: Boolean(routeHint.hasImages),
        isWorkMode,
        prevTier,
      },
      cfg,
    );
    const model = applyTierToModelId(baseModel, decision.tier, cfg);
    const routed = {
      tier: decision.tier,
      source: decision.source,
      reason: decision.reason,
      model,
      elapsedMs: decision.elapsedMs,
      at: Date.now(),
    };
    lastRoutedTier.set(chatKey, routed);
    log(`Thinking router ${chatKey}: ${decision.tier} via ${decision.source} (${decision.reason}) -> ${model}${openAiMode ? ` (effort=${decision.tier})` : ""} (${decision.elapsedMs}ms)`);
    return { model, reasoningEffort: openAiMode ? decision.tier : "", routed };
  }

  return {
    applyTierToModelId,
    resolveChatModelId,
    buildRouterRecentContext,
    isAutoRouterModel,
    resolveTurnModelWithRouter,
  };
}
