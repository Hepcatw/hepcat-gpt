// Owner slash-command dispatcher extracted from gateway.mjs.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MODEL_PLACEHOLDER_MAP,
  OPENAI_PRESET_MODELS,
  VALID_OPENAI_EFFORTS,
  VALID_THINKING_LEVELS,
  isKnownModelFamily,
  isOpenAiBackend,
  isValidOpenAiEffort,
  isValidThinkingLevel,
  normalizeModelFamily,
  normalizeOpenAiModelId,
  resolveFastModelId,
  resolveModelId,
  resolveOneBotConnection,
  saveConfig,
} from "../../../shared/config.mjs";
import { truncateText as safeTruncate } from "../../../shared/md-to-plain.mjs";
import { formatUsd } from "../../../shared/openai-pricing.mjs";
import {
  clearTokenUsage,
  deleteChatSession,
  getChatSession,
  getLastChatContextTokens,
  getLastTokenUsage,
  getEstimatedCostSince,
  getTokenUsageStats,
  getUserProfile,
  listMemories,
} from "../../../shared/memory.mjs";
import { getMsg } from "../../../shared/onebot.mjs";
import { getPersona } from "../../../shared/personas.mjs";
import {
  blockUser,
  listBlockedUsers,
  unblockUser,
} from "../../../shared/safety-guard.mjs";
import {
  listAvailableStickerTags,
  stealStickerFromUrl,
  summarizeCustomStickerTags,
} from "../../../shared/stickers.mjs";
import { syncCatWorkspace } from "../../../shared/workspace.mjs";

