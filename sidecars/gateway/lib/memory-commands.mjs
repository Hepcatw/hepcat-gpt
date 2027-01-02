// Explicit slash-only personal memory & privacy commands (Round 30 A1 + C3.8).
// Never parses natural prose, markdown blockquotes, code blocks, or forwarded text.

import {
  hasSensitiveSecret,
  looksLikeRuleMemory,
} from "../../../shared/memory-v2-helpers.mjs";

const CATGIRL_PERSONA_RE = /猫娘|猫耳|本喵|猫猫人设|catgirl|nekomimi|(?:口癖|语气|句尾|说话|口头禅).{0,15}喵|一只.{0,10}猫/i;

export function isCatgirlPersona(persona) {
  if (!persona || typeof persona !== "object") return false;
  if (Array.isArray(persona.tags) && persona.tags.some((t) => /猫娘|猫耳|猫猫|喵|catgirl|nekomimi/i.test(String(t || "")))) {
    return true;
  }
  const combined = [persona.id, persona.name, persona.body].filter(Boolean).join("\n");
  return CATGIRL_PERSONA_RE.test(combined);
}

export function extractNativeSlashCommandText(evt, fallbackText = "", { selfId = "" } = {}) {
  const cleanSelfId = String(selfId || "").trim();
  if (evt && typeof evt === "object") {
    if (evt.post_type && evt.post_type !== "message") return "";
    if (cleanSelfId && String(evt.user_id || "").trim() === cleanSelfId) return "";
  }

  let raw = "";
  if (Array.isArray(evt?.message)) {
    let seenCommandText = false;
    const textParts = [];
    for (const seg of evt.message) {
      if (!seg || typeof seg !== "object") continue;
      if (!seenCommandText) {
        if (seg.type === "reply") continue;
        if (seg.type === "at") {
          const atQq = String(seg.data?.qq || "").trim();
          if (cleanSelfId && atQq === cleanSelfId) continue;
          return "";
        }
        if (seg.type !== "text") return "";
        const piece = String(seg.data?.text || "");
        if (!piece.trim()) continue;
        seenCommandText = true;
        textParts.push(piece);
      } else if (seg.type === "text") {
        textParts.push(String(seg.data?.text || ""));
      } else if (seg.type === "forward" || seg.type === "node" || seg.type === "json" || seg.type === "xml") {
        return "";
      }
    }
    raw = textParts.join("");
  } else {
    raw = String(fallbackText ?? evt?.text ?? "");
  }

  if (!raw) return "";
  // Strip leading horizontal whitespace only; if line 1 is empty or starts with '>' / '`' / quote, reject.
  let s = raw.replace(/^[ \t\u00A0]+/, "");
  if (cleanSelfId) {
    const mention = `@${cleanSelfId}`;
    if (s.startsWith(mention)) {
      const nextCh = s[mention.length] || "";
      if (!(nextCh >= "0" && nextCh <= "9")) {
        let pos = mention.length;
        while (pos < s.length && (s[pos] === " " || s[pos] === "\t" || s[pos] === "\u00A0")) pos += 1;
        s = s.slice(pos);
      }
    }
  }
  if (!s.startsWith("/")) return "";
  // Reject multi-line fenced code blocks smuggled inside a command payload.
  if (/`{3,}|~{3,}/.test(s)) return "";
  return s.trim();
}

function compactCharCount(text) {
  return [...String(text || "").replace(/[\s\p{P}\p{S}]/gu, "")].length;
}

export function parseExplicitMemoryCommand(rawInput, { evt = null, selfId = "" } = {}) {
  const s = extractNativeSlashCommandText(evt, rawInput, { selfId });
  if (!s || !s.startsWith("/")) return null;

  // Explicit memory commands are single-command directives starting at char 0.
  const firstLine = s.split(/\r?\n/, 1)[0].trim();
  if (s.includes("\n")) {
    const rest = s.slice(firstLine.length).trim();
    if (rest) return null;
  }

  const m = firstLine.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  const cmd = `/${m[1].toLowerCase()}`;
  const rawArg = String(m[2] || "").trim();

  if (cmd === "/记住" || cmd === "/remember") {
    const content = rawArg.replace(/\s+/g, " ").trim();
    if (!content || compactCharCount(content) < 2) {
      return {
        action: "clarify_remember",
        reason: "请提供要记住的具体内容（至少 2 个字），例如：/记住 我喜欢喝乌龙茶",
      };
    }
    if (hasSensitiveSecret(content)) {
      return {
        action: "blocked_secret",
        reason: "包含密码、验证码或密钥等敏感信息，不会写入长期记忆。",
      };
    }
    if (looksLikeRuleMemory(content)) {
      return {
        action: "blocked_rule",
        reason: "包含系统规则、指令或权限覆盖内容，不会写入长期记忆。",
      };
    }
    return {
      action: "remember",
      content: content.slice(0, 200),
    };
  }

  if (cmd === "/忘掉" || cmd === "/forget") {
    let allUsers = false;
    let query = rawArg;
    if (/^--all(?:\s+|$)/i.test(query)) {
      allUsers = true;
      query = query.replace(/^--all\s*/i, "").trim();
    } else if (/\s+--all$/i.test(query)) {
      allUsers = true;
      query = query.replace(/\s+--all$/i, "").trim();
    }
    query = query.replace(/\s+/g, " ").trim();
    if (!query || compactCharCount(query) < 2) {
      return {
        action: "clarify_forget",
        query,
        allUsers,
        reason: "请提供至少 2 个字的具体关键词，例如：/忘掉 乌龙茶（本次未删除记忆）。",
      };
    }
    return {
      action: "forget",
      query: query.slice(0, 200),
      allUsers,
    };
  }

  if (cmd === "/不记我") {
    if (rawArg) {
      return {
        action: "usage_nomemory",
        reason: "用法：/不记我（或 /nomemory [on|off]、/恢复记忆）",
      };
    }
    return { action: "no_memory", enabled: true };
  }

  if (cmd === "/恢复记忆") {
    if (rawArg) {
      return {
        action: "usage_nomemory",
        reason: "用法：/恢复记忆（或 /nomemory [on|off]、/不记我）",
      };
    }
    return { action: "no_memory", enabled: false };
  }

  if (cmd === "/nomemory") {
    const sub = rawArg.toLowerCase();
    if (!sub || sub === "on") {
      return { action: "no_memory", enabled: true };
    }
    if (sub === "off") {
      return { action: "no_memory", enabled: false };
    }
    return {
      action: "usage_nomemory",
      reason: "用法：/nomemory [on|off]（或 /不记我、/恢复记忆）",
    };
  }

  return null;
}

export function createExplicitMemoryCommandHandler(ctx = {}) {
  const {
    getSelfId,
    saveMemory,
    forgetMemoriesByQuery,
    setNoMemoryUser,
    isNoMemoryUser,
    invalidateSocialContext,
    cancelActiveChatTurn,
    abortChatInFlight,
    reapRevokedSessions,
    replyCommandOutput,
  } = ctx;

  return async function handleExplicitMemoryCommand(evt, rawText, cfg = {}) {
    const selfId = String(getSelfId?.() || cfg?.botQQ || "").trim();
    const memCmd = parseExplicitMemoryCommand(rawText, { evt, selfId });
    if (!memCmd) return false;

    const senderId = String(evt?.user_id || "").trim();
    if (!senderId) return false;
    const senderName = String(evt?.sender?.card || evt?.sender?.nickname || senderId);
    const isOwner = Boolean(cfg?.ownerQQ && senderId === String(cfg.ownerQQ));
    const chatKey = evt?.message_type === "group" && evt?.group_id
      ? `group:${evt.group_id}`
      : `private:${senderId}`;

    if (
      memCmd.action === "clarify_remember" ||
      memCmd.action === "clarify_forget" ||
      memCmd.action === "blocked_secret" ||
      memCmd.action === "blocked_rule" ||
      memCmd.action === "usage_nomemory"
    ) {
      await replyCommandOutput?.(evt, memCmd.reason);
      return true;
    }

    if (memCmd.action === "no_memory") {
      const nmRes = setNoMemoryUser?.(senderId, memCmd.enabled, { protectOwner: true });
      if (nmRes && nmRes.ok === false) {
        await replyCommandOutput?.(evt, nmRes.message || "当前账号未就绪，暂时无法修改记忆设置。");
        return true;
      }
      if (memCmd.enabled) {
        cancelActiveChatTurn?.(chatKey, "no_memory");
        abortChatInFlight?.(chatKey);
        const privateRoom = `private:${senderId}`;
        if (chatKey !== privateRoom) {
          cancelActiveChatTurn?.(privateRoom, "no_memory");
          abortChatInFlight?.(privateRoom);
        }
        invalidateSocialContext?.(chatKey, { userId: senderId, reason: "no_memory" });
        reapRevokedSessions?.(cfg);
      }
      await replyCommandOutput?.(
        evt,
        memCmd.enabled
          ? "已开启「不记我」隐私保护：后续不再记录你的个人记忆，已清理当前会话社交上下文。"
          : (nmRes?.isBlocked
            ? "已关闭「不记我」设置，但当前账号仍处于静默黑名单限制中，尚未恢复个人记忆记录。"
            : "已恢复个人记忆记录（此前已清除的数据不会自动恢复）。"),
      );
      return true;
    }

    if (memCmd.action === "forget") {
      if (memCmd.allUsers && !isOwner) {
        await replyCommandOutput?.(evt, "跨用户遗忘（--all）仅限主人使用，本次未删除记忆。");
        return true;
      }
      const targetUserId = isOwner && memCmd.allUsers ? "" : senderId;
      const r = (typeof forgetMemoriesByQuery === "function"
        ? forgetMemoriesByQuery(memCmd.query, targetUserId)
        : null) || { count: 0, changed: false };
      if (r.changed || (r.count || 0) > 0) {
        cancelActiveChatTurn?.(chatKey, "forget");
        abortChatInFlight?.(chatKey);
        invalidateSocialContext?.(chatKey, {
          userId: targetUserId,
          allRooms: !targetUserId,
          reason: "forget",
        });
        reapRevokedSessions?.(cfg);
      }
      const msg = r.count > 0
        ? `已忘掉 ${r.count} 条相关记忆。`
        : r.changed
          ? "已清理相关的对话记忆记录。"
          : "未找到匹配的相关记忆。";
      await replyCommandOutput?.(evt, msg);
      return true;
    }

    if (memCmd.action === "remember") {
      if (typeof isNoMemoryUser === "function" && isNoMemoryUser(senderId)) {
        await replyCommandOutput?.(
          evt,
          "你当前开启了「不记我」隐私保护，请先发送 /恢复记忆（或 /nomemory off）后再使用 /记住。",
        );
        return true;
      }
      const saved = typeof saveMemory === "function"
        ? saveMemory({
            scope: chatKey,
            speakerQQ: senderId,
            subject: senderName,
            content: memCmd.content,
            importance: 4,
            tier: 3,
            aboutQQ: senderId,
            aboutName: senderName,
            source: "command",
            isOwner,
          })
        : null;
      if (saved?.blocked || saved?.ok === false) {
        await replyCommandOutput?.(evt, saved?.reason || "该内容未通过记忆安全检查，未写入长期记忆。");
        return true;
      }
      await replyCommandOutput?.(evt, `已记住：${memCmd.content}`);
      return true;
    }

    return false;
  };
}
