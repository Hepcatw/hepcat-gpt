// Deterministic thinking-tier & model router (Round 30 A3, OpenAI GPT-5/GPT-6 reasoning.effort).
// Priority: manualTierLocks -> unexpired onceTierHints (<think:...>) -> resolveChatModelId -> resolveModelId.
import {
  VALID_OPENAI_EFFORTS,
  resolveModelId,
} from "../../../shared/config.mjs";

const VALID_TIERS = new Set(VALID_OPENAI_EFFORTS);

export function isOpenAiReasoningModel(modelId) {
  return /^(?:gpt-[5-9]|o[1-9])/i.test(String(modelId || "").trim());
}

export function createThinkingRouter(ctx) {
  const {
    manualTierLocks,
    onceTierHints,
    lastRoutedTier,
    log,
  } = ctx;

  function applyTierToModelId(baseModelId, _tier, cfg = {}) {
    return String(baseModelId || resolveModelId(cfg) || "").trim() || resolveModelId(cfg);
  }

  function resolveChatModelId(cfg, chatKey) {
    const override = cfg?.chatModels && chatKey ? cfg.chatModels[chatKey] : "";
    if (override && typeof override === "string" && override.trim()) {
      return override.trim();
    }
    return resolveModelId(cfg);
  }

  function isAutoRouterModel(modelId) {
    return isOpenAiReasoningModel(modelId);
  }

  function resolveEffectiveTurnModel(cfg, chatKey, _isOwnerPrivate, { consumeOnceHint = false, now = Date.now() } = {}) {
    const baseModel = resolveChatModelId(cfg, chatKey);

    const lock = manualTierLocks.get(chatKey);
    const lockTier = String(lock?.tier || "").trim().toLowerCase();
    if (VALID_TIERS.has(lockTier)) {
      const model = applyTierToModelId(baseModel, lockTier, cfg);
      const routed = { tier: lockTier, source: "manual_lock", reason: "locked", model, at: now };
      if (consumeOnceHint) {
        lastRoutedTier.set(chatKey, routed);
      }
      return { model, reasoningEffort: lockTier, routed };
    }

    const once = onceTierHints.get(chatKey);
    if (once) {
      const onceTier = String(once.tier || "").trim().toLowerCase();
      const validOnce = VALID_TIERS.has(onceTier) && now <= Number(once.expiresAt || 0);
      if (!validOnce) {
        if (consumeOnceHint || now > Number(once.expiresAt || 0)) {
          onceTierHints.delete(chatKey);
        }
      } else {
        if (consumeOnceHint) {
          onceTierHints.delete(chatKey);
        }
        const model = applyTierToModelId(baseModel, onceTier, cfg);
        const routed = { tier: onceTier, source: "model_once_hint", reason: "next_turn_hint", model, at: now };
        if (consumeOnceHint) {
          lastRoutedTier.set(chatKey, routed);
          log?.(`Thinking router ${chatKey}: ${onceTier} via model_once_hint -> ${model}`);
        }
        return { model, reasoningEffort: onceTier, routed };
      }
    }

    return { model: baseModel, reasoningEffort: "", routed: null };
  }

  async function resolveTurnModelWithRouter(cfg, chatKey, isOwnerPrivate, _routeHint = null) {
    return resolveEffectiveTurnModel(cfg, chatKey, isOwnerPrivate, { consumeOnceHint: true });
  }

  return {
    applyTierToModelId,
    resolveChatModelId,
    isAutoRouterModel,
    resolveEffectiveTurnModel,
    resolveTurnModelWithRouter,
  };
}