export function createOwnerSlashCommandHandler(ctx) {
  const {
    execFileAsync,
    gatewayEntryPath,
    getSelfId,
    getOwnerAcpClient,
    getChatAcpClient,
    getOpenAiClient,
    resolveAgyBinary,
    resolveStealImageSource,
    replyCommandOutput,
    getOwnerPrivateMode,
    getOwnerPrivateChatKey,
    isGroupMuted,
    listActiveMutedGroups,
    abortChatInFlight,
    cleanupOldConversation,
    applyTierToModelId,
    resolveChatModelId,
    isAutoRouterModel,
    activeChatRuns,
    chatQueues,
    groupTimers,
    groupBuffers,
    privateTimers,
    privateBuffers,
    privateFirstAt,
    privateDebounceSeq,
    groupMutedUntil,
    groupFollowUpState,
    groupChimeInState,
    pendingStealStickers,
    manualTierLocks,
    onceTierHints,
    lastRoutedTier,
    log,
    reports,
  } = ctx;

  const {
    formatQuotaOutput,
    queryQuotaSnapshot,
    formatDurationZh,
    readAgySummariesSnapshot,
    buildMonitorOverview,
    buildMonitorSessions,
    buildMonitorLogs,
    recoverAcpClients,
    formatClockHmZh,
    buildPhoneHealthReport,
    buildServicesStatusReport,
    restartAllowedService,
    formatProfileReport,
  } = reports;

  async function handleOwnerSlashCommand(evt, text, cfg, { replyToId = null, images = [] } = {}) {
    const selfIdStr = String(getSelfId() || "").trim();
    let trimmed = String(text || "")
      .replace(/\[(?:图片|商城表情|表情)(?::[^\]]+)?\]/g, "");
    if (selfIdStr) {
      trimmed = trimmed.replace(new RegExp(`@${selfIdStr}\\s*`, "g"), "");
    }
    trimmed = trimmed.trim();
    if (!trimmed.startsWith("/")) return false;
    const parts = trimmed.split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const arg = parts.slice(1).join(" ").trim();

    if (cmd === "/收图" || cmd === "/偷图") {
      const targetUrl = await resolveStealImageSource(evt, cfg, replyToId);
      if (!targetUrl) {
        await replyCommandOutput(evt, "请引用回复一条带表情/图片的消息发送 `/偷图` 或 `/偷图 标签`（也可附带图片发送）。");
        return true;
      }
      const chatKey = evt.message_type === "group" && evt.group_id ? `group:${evt.group_id}` : `private:${evt.user_id}`;
      const senderId = String(evt.user_id || "");
      if (!arg) {
        const pendingKey = `${chatKey}:${senderId}`;
        pendingStealStickers.set(pendingKey, {
          url: targetUrl,
          chatKey,
          expiresAt: Date.now() + 2 * 60 * 1000,
        });
        const { builtinTags, extraCustom } = listAvailableStickerTags();
        const lines = [
          "已抓到这张图啦！请直接回复要打的标签（多个标签用空格隔开，2分钟内有效，回「取消」放弃）：",
          `常用情绪标签：${builtinTags.join("、")}`,
        ];
        if (extraCustom.length > 0) {
          lines.push(`已有自定义标签：${extraCustom.join("、")}`);
        }
        await replyCommandOutput(evt, lines.join("\n"));
        return true;
      }
      try {
        const saved = await stealStickerFromUrl({
          url: targetUrl,
          tags: arg,
          note: `主人收录 ${arg}`,
          sourceChat: chatKey,
        });
        await replyCommandOutput(
          evt,
          saved.existed
            ? `这张表情已经在库里啦，已补充标签：${saved.tags}`
            : `已收图到本地表情库！标签：${saved.tags}`,
        );
      } catch (err) {
        await replyCommandOutput(evt, `收图失败：${err?.message || err}`);
      }
      return true;
    }
    if (cmd === "/偷图标签" || cmd === "/收图标签" || cmd === "/偷图列表" || cmd === "/收图列表") {
      const { total, tags } = summarizeCustomStickerTags();
      if (total === 0) {
        await replyCommandOutput(evt, "还没有收录任何自定义表情。引用图片发 `/偷图 标签` 即可收录。");
        return true;
      }
      const tagStr = tags.length > 0
        ? tags.map((t) => `${t.tag}(${t.count})`).join("、")
        : "暂无标签";
      await replyCommandOutput(evt, `已收录自定义表情共 ${total} 张：\n${tagStr}`);
      return true;
    }
    if (cmd === "/上下文" || cmd === "/ctx" || cmd === "/context") {
      const targetKey = evt.message_type === "group" && evt.group_id
        ? `group:${evt.group_id}`
        : getOwnerPrivateChatKey(evt.user_id, Boolean(cfg.ownerQQ && String(evt.user_id) === String(cfg.ownerQQ)));
      const sess = getChatSession(targetKey);
      const model = resolveChatModelId(cfg, targetKey);
      if (!sess?.conversationId) {
        await replyCommandOutput(evt, `🧠 当前会话（${targetKey}）还没有活跃上下文\n· 默认模型：${model}\n（下一条消息会自动开启新会话）`);
        return true;
      }
      const idleMin = sess.lastActiveAt ? Math.round((Date.now() - sess.lastActiveAt) / 60000) : 0;
      const ctxTok = getLastChatContextTokens(targetKey);
      const fmtTok = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
      const lines = [
        `🧠 当前会话上下文（${targetKey}）`,
        `· 会话 ID：${String(sess.conversationId).slice(0, 8)}…`,
        `· 轮次：${sess.turnCount || 0} 轮`,
        `· 估算上下文：${ctxTok > 0 ? fmtTok(ctxTok) : "暂无记录"}`,
        `· 上次活跃：${idleMin} 分钟前`,
        `· 当前模型：${model}`,
        `· 人设戳：${sess.personaId || "默认"}`,
      ];
      await replyCommandOutput(evt, lines.join("\n"));
      return true;
    }
    if (cmd === "/本轮用量" || cmd === "/last" || cmd === "/lastusage") {
      const targetKey = evt.message_type === "group" && evt.group_id
        ? `group:${evt.group_id}`
        : getOwnerPrivateChatKey(evt.user_id, Boolean(cfg.ownerQQ && String(evt.user_id) === String(cfg.ownerQQ)));
      const u = getLastTokenUsage(targetKey);
      if (!u) {
        await replyCommandOutput(evt, `📊 会话（${targetKey}）暂无用量记录。`);
        return true;
      }
      const inp = Number(u.input_tokens) || 0;
      const cread = Number(u.cached_read_tokens) || 0;
      const cwrite = Number(u.cached_write_tokens) || 0;
      const uncachedIn = inp + cwrite;
      const denom = inp + cread + cwrite;
      const hitPct = denom > 0 ? ((cread / denom) * 100).toFixed(1) : "0.0";
      const fmtTok = (n) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)));
      const timeStr = new Intl.DateTimeFormat("zh-CN", {
        timeZone: "Asia/Shanghai",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      }).format(new Date(Number(u.ts) || Date.now()));
      const cwriteNote = cwrite > 0 ? `（含缓存写入 ${fmtTok(cwrite)}）` : "";
      const lines = [
        `📊 本轮用量（${targetKey} · ${timeStr}）`,
        `· 模型：${u.model || "未知"}${u.estimated ? "（估算）" : ""}`,
        `· 未命中输入：${fmtTok(uncachedIn)}${cwriteNote} | 缓存命中：${fmtTok(cread)}（${hitPct}%）`,
        `· 输出：${fmtTok(Number(u.output_tokens) || 0)} | 思考：${fmtTok(Number(u.thought_tokens) || 0)}`,
        `· 账面总计：${fmtTok(Number(u.total_tokens) || 0)} | 耗时：${((Number(u.duration_ms) || 0) / 1000).toFixed(1)}s`,
      ];
      await replyCommandOutput(evt, lines.join("\n"));
      return true;
    }
    if (cmd === "/控制台" || cmd === "/panel" || cmd === "/webui") {
      const port = Number(process.env.HEPCAT_WEB_PORT) || 8092;
      const lines = [`🖥️ Hepcat Web 控制台：`, `· 本机打开：http://127.0.0.1:${port}`];
      const ifaces = os.networkInterfaces();
      const lanIps = [];
      for (const addrs of Object.values(ifaces)) {
        for (const a of addrs || []) {
          if (a && a.family === "IPv4" && !a.internal && a.address) {
            lanIps.push(a.address);
          }
        }
      }
      if (lanIps.length > 0) {
        lines.push(`· 局域网打开：${lanIps.map((ip) => `http://${ip}:${port}`).join(" | ")}`);
      }
      await replyCommandOutput(evt, lines.join("\n"));
      return true;
    }

    if (cmd === "/监控" || cmd === "/排障" || cmd === "/diag" || cmd === "/monitor") {
      const subParts = arg ? arg.split(/\s+/) : [];
      const sub = (subParts[0] || "").toLowerCase();
      const subRest = subParts.slice(1).join(" ").trim();
      let replyText = "";
      if (!sub || sub === "总览" || sub === "overview") {
        replyText = buildMonitorOverview(cfg);
      } else if (sub === "会话" || sub === "sessions" || sub === "session" || sub === "agentview") {
        replyText = buildMonitorSessions(cfg);
      } else if (sub === "日志" || sub === "log" || sub === "logs") {
        replyText = buildMonitorLogs(subRest);
      } else if (sub === "恢复" || sub === "recover" || sub === "resetacp") {
        replyText = recoverAcpClients(subRest, cfg);
      } else {
        // Allow shorthand: /监控 123456789 -> search logs by keyword
        replyText = buildMonitorLogs(arg);
      }
      await replyCommandOutput(evt, safeTruncate(replyText, 2800));
      return true;
    }

    // 1) /停 — Abort current in-flight reply without clearing conversation context
    if (cmd === "/停" || cmd === "/stop" || cmd === "/cancel") {
      const isGroup = Boolean(evt.message_type === "group" && evt.group_id);
      const isOwnerPriv = Boolean(!isGroup && cfg.ownerQQ && String(evt.user_id) === String(cfg.ownerQQ));
      const targetKey = isGroup
        ? `group:${evt.group_id}`
        : getOwnerPrivateChatKey(evt.user_id, isOwnerPriv);
      const existing = getChatSession(targetKey);
      const hadPrivBuffered = Boolean(!isGroup && privateBuffers?.has?.(targetKey));
      const wasRunning = activeChatRuns.has(targetKey) || chatQueues.has(targetKey) || hadPrivBuffered;
      abortChatInFlight(targetKey);
      activeChatRuns.delete(targetKey);
      if (isGroup) {
        const gid = String(evt.group_id);
        if (groupTimers.has(gid)) {
          clearTimeout(groupTimers.get(gid));
          groupTimers.delete(gid);
        }
        groupBuffers.delete(gid);
      } else {
        if (privateTimers?.has?.(targetKey)) {
          clearTimeout(privateTimers.get(targetKey));
          privateTimers.delete(targetKey);
        }
        privateBuffers?.delete?.(targetKey);
        privateFirstAt?.delete?.(targetKey);
        if (privateDebounceSeq) privateDebounceSeq.set(targetKey, (privateDebounceSeq.get(targetKey) || 0) + 1);
      }
      const acp = isOwnerPriv ? getOwnerAcpClient() : getChatAcpClient();
      if (acp && existing?.conversationId) {
        acp.cancelTurn?.(existing.conversationId);
      }
      const oai = getOpenAiClient?.();
      if (oai && existing?.conversationId) {
        oai.cancelTurn?.(existing.conversationId);
      }
      await replyCommandOutput(
        evt,
        wasRunning
          ? `⏹️ 已中止当前正在生成的回复（${targetKey}），聊天上下文与记忆已保留。`
          : `当前会话（${targetKey}）没有正在生成的回复，上下文保持不变。`,
      );
      return true;
    }

    // 2) /静音 & /解禁 — Single-group temporary mute
    if (cmd === "/静音" || cmd === "/闭嘴" || cmd === "/mute") {
      const tokens = arg ? arg.split(/\s+/) : [];
      if (tokens[0] === "列表" || tokens[0] === "list") {
        const list = listActiveMutedGroups();
        await replyCommandOutput(
          evt,
          list.length === 0
            ? "当前没有任何群处于静音状态。"
            : `🔇 当前静音群（${list.length}）：\n${list.map((m) => `· ${m.groupId}（剩余 ${formatDurationZh(m.remainMs)}，${formatClockHmZh(m.until)} 恢复）`).join("\n")}`,
        );
        return true;
      }
      let gid = evt.message_type === "group" && evt.group_id ? String(evt.group_id) : "";
      let minRaw = tokens[0] || "";
      if (!gid) {
        if (tokens[0] && /^\d{5,15}$/.test(tokens[0])) {
          gid = tokens[0];
          minRaw = tokens[1] || "";
        } else {
          await replyCommandOutput(evt, "私聊请指定群号，例如：/静音 123456789 30（或在群内直接发 /静音 30）");
          return true;
        }
      }
      if (/^(?:0|关|off|解除)$/i.test(minRaw)) {
        groupMutedUntil.delete(gid);
        await replyCommandOutput(evt, `🔊 群 ${gid} 已解除静音。`);
        return true;
      }
      const mins = minRaw && /^\d+$/.test(minRaw) ? Math.max(1, Math.min(10080, Number(minRaw))) : 60;
      const until = Date.now() + mins * 60_000;
      groupMutedUntil.set(gid, until);
      if (groupTimers.has(gid)) {
        clearTimeout(groupTimers.get(gid));
        groupTimers.delete(gid);
      }
      groupBuffers.delete(gid);
      groupFollowUpState.delete(gid);
      groupChimeInState.delete(gid);
      await replyCommandOutput(
        evt,
        `🔇 群 ${gid} 已静音 ${mins} 分钟（至 ${formatClockHmZh(until)} 自动恢复），不影响私聊和其他群；发 /解禁 可随时提前解除。`,
      );
      return true;
    }
    if (cmd === "/解禁" || cmd === "/取消静音" || cmd === "/unmute") {
      const low = arg.toLowerCase();
      if (low === "全部" || low === "all") {
        const count = listActiveMutedGroups().length;
        groupMutedUntil.clear();
        await replyCommandOutput(evt, count > 0 ? `🔊 已解除全部 ${count} 个群的静音。` : "当前没有任何群处于静音状态。");
        return true;
      }
      const gid = (arg && /^\d{5,15}$/.test(arg))
        ? arg
        : (evt.message_type === "group" && evt.group_id ? String(evt.group_id) : "");
      if (!gid) {
        await replyCommandOutput(evt, "请在群内发 /解禁，或在私聊发 /解禁 <群号> 或 /解禁 全部");
        return true;
      }
      const existed = isGroupMuted(gid);
      groupMutedUntil.delete(gid);
      await replyCommandOutput(evt, existed ? `🔊 群 ${gid} 已解除静音，恢复正常聊天。` : `群 ${gid} 当前未处于静音状态。`);
      return true;
    }

    // 3) /加白 & /退白 & /白名单 — Quick group whitelist management
    if (cmd === "/加白" || cmd === "/入白" || cmd === "/加群白名单" || cmd === "/allowgroup") {
      const gid = (arg && /^\d{5,15}$/.test(arg))
        ? arg
        : (evt.message_type === "group" && evt.group_id ? String(evt.group_id) : "");
      if (!gid) {
        await replyCommandOutput(evt, "请在群里直接发 /加白，或在私聊发 /加白 <群号>");
        return true;
      }
      const curList = Array.isArray(cfg.allowedGroups) ? cfg.allowedGroups.map(String) : [];
      const existed = curList.includes(gid);
      const nextList = existed ? curList : [...curList, gid];
      if (!existed) {
        saveConfig({ ...cfg, allowedGroups: nextList });
      }
      const modeNote = cfg.allowAllGroups ? "（注：当前为「允许所有群」模式，已同时记入白名单列表）" : "";
      await replyCommandOutput(
        evt,
        existed
          ? `✅ 群 ${gid} 已经在白名单里啦（当前共 ${nextList.length} 个白名单群）${modeNote}`
          : `✅ 已将群 ${gid} 加入白名单（当前共 ${nextList.length} 个白名单群）${modeNote}`,
      );
      return true;
    }
    if (cmd === "/退白" || cmd === "/移白" || cmd === "/删白" || cmd === "/取消白名单" || cmd === "/denygroup") {
      const gid = (arg && /^\d{5,15}$/.test(arg))
        ? arg
        : (evt.message_type === "group" && evt.group_id ? String(evt.group_id) : "");
      if (!gid) {
        await replyCommandOutput(evt, "请在群里直接发 /退白，或在私聊发 /退白 <群号>");
        return true;
      }
      const curList = Array.isArray(cfg.allowedGroups) ? cfg.allowedGroups.map(String) : [];
      const existed = curList.includes(gid);
      const nextList = curList.filter((g) => g !== gid);
      if (existed) {
        saveConfig({ ...cfg, allowedGroups: nextList });
      }
      if (groupTimers.has(gid)) {
        clearTimeout(groupTimers.get(gid));
        groupTimers.delete(gid);
      }
      groupBuffers.delete(gid);
      groupFollowUpState.delete(gid);
      groupChimeInState.delete(gid);
      const warn = cfg.allowAllGroups ? "\n⚠️ 注意：当前「允许所有群」开关仍为开启状态，发 /白名单 仅白名单 后退白才会拦截该群。" : "";
      await replyCommandOutput(
        evt,
        existed
          ? `✅ 已将群 ${gid} 移出白名单（剩余 ${nextList.length} 个白名单群）。${warn}`
          : `群 ${gid} 本来就不在白名单中（当前共 ${nextList.length} 个白名单群）。${warn}`,
      );
      return true;
    }
    if (cmd === "/白名单" || cmd === "/whitelist" || cmd === "/群列表") {
      const low = arg.toLowerCase();
      if (low === "全开" || low === "all" || low === "on") {
        saveConfig({ ...cfg, allowAllGroups: true });
        await replyCommandOutput(evt, "🔓 已切换为【允许所有群】模式（白名单列表仍保留）。");
        return true;
      }
      if (low === "仅白名单" || low === "白名单" || low === "only" || low === "off" || low === "strict") {
        saveConfig({ ...cfg, allowAllGroups: false });
        await replyCommandOutput(evt, `🔒 已切换为【仅白名单群】模式（当前允许 ${(cfg.allowedGroups || []).length} 个群）。`);
        return true;
      }
      const curGid = evt.message_type === "group" && evt.group_id ? String(evt.group_id) : "";
      const list = Array.isArray(cfg.allowedGroups) ? cfg.allowedGroups.map(String) : [];
      const muted = listActiveMutedGroups();
      const lines = [
        `📋 群白名单配置（模式：${cfg.allowAllGroups ? "允许所有群 🔓" : "仅白名单群 🔒"}）`,
        `· 白名单群（${list.length}）：${list.length > 0 ? list.map((g) => (g === curGid ? `${g}(本群)` : g)).join("、") : "空"}`,
      ];
      if (muted.length > 0) {
        lines.push(`· 静音中：${muted.map((m) => `${m.groupId}(剩${formatDurationZh(m.remainMs)})`).join("、")}`);
      }
      lines.push("💡 快捷操作：群内发 /加白 /退白 ｜ 切模式：/白名单 仅白名单 或 /白名单 全开");
      await replyCommandOutput(evt, lines.join("\n"));
      return true;
    }

    // 4) /档案 — User profile viewer & cleaner
    if (cmd === "/档案" || cmd === "/profile" || cmd === "/profiles") {
      await replyCommandOutput(evt, safeTruncate(formatProfileReport(arg), 2800));
      return true;
    }
    if (cmd === "/pause" || cmd === "/silent") {
      saveConfig({ ...cfg, paused: true });
      await replyCommandOutput(evt, "已进入静音暂停状态（指令仍可用）。");
      return true;
    }
    if (cmd === "/resume" || cmd === "/active") {
      saveConfig({ ...cfg, paused: false });
      await replyCommandOutput(evt, "已恢复运行。");
      return true;
    }
    if (cmd === "/dryrun") {
      const next = arg === "off" || arg === "false" ? false : true;
      saveConfig({ ...cfg, dryRun: next });
      await replyCommandOutput(evt, `试运行模式已${next ? "开启" : "关闭"}。`);
      return true;
    }
    if (cmd === "/persona" && arg) {
      const p = getPersona(arg);
      if (!p) {
        await replyCommandOutput(evt, `未找到人设卡: ${arg}`);
      } else {
        saveConfig({ ...cfg, activePersona: p.id });
        await replyCommandOutput(evt, `已切换人设卡为: ${p.name} (${p.id})，立即生效`);
      }
      return true;
    }
    if (cmd === "/blacklist" || cmd === "/黑名单") {
      const list = listBlockedUsers();
      if (list.length === 0) {
        await replyCommandOutput(evt, "当前黑名单为空。");
      } else {
        const lines = list.slice(0, 20).map((u) => `- ${u.userId} [${u.category === "manual" ? "手动" : u.category}]${u.reason ? ` ${u.reason}` : ""}`);
        await replyCommandOutput(evt, `黑名单（共 ${list.length} 人，解封请用 /解封 <QQ>）：\n${lines.join("\n")}`);
      }
      return true;
    }
    if (cmd === "/ban" || cmd === "/拉黑") {
      let targetQQ = (arg.match(/\d{5,15}/) || [])[0] || "";
      if (!targetQQ && replyToId) {
        try {
          const conn = resolveOneBotConnection(cfg);
          const orig = await getMsg(conn, replyToId);
          const uid = String(orig?.sender?.user_id || orig?.user_id || "").trim();
          if (/^\d{5,15}$/.test(uid)) targetQQ = uid;
        } catch {}
      }
      if (!targetQQ) {
        await replyCommandOutput(evt, "请发送 `/拉黑 <QQ号>`，或直接引用对方消息回复 `/拉黑`。");
        return true;
      }
      if ((cfg.ownerQQ && targetQQ === String(cfg.ownerQQ)) || (getSelfId() && targetQQ === String(getSelfId()))) {
        await replyCommandOutput(evt, "不能拉黑主人或机器人自己。");
        return true;
      }
      const reasonText = arg.replace(targetQQ, "").replace(/^[@\s]+/, "").trim() || "主人手动拉黑";
      blockUser(targetQQ, { category: "manual", reason: reasonText });
      await replyCommandOutput(evt, `已将 ${targetQQ} 加入静默黑名单（以后不再看、不记、不回他的消息）。解封请用 /解封 ${targetQQ}`);
      return true;
    }
    if (cmd === "/unban" || cmd === "/解封" || cmd === "/解除拉黑") {
      let targetQQ = (arg.match(/\d{5,15}/) || [])[0] || "";
      if (!targetQQ && replyToId) {
        try {
          const conn = resolveOneBotConnection(cfg);
          const orig = await getMsg(conn, replyToId);
          const uid = String(orig?.sender?.user_id || orig?.user_id || "").trim();
          if (/^\d{5,15}$/.test(uid)) targetQQ = uid;
        } catch {}
      }
      if (!targetQQ) {
        await replyCommandOutput(evt, "请发送 `/解封 <QQ号>`，或引用对方消息回复 `/解封`。");
        return true;
      }
      const ok = unblockUser(targetQQ);
      await replyCommandOutput(evt, ok ? `已解除 ${targetQQ} 的黑名单限制。` : `黑名单里没有找到 ${targetQQ}。`);
      return true;
    }
    if (cmd === "/model" || cmd === "/模型") {
      const targetKey = evt.message_type === "group" && evt.group_id
        ? `group:${evt.group_id}`
        : getOwnerPrivateChatKey(evt.user_id, Boolean(cfg.ownerQQ && String(evt.user_id) === String(cfg.ownerQQ)));

      if (isOpenAiBackend(cfg)) {
        const effortListText = VALID_OPENAI_EFFORTS.join(" | ");
        const featuredModelsText = "gpt-6.3-astra、gpt-6.2-sol、gpt-6.1-terra、gpt-6-luna、gpt-5.6-sol、gpt-5.4、gpt-4.1（别名 astra/sol/terra/luna，也支持任意 GPT 模型 ID）";
        const normalizeEffortArg = (raw) => {
          const s = String(raw || "").trim().toLowerCase();
          if (!s) return "";
          if (s === "med") return "medium";
          if (s === "x-high") return "xhigh";
          if (s === "关" || s === "无") return "none";
          return s;
        };
        const parseOpenAiModelAndEffort = (tokens) => {
          let first = String(tokens[0] || "").trim();
          let second = normalizeEffortArg(tokens[1] || "");
          if (!first) return { model: "", effort: "", effortOnly: false, error: "" };
          const asEffortOnly = normalizeEffortArg(first);
          if (!second && isValidOpenAiEffort(asEffortOnly)) {
            return { model: "", effort: asEffortOnly, effortOnly: true, error: "" };
          }
          // Allow "<model>-<effort>" shorthand only if original token is not itself a preset model
          if (!second && !OPENAI_PRESET_MODELS.includes(first.toLowerCase())) {
            const m = first.match(/^(.+?)-(none|low|med|medium|high|x-?high|max)$/i);
            if (m && normalizeOpenAiModelId(m[1])) {
              first = m[1];
              second = normalizeEffortArg(m[2]);
            }
          }
          const resolvedModel = normalizeOpenAiModelId(first);
          if (!resolvedModel) {
            return {
              model: "",
              effort: "",
              effortOnly: false,
              error: `当前为 OpenAI(GPT) 后端，不支持模型：${first}\n常用模型：${featuredModelsText}`,
            };
          }
          if (second && !isValidOpenAiEffort(second)) {
            return {
              model: "",
              effort: "",
              effortOnly: false,
              error: `未知思考档位：${second}\n可用档位：${effortListText}`,
            };
          }
          return { model: resolvedModel, effort: second, effortOnly: false, error: "" };
        };

        if (!arg) {
          const globalModel = resolveModelId(cfg);
          const fastModel = resolveFastModelId(cfg);
          const defaultEffort = String(cfg.openaiReasoningEffort || "medium").trim().toLowerCase();
          const overrides = cfg.chatModels && typeof cfg.chatModels === "object" ? cfg.chatModels : {};
          const currentOverride = overrides[targetKey] ? String(overrides[targetKey]).trim() : "";
          const currentModel = currentOverride || globalModel;
          const lock = manualTierLocks.get(targetKey);
          const last = lastRoutedTier.get(targetKey);
          const currentNote = lock?.tier
            ? (currentOverride ? `（单独覆盖；手动锁档：${lock.tier}）` : `（跟随全局；手动锁档：${lock.tier}）`)
            : (currentOverride ? "（单独覆盖）" : "（跟随全局）");
          const lines = [
            `🤖 当前模型状态（OpenAI 后端）：`,
            `· 当前会话（${targetKey}）：${currentModel}${currentNote}`,
            `· 全局主模型：${globalModel}｜快速/后台模型：${fastModel}`,
            `· 默认思考强度：${defaultEffort}`,
          ];
          if (!lock?.tier && last?.model) {
            lines.push(`· 上次自动路由：${last.model}（${last.tier} / ${last.source}）`);
          }
          const others = Object.entries(overrides).filter(([k, v]) => k !== targetKey && v);
          if (others.length) {
            lines.push(`· 其他覆盖：${others.map(([k, v]) => `${k} → ${v}`).join("，")}`);
          }
          lines.push(`用法：/model <模型名> [档位]（仅当前会话，例：/model gpt-6.2-sol 或 /model sol low）`);
          lines.push(`      /model 全局 <模型名> [档位]（切全局并清覆盖，也支持 global/all）`);
          lines.push(`      /model fast <模型名>（切换快速/后台模型）`);
          lines.push(`      /model default [all]（恢复跟随全局）｜ /model list（查看常用模型）`);
          await replyCommandOutput(evt, lines.join("\n"));
          return true;
        }

        const modelParts = arg.split(/\s+/);
        const firstLow = modelParts[0].toLowerCase();
        if (firstLow === "list" || firstLow === "列表" || firstLow === "models") {
          const gpt6 = OPENAI_PRESET_MODELS.filter((m) => m.startsWith("gpt-6")).join("、");
          const gpt5 = OPENAI_PRESET_MODELS.filter((m) => m.startsWith("gpt-5")).join("、");
          const gpt4 = OPENAI_PRESET_MODELS.filter((m) => m.startsWith("gpt-4")).join("、");
          await replyCommandOutput(
            evt,
            [
              "📋 OpenAI 常用模型列表：",
              `· GPT-6：${gpt6}`,
              `· GPT-5：${gpt5}`,
              `· GPT-4：${gpt4}`,
              "· 快捷别名：astra(gpt-6.3-astra) / sol(gpt-6.2-sol) / terra(gpt-6.1-terra) / luna(gpt-6-luna)",
              "💡 也支持直接输入任意 OpenAI/中转兼容模型 ID。",
            ].join("\n"),
          );
          return true;
        }

        if (firstLow === "fast" || firstLow === "快速" || firstLow === "后台") {
          if (!modelParts[1]) {
            await replyCommandOutput(
              evt,
              `⚡ 当前快速/后台模型：${resolveFastModelId(cfg)}\n用法：/model fast <模型名>（例：/model fast gpt-6-luna）`,
            );
            return true;
          }
          const fastResolved = normalizeOpenAiModelId(modelParts[1]);
          if (!fastResolved) {
            await replyCommandOutput(evt, `不支持的模型名：${modelParts[1]}\n常用模型：${featuredModelsText}`);
            return true;
          }
          const updated = saveConfig({ ...cfg, openaiFastModel: fastResolved });
          await replyCommandOutput(evt, `⚡ 已切换快速/后台模型为：${resolveFastModelId(updated)}（记忆整理/Wiki/维护任务生效）。`);
          return true;
        }

        const isGlobalSub = firstLow === "global" || firstLow === "全局" || firstLow === "all" || firstLow === "全部";
        if (isGlobalSub) {
          if (!modelParts[1]) {
            await replyCommandOutput(
              evt,
              `🌐 当前全局主模型：${resolveModelId(cfg)}（默认思考：${cfg.openaiReasoningEffort || "medium"}）\n用法：/model 全局 <模型名> [档位]（例：/model 全局 gpt-6.2-sol、/model 全局 sol low）\n常用模型：${featuredModelsText}`,
            );
            return true;
          }
          const parsed = parseOpenAiModelAndEffort(modelParts.slice(1));
          if (parsed.error) {
            await replyCommandOutput(evt, parsed.error);
            return true;
          }
          if (parsed.effortOnly) {
            saveConfig({ ...cfg, openaiReasoningEffort: parsed.effort });
            await replyCommandOutput(evt, `🌐 已将全局默认思考强度设为：${parsed.effort}（主模型保持 ${resolveModelId(cfg)}）。`);
            return true;
          }
          const prevOverrides = cfg.chatModels && typeof cfg.chatModels === "object" ? Object.keys(cfg.chatModels).length : 0;
          const patch = {
            openaiModel: parsed.model,
            chatModels: {},
          };
          if (parsed.effort) patch.openaiReasoningEffort = parsed.effort;
          manualTierLocks.clear();
          onceTierHints.clear();
          const updated = saveConfig({ ...cfg, ...patch });
          const effNote = parsed.effort ? `，全局思考强度：${parsed.effort}` : "";
          const clearedNote = prevOverrides > 0 ? `（已清除 ${prevOverrides} 个会话单独覆盖，全部会话同步生效）` : "（全部会话同步生效）";
          await replyCommandOutput(
            evt,
            `🌐 已切换全局主模型为：${resolveModelId(updated)}${effNote}${clearedNote}`,
          );
          return true;
        }

        if (firstLow === "default" || firstLow === "reset" || firstLow === "恢复") {
          const subLow = String(modelParts[1] || "").toLowerCase();
          if (subLow === "all" || subLow === "全部" || subLow === "全局") {
            const prevOverrides = cfg.chatModels && typeof cfg.chatModels === "object" ? Object.keys(cfg.chatModels).length : 0;
            manualTierLocks.clear();
            onceTierHints.clear();
            const updated = saveConfig({ ...cfg, chatModels: {} });
            await replyCommandOutput(evt, `已清除全部 ${prevOverrides} 个会话模型覆盖，所有会话均跟随全局模型：${resolveModelId(updated)}`);
            return true;
          }
          const chatModels = { ...(cfg.chatModels || {}) };
          delete chatModels[targetKey];
          manualTierLocks.delete(targetKey);
          onceTierHints.delete(targetKey);
          const updated = saveConfig({ ...cfg, chatModels });
          await replyCommandOutput(evt, `当前会话（${targetKey}）已恢复跟随全局模型：${resolveModelId(updated)}`);
          return true;
        }

        const parsed = parseOpenAiModelAndEffort(modelParts);
        if (parsed.error) {
          await replyCommandOutput(evt, parsed.error);
          return true;
        }
        if (parsed.effortOnly) {
          manualTierLocks.set(targetKey, { tier: parsed.effort, lockedAt: Date.now() });
          onceTierHints.delete(targetKey);
          const baseModel = resolveChatModelId(cfg, targetKey);
          await replyCommandOutput(evt, `已手动锁定当前会话（${targetKey}）思考档位为 ${parsed.effort}（模型：${baseModel}）；发 /think auto 恢复自动路由。`);
          return true;
        }
        const chatModels = { ...(cfg.chatModels || {}), [targetKey]: parsed.model };
        onceTierHints.delete(targetKey);
        if (parsed.effort) {
          manualTierLocks.set(targetKey, { tier: parsed.effort, lockedAt: Date.now() });
        } else {
          manualTierLocks.delete(targetKey);
        }
        saveConfig({ ...cfg, chatModels });
        const effNote = parsed.effort ? `（已同时锁档：${parsed.effort}）` : "";
        await replyCommandOutput(evt, `已为当前会话（${targetKey}）单独切换模型为：${parsed.model}${effNote}（不影响其他会话；切全局请用 /model 全局 <模型名>）`);
        return true;
      }

      const famListText = Object.keys(MODEL_PLACEHOLDER_MAP).join("、");
      const lvlListText = VALID_THINKING_LEVELS.join(" | ");
      const normalizeLevelArg = (raw) => {
        const s = String(raw || "").trim().toLowerCase();
        if (!s) return "";
        if (s === "med") return "medium";
        if (s === "x-high") return "xhigh";
        return s;
      };
      const parseFamilyAndLevel = (tokens) => {
        let first = String(tokens[0] || "").trim();
        let second = normalizeLevelArg(tokens[1] || "");
        if (!first) return { family: "", level: "", error: "" };
        // Allow changing only thinking level (e.g. "/model 全局 medium")
        const asLevelOnly = normalizeLevelArg(first);
        if (!second && isValidThinkingLevel(asLevelOnly)) {
          return { family: cfg.modelFamily || "gemini-helium", level: asLevelOnly, error: "" };
        }
        // Allow combined "<family>-<level>" (e.g. "carbon-medium" / "gemini-4-neon-high")
        if (!second) {
          const m = first.match(/^(.+?)-(low|med|medium|high|x-?high)$/i);
          if (m && isKnownModelFamily(m[1])) {
            first = m[1];
            second = normalizeLevelArg(m[2]);
          }
        }
        if (!isKnownModelFamily(first)) {
          return {
            family: "",
            level: "",
            error: `未知模型家族：${first}\n可用家族：${famListText}（支持别名 neon/helium/hydrogen/carbon/opus/sonnet）`,
          };
        }
        if (second && !isValidThinkingLevel(second)) {
          return {
            family: "",
            level: "",
            error: `未知思考档位：${second}\n可用档位：${lvlListText}`,
          };
        }
        return { family: normalizeModelFamily(first), level: second, error: "" };
      };

      if (!arg) {
        const globalModel = resolveModelId(cfg);
        const overrides = cfg.chatModels && typeof cfg.chatModels === "object" ? cfg.chatModels : {};
        const currentOverride = overrides[targetKey] ? String(overrides[targetKey]).trim() : "";
        const currentModel = currentOverride || globalModel;
        const lock = manualTierLocks.get(targetKey);
        const effectiveModel = lock?.tier ? applyTierToModelId(currentModel, lock.tier, cfg) : currentModel;
        const last = lastRoutedTier.get(targetKey);
        const currentNote = lock?.tier
          ? (currentOverride ? `（手动锁档：${lock.tier}；会话覆盖 ${currentModel}）` : `（手动锁档：${lock.tier}）`)
          : (currentOverride ? "（单独覆盖）" : "（跟随全局）");
        const lines = [
          `🤖 当前模型状态：`,
          `· 当前会话（${targetKey}）：${effectiveModel}${currentNote}`,
          `· 全局默认：${globalModel}`,
        ];
        if (!lock?.tier && last?.model) {
          lines.push(`· 上次自动路由：${last.model}（${last.tier} / ${last.source}）`);
        }
        const others = Object.entries(overrides).filter(([k, v]) => k !== targetKey && v);
        if (others.length) {
          lines.push(`· 其他覆盖：${others.map(([k, v]) => `${k} → ${v}`).join("，")}`);
        }
        lines.push(`用法：/model <家族> [档位]（仅当前会话）`);
        lines.push(`      /model 全局 <家族> [档位]（切全局并清覆盖，也支持 global/all）`);
        lines.push(`      /model default [all]（恢复跟随全局）`);
        await replyCommandOutput(evt, lines.join("\n"));
        return true;
      }
      const modelParts = arg.split(/\s+/);
      const firstLow = modelParts[0].toLowerCase();
      const isGlobalSub = firstLow === "global" || firstLow === "全局" || firstLow === "all" || firstLow === "全部";
      if (isGlobalSub) {
        if (!modelParts[1]) {
          await replyCommandOutput(
            evt,
            `🌐 当前全局默认模型：${resolveModelId(cfg)}\n用法：/model 全局 <家族> [档位]（例：/model 全局 carbon medium、/model 全局 neon-high、/model 全局 low）\n可用家族：${famListText}（别名 neon/helium/hydrogen/carbon/opus/sonnet）`,
          );
          return true;
        }
        const parsed = parseFamilyAndLevel(modelParts.slice(1));
        if (parsed.error) {
          await replyCommandOutput(evt, parsed.error);
          return true;
        }
        const prevOverrides = cfg.chatModels && typeof cfg.chatModels === "object" ? Object.keys(cfg.chatModels).length : 0;
        const patch = {
          modelFamily: parsed.family,
          chatModels: {},
        };
        if (parsed.level) patch.thinkingLevel = parsed.level;
        manualTierLocks.clear();
        onceTierHints.clear();
        const updated = saveConfig({ ...cfg, ...patch });
        const clearedNote = prevOverrides > 0 ? `（已清除 ${prevOverrides} 个会话单独覆盖，全部会话同步生效）` : "（全部会话同步生效）";
        await replyCommandOutput(
          evt,
          `🌐 已切换全局模型为: ${updated.modelFamily} (${updated.thinkingLevel}) -> ${resolveModelId(updated)}${clearedNote}`,
        );
        return true;
      }
      if (firstLow === "default" || firstLow === "reset" || firstLow === "恢复") {
        const subLow = String(modelParts[1] || "").toLowerCase();
        if (subLow === "all" || subLow === "全部" || subLow === "全局") {
          const prevOverrides = cfg.chatModels && typeof cfg.chatModels === "object" ? Object.keys(cfg.chatModels).length : 0;
          manualTierLocks.clear();
          onceTierHints.clear();
          const updated = saveConfig({ ...cfg, chatModels: {} });
          await replyCommandOutput(evt, `已清除全部 ${prevOverrides} 个会话模型覆盖，所有会话均跟随全局模型：${resolveModelId(updated)}`);
          return true;
        }
        const chatModels = { ...(cfg.chatModels || {}) };
        delete chatModels[targetKey];
        manualTierLocks.delete(targetKey);
        onceTierHints.delete(targetKey);
        const updated = saveConfig({ ...cfg, chatModels });
        await replyCommandOutput(evt, `当前会话（${targetKey}）已恢复跟随全局模型：${resolveModelId(updated)}`);
        return true;
      }
      const parsed = parseFamilyAndLevel(modelParts);
      if (parsed.error) {
        await replyCommandOutput(evt, parsed.error);
        return true;
      }
      const resolved = resolveModelId({
        ...cfg,
        modelFamily: parsed.family,
        thinkingLevel: parsed.level || cfg.thinkingLevel,
      });
      const chatModels = { ...(cfg.chatModels || {}), [targetKey]: resolved };
      manualTierLocks.delete(targetKey);
      onceTierHints.delete(targetKey);
      saveConfig({ ...cfg, chatModels });
      await replyCommandOutput(evt, `已为当前会话（${targetKey}）单独切换模型为: ${resolved}（不影响其他会话；切全局请用 /model 全局 <家族> [档位]）`);
      return true;
    }
    if (cmd === "/think" || cmd === "/tier" || cmd === "/none" || cmd === "/low" || cmd === "/medium" || cmd === "/med" || cmd === "/high" || cmd === "/xhigh" || cmd === "/max") {
      const targetKey = evt.message_type === "group" && evt.group_id
        ? `group:${evt.group_id}`
        : getOwnerPrivateChatKey(evt.user_id, Boolean(cfg.ownerQQ && String(evt.user_id) === String(cfg.ownerQQ)));
      const rawArg = (cmd === "/think" || cmd === "/tier") ? String(arg || "").trim() : cmd.slice(1);
      const tokens = rawArg.split(/\s+/).filter(Boolean);
      const isGlobal = tokens[0] && ["全局", "global", "default-all"].includes(tokens[0].toLowerCase());
      let sub = String((isGlobal ? tokens[1] : tokens[0]) || "").trim().toLowerCase();
      if (sub === "med") sub = "medium";
      if (sub === "关" || sub === "无") sub = "none";

      if (isGlobal && ["none", "low", "medium", "high", "xhigh", "max"].includes(sub)) {
        saveConfig({ ...cfg, openaiReasoningEffort: sub });
        await replyCommandOutput(evt, `🌐 已将全局默认思考强度设为：${sub}（未单独锁档的群聊和私聊生效）。`);
        return true;
      }

      if (!sub || sub === "status") {
        const enabled = cfg.autoThinkingRouter !== false;
        const lock = manualTierLocks.get(targetKey);
        const last = lastRoutedTier.get(targetKey);
        const baseModel = resolveChatModelId(cfg, targetKey);
        const eligible = isAutoRouterModel(baseModel, cfg);
        const defaultEffort = String(cfg.openaiReasoningEffort || "medium").trim().toLowerCase();
        const lines = [
          `思考档位路由状态（${targetKey}）：`,
          `· 自动前置路由：${enabled ? (eligible ? "开启（群聊/私聊均生效）" : "开启（当前模型不支持思考档位，已跳过）") : "关闭"}`,
          `· 当前会话锁档：${lock ? lock.tier : "无（自动）"}`,
          `· 全局默认强度：${defaultEffort}`,
          `· 当前基准模型：${baseModel}`,
        ];
        if (last) {
          lines.push(`· 上轮结果：${last.tier} -> ${last.model}（${last.source}: ${last.reason}）`);
        }
        lines.push("用法：/think auto | none | low | medium | high | xhigh | max | on | off");
        lines.push("切全局默认：/think 全局 <none|low|medium|high|xhigh|max>");
        await replyCommandOutput(evt, lines.join("\n"));
        return true;
      }
      if (sub === "auto" || sub === "default" || sub === "unlock") {
        manualTierLocks.delete(targetKey);
        onceTierHints.delete(targetKey);
        await replyCommandOutput(evt, `已解除 ${targetKey} 的手动锁档，恢复自动思考档位路由。`);
        return true;
      }
      if (sub === "on" || sub === "enable") {
        saveConfig({ ...cfg, autoThinkingRouter: true });
        await replyCommandOutput(evt, "已开启自动思考档位前置路由（群聊与私聊均生效）。");
        return true;
      }
      if (sub === "off" || sub === "disable") {
        saveConfig({ ...cfg, autoThinkingRouter: false });
        await replyCommandOutput(evt, `已关闭自动思考档位前置路由（将固定使用默认思考强度 ${cfg.openaiReasoningEffort || "medium"}）。`);
        return true;
      }
      if (["none", "low", "medium", "high", "xhigh", "max"].includes(sub)) {
        manualTierLocks.set(targetKey, { tier: sub, lockedAt: Date.now() });
        onceTierHints.delete(targetKey);
        const baseModel = resolveChatModelId(cfg, targetKey);
        const isGpt6 = /^gpt-6/i.test(baseModel);
        const note = isGpt6 && sub === "none" ? "（GPT-6 最低档会自动对齐为 low）" : (!isGpt6 && sub === "max" ? "（非 GPT-6 最高档会自动对齐为 xhigh）" : "");
        await replyCommandOutput(evt, `已手动锁定 ${targetKey} 思考档位为 ${sub}（模型：${baseModel}）${note}；发 /think auto 恢复自动路由。`);
        return true;
      }
      await replyCommandOutput(evt, "用法：/think [status|auto|none|low|medium|high|xhigh|max|on|off|全局 <档位>]");
      return true;
    }
    if (cmd === "/记忆" || cmd === "/memories") {
      const pageSize = 15;
      const page = Math.max(1, parseInt(arg || "1", 10) || 1);
      const offset = (page - 1) * pageSize;
      const { total, memories } = listMemories({ limit: pageSize, offset });
      if (total === 0) {
        await replyCommandOutput(evt, "当前还没有保存任何记忆。");
        return true;
      }
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      if (memories.length === 0) {
        await replyCommandOutput(evt, `第 ${page} 页没有记忆（共 ${total} 条，总计 ${totalPages} 页）。`);
        return true;
      }
      const tierNames = { 0: "永久", 1: "琐碎", 2: "一般", 3: "重要", 4: "短暂", 5: "小事" };
      const groupOrder = (scope) => {
        if (scope.startsWith("private:")) return 0;
        if (scope.startsWith("group:")) return 1;
        if (scope.startsWith("user:")) return 2;
        return 3;
      };
      const formatScopeHeading = (scope, items) => {
        if (scope.startsWith("private:")) {
          const qq = scope.slice(8);
          const prof = getUserProfile(qq);
          const isBoss = cfg.ownerQQ && qq === String(cfg.ownerQQ);
          const name = prof?.nickname || items.find((x) => x.about_name)?.about_name || "";
          return isBoss ? `【私聊 · 老大(${qq})】` : `【私聊 · ${name ? `${name}(${qq})` : qq}】`;
        }
        if (scope.startsWith("group:")) {
          return `【群聊 · ${scope.slice(6)}】`;
        }
        if (scope.startsWith("user:")) {
          const qq = scope.slice(5);
          const prof = getUserProfile(qq);
          const name = prof?.nickname || items.find((x) => x.about_name)?.about_name || "";
          return `【人物 · ${name ? `${name}(${qq})` : qq}】`;
        }
        return "【全局记忆】";
      };
      const buckets = new Map();
      for (const m of memories) {
        const sc = String(m.scope || "global");
        if (!buckets.has(sc)) buckets.set(sc, []);
        buckets.get(sc).push(m);
      }
      const sortedScopes = [...buckets.keys()].sort((a, b) => groupOrder(a) - groupOrder(b) || a.localeCompare(b));
      const sections = [];
      for (const sc of sortedScopes) {
        const list = buckets.get(sc);
        const heading = formatScopeHeading(sc, list);
        const rows = list.map((m) => {
          const person = m.about_name || (m.about_qq ? `QQ:${m.about_qq}` : "") || m.subject || "";
          const personTag = person ? `${person}: ` : "";
          const tName = tierNames[m.tier] || `T${m.tier}`;
          const body = safeTruncate(String(m.content || "").replace(/\s+/g, " "), 55);
          return `  #${m.id} [${tName}] ${personTag}${body}`;
        });
        sections.push(`${heading}\n${rows.join("\n")}`);
      }
      await replyCommandOutput(evt, `记忆列表（第 ${page}/${totalPages} 页，共 ${total} 条）：\n${sections.join("\n")}`);
      return true;
    }
    if (cmd === "/余额" || cmd === "/balance" || cmd === "/预算") {
      const numMatch = arg.replace(/^[$￥]/, "").trim();
      if (numMatch && /^\d+(?:\.\d+)?$/.test(numMatch)) {
        const val = Number(numMatch);
        if (val <= 0) {
          saveConfig({ ...cfg, openaiBudgetUsd: 0, openaiBudgetUpdatedAt: 0 });
          await replyCommandOutput(evt, "💰 已清除初始余额校准。");
          return true;
        }
        saveConfig({ ...cfg, openaiBudgetUsd: Number(val.toFixed(4)), openaiBudgetUpdatedAt: Date.now() });
        await replyCommandOutput(evt, `💰 已校准当前初始余额为 ${formatUsd(val)}，后续每次对话会自动按模型单价倒扣估算。`);
        return true;
      }
      const initialUsd = Number(cfg.openaiBudgetUsd) || 0;
      const updatedAt = Number(cfg.openaiBudgetUpdatedAt) || 0;
      const dayStats = getTokenUsageStats({ rangeHours: 24 });
      const dayCost = dayStats?.summary?.estimatedCostUsd || 0;
      if (initialUsd <= 0) {
        await replyCommandOutput(
          evt,
          `💰 暂未校准初始余额\n· 近 24h 估算花费：${formatUsd(dayCost)}（${dayStats?.summary?.calls || 0} 次调用）\n💡 发 /余额 92.5（填你在 OpenAI Billing 看到的美元余额）即可开启余额倒扣估算。`,
        );
        return true;
      }
      const sinceRes = getEstimatedCostSince(updatedAt);
      const rem = initialUsd - sinceRes.costUsd;
      const calTime = updatedAt ? new Date(updatedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) : "未知";
      await replyCommandOutput(
        evt,
        [
          `💰 估算剩余余额：约 ${formatUsd(rem)}`,
          `· 校准基准：${formatUsd(initialUsd)}（${calTime}）`,
          `· 校准后已花：约 ${formatUsd(sinceRes.costUsd)}（${sinceRes.calls} 次调用）`,
          `· 近 24h 花费：约 ${formatUsd(dayCost)}`,
          `💡 重新校准请发：/余额 <最新美元余额>`,
        ].join("\n"),
      );
      return true;
    }
    if (cmd === "/token" || cmd === "/tokens" || cmd === "/用量" || cmd === "/清空token" || cmd === "/token清空" || cmd === "/清空用量") {
      const isDirectClearCmd = cmd === "/清空token" || cmd === "/token清空" || cmd === "/清空用量";
      const firstArg = String(parts[1] || "").trim().toLowerCase();
      const clearKeywords = new Set(["clear", "reset", "clean", "清空", "清除", "重置", "清零", "清空统计"]);
      const isGroupCmd = evt.message_type === "group" && Boolean(evt.group_id);
      if (isDirectClearCmd || clearKeywords.has(firstArg)) {
        const scopeArgRaw = String(isDirectClearCmd ? (parts[1] || "") : (parts[2] || "")).trim();
        const scopeArg = scopeArgRaw.toLowerCase();
        const isAllScope = scopeArg === "all" || scopeArg === "全部" || scopeArg === "global" || scopeArg === "全局";
        let targetChatKey = "";
        if (!isAllScope) {
          if (scopeArgRaw) {
            targetChatKey = scopeArgRaw;
          } else if (isGroupCmd) {
            targetChatKey = `group:${evt.group_id}`;
          }
        }
        const { deleted } = clearTokenUsage({ chatKey: targetChatKey });
        if (targetChatKey) {
          const isCurrentGroup = isGroupCmd && targetChatKey === `group:${evt.group_id}`;
          const label = isCurrentGroup ? "本群" : targetChatKey;
          const hint = isCurrentGroup ? "（清空全局请发 /token 清空 all）" : "";
          await replyCommandOutput(evt, `🧹 已清空${label}的 Token 统计记录（共 ${deleted} 条）。${hint}`);
        } else {
          await replyCommandOutput(evt, `🧹 已清空全部 Token 统计记录（共 ${deleted} 条）。`);
        }
        return true;
      }
      const arg = firstArg || "24h";
      let rangeHours = 24;
      let rangeLabel = "最近 24 小时";
      if (arg === "7d" || arg === "7" || arg === "168" || arg === "week") {
        rangeHours = 168;
        rangeLabel = "最近 7 天";
      } else if (arg === "30d" || arg === "30" || arg === "720" || arg === "month") {
        rangeHours = 720;
        rangeLabel = "最近 30 天";
      } else if (arg === "all" || arg === "0" || arg === "全部") {
        rangeHours = 0;
        rangeLabel = "全部时间";
      }
      const fmtTok = (n) => {
        const v = Number(n) || 0;
        if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
        if (v >= 10_000) return `${(v / 1000).toFixed(1)}k`;
        if (v >= 1_000) return `${(v / 1000).toFixed(2)}k`;
        return String(v);
      };
      const scopeChatKey = isGroupCmd ? `group:${evt.group_id}` : "";
      const stats = getTokenUsageStats({ rangeHours, chatKey: scopeChatKey });
      const s = stats.summary || {};
      const curModel = resolveModelId(cfg);
      const scopeTitle = isGroupCmd ? `本群 · ${rangeLabel}` : rangeLabel;
      if (!s.calls) {
        await replyCommandOutput(evt, `📊 Token 用量（${scopeTitle}）\n当前模型：${curModel}\n暂无消耗记录。`);
        return true;
      }
      const initialUsd = Number(cfg.openaiBudgetUsd) || 0;
      const updatedAt = Number(cfg.openaiBudgetUpdatedAt) || 0;
      let costLine = `估算费用：约 ${formatUsd(s.estimatedCostUsd || 0)}`;
      if (initialUsd > 0) {
        const sinceRes = getEstimatedCostSince(updatedAt);
        costLine += ` ｜ 估算余额：约 ${formatUsd(initialUsd - sinceRes.costUsd)}`;
      } else {
        costLine += `（发 /余额 <美元> 可校准余额）`;
      }
      const uncachedInTok = (Number(s.inputTokens) || 0) + (Number(s.cachedWriteTokens) || 0);
      const cacheExtra = [];
      if (s.cachedWriteTokens > 0) cacheExtra.push(`写入 ${fmtTok(s.cachedWriteTokens)}`);
      if (s.webSearchCalls > 0) cacheExtra.push(`联网 ${s.webSearchCalls} 次`);
      const lines = [
        `📊 Token 用量（${scopeTitle}）`,
        `当前模型：${curModel}`,
        costLine,
        `总消耗：${fmtTok(s.totalTokens)}（${s.calls} 次调用${s.estimatedCalls > 0 ? `，含 ${s.estimatedCalls} 次估算` : ""}）`,
        `KV Cache 命中率：${s.cacheHitRate}%（命中 ${fmtTok(s.cachedReadTokens)}${cacheExtra.length ? ` · ${cacheExtra.join(" · ")}` : ""}）`,
        `输入 / 输出 / 思考：${fmtTok(uncachedInTok)} / ${fmtTok(s.outputTokens)} / ${fmtTok(s.thoughtTokens)}（思考占比 ${s.thoughtRatio}%）`,
        `有效回复：${fmtTok(s.replyTokens)}（${s.replyCalls} 次） | 沉默(NO_REPLY)：${s.silentRatio}%（${fmtTok(s.silentTokens)} · ${s.silentCalls} 次）`,
      ];
      if (!isGroupCmd && stats.byChat?.length > 0) {
        lines.push("— 分会话 Top5 —");
        for (const c of stats.byChat.slice(0, 5)) {
          lines.push(`· ${c.chatKey}: ${fmtTok(c.totalTokens)} (${c.calls}次, 缓存${c.cacheHitRate}%, 沉默${c.silentRatio}%)`);
        }
      }
      await replyCommandOutput(evt, lines.join("\n"));
      return true;
    }
    if (cmd === "/help" || cmd === "/帮助") {
      const openAiMode = isOpenAiBackend(cfg);
      const helpLines = [
        "📖 可用指令列表：",
        "· /help | /帮助 — 查看本指令列表",
        "· /控制台 | /panel — 获取 Web 控制台地址",
        openAiMode
          ? "· /监控 [会话|日志 词|恢复] — 全局排障监控与单点恢复"
          : "· /监控 [会话|日志 词|恢复] — 全局排障监控与单点恢复 ACP",
        "· /token | /用量 [24h|7d|30d|all|清空] | /余额 [美元] | /上下文 — 费用估算、余额倒扣与上下文",
        "· /停 | /reset — 中止当前回复（保留上下文）/ 重置会话",
        "· /静音 [分钟] | /解禁 — 单群临时静音与解除",
        "· /加白 | /退白 | /白名单 — 群白名单快速管理",
        openAiMode
          ? "· /model [全局|fast|list] <模型名> [档位] | /think [auto|on|off|none|low|med|high|xhigh|max|全局] | /persona <人设> — 模型/思考路由/人设"
          : "· /model [全局] <家族> [档位] | /think [auto|on|off|none|low|med|high|xhigh|max|全局] | /persona <人设> — 模型/思考路由/人设",
        "· /记忆 | /档案 [QQ/昵称|删 QQ] | /整理记忆 — 记忆与群友档案",
        "· /收图 | /偷图标签 — 表情包收藏与标签查看",
        "· /天气 [城市] | /好感 [榜/@某人] | /github — 本地零 Token 实用查询",
        "· 🎨 画图/P图 & 🎙️ 语音整活 — 直接 @我 说画什么、引用图片让我改图，或让我用指定腔调发语音条",
        "· /pause | /resume | /dryrun | /重启 — 暂停/演练/重启网关",
        "· /黑名单 | /拉黑 | /解封 — 黑名单管理",
      ];
      await replyCommandOutput(evt, helpLines.join("\n"));
      return true;
    }
    if (cmd === "/重启" || cmd === "/restart") {
      await replyCommandOutput(evt, "🔄 收到！正在重启网关服务，稍等几秒就好~");
      setTimeout(() => {
        try {
          const startScript = "/opt/hepcat-gpt/start-gpt.sh";
          const logPath = "/root/logs/hepcat-gpt.log";
          fs.mkdirSync(path.dirname(logPath), { recursive: true });
          const cmdStr = fs.existsSync(startScript)
            ? `sleep 1; exec "${startScript}" >> "${logPath}" 2>&1`
            : `sleep 1; exec "${process.execPath}" "${gatewayEntryPath}" >> "${logPath}" 2>&1`;
          const child = spawn("/bin/bash", ["-c", cmdStr], {
            detached: true,
            stdio: "ignore",
            env: process.env,
          });
          child.unref();
        } catch (err) {
          log(`restart spawn failed: ${err?.message || String(err)}`);
        }
        try { ctx.cleanupBeforeExit?.(); } catch {}
        process.exit(0);
      }, 600);
      return true;
    }
    if (cmd === "/整理记忆" || cmd === "/distill") {
      if (typeof ctx.runDistillNow !== "function") {
        await replyCommandOutput(evt, "后台记忆整理未就绪（需要主模型连接）。");
        return true;
      }
      await replyCommandOutput(evt, "🧹 收到！已在后台开始全服记忆整理并追平积压，跑完后发送总战报~");
      ctx.runDistillNow(cfg, { force: true, drainAll: true })
        .then(async (res) => {
          if (!res.ok) {
            await replyCommandOutput(evt, `记忆整理跳过：${res.reason}`);
            return;
          }
          if (!res.results || res.results.length === 0) {
            await replyCommandOutput(evt, "当前所有群都已是最新，没有需要整理的新聊天记录~");
            return;
          }
          const byChat = new Map();
          for (const r of res.results) {
            const cur = byChat.get(r.chatKey) || { processed: 0, saved: 0, updated: 0, superseded: 0, profiles: 0, batches: 0 };
            cur.processed += Number(r.processed || 0);
            cur.saved += Number(r.saved || 0);
            cur.updated += Number(r.updated || 0);
            cur.superseded += Number(r.superseded || 0);
            cur.profiles += Number(r.profiles || 0);
            cur.batches += 1;
            byChat.set(r.chatKey, cur);
          }
          const summary = [...byChat.entries()]
            .map(([k, v]) => `· ${k}: 扫${v.processed}条(${v.batches}批) → 新增${v.saved}/更新${v.updated}/淘汰${v.superseded}记忆 · 画像${v.profiles}个`)
            .join("\n");
          await replyCommandOutput(evt, `✅ 全服记忆整理完成：\n${summary}`);
        })
        .catch(async (err) => {
          await replyCommandOutput(evt, `记忆整理失败：${err?.message || err}`);
        });
      return true;
    }
    if (cmd === "/reset" || cmd === "/老吴") {
      const targetKey = evt.message_type === "group" && evt.group_id
        ? `group:${evt.group_id}`
        : getOwnerPrivateChatKey(evt.user_id, Boolean(cfg.ownerQQ && String(evt.user_id) === String(cfg.ownerQQ)));
      const oldConvId = getChatSession(targetKey)?.conversationId;
      const deleted = deleteChatSession(targetKey);
      onceTierHints.delete(targetKey);
      lastRoutedTier.delete(targetKey);
      abortChatInFlight(targetKey);
      if (oldConvId) {
        cleanupOldConversation(oldConvId).catch(() => {});
      }
      if (evt.message_type === "group" && evt.group_id) {
        const gid = String(evt.group_id);
        if (groupTimers.has(gid)) {
          clearTimeout(groupTimers.get(gid));
          groupTimers.delete(gid);
        }
        groupBuffers.delete(gid);
        groupFollowUpState.delete(gid);
        groupChimeInState.delete(gid);
      } else {
        if (privateTimers?.has?.(targetKey)) {
          clearTimeout(privateTimers.get(targetKey));
          privateTimers.delete(targetKey);
        }
        privateBuffers?.delete?.(targetKey);
        privateFirstAt?.delete?.(targetKey);
        if (privateDebounceSeq) privateDebounceSeq.set(targetKey, (privateDebounceSeq.get(targetKey) || 0) + 1);
      }
      await replyCommandOutput(
        evt,
        deleted
          ? `已重置当前会话（${targetKey}），下一条消息会开启全新对话（长期记忆保留）。`
          : `当前会话（${targetKey}）本就是空的，下一条消息会直接开新对话。`,
      );
      return true;
    }
    return false;
  }

  return handleOwnerSlashCommand;
}
