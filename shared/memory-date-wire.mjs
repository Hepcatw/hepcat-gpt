import { stripLeadingMemoryTs } from "./memory-v2-helpers.mjs";

// Only protocol labels are interpreted. Unknown bracketed prose stays intact.
const media = new Set(["图片","表情","动画表情","商城表情","视频","语音","文件","合并转发","戳一戳"]);
export function messageSignal(text) {
  let plain = "", display = "", last = "", count = 0, tags = 0;
  function flush() {
    if (count) display += "[" + last + (count > 1 ? "×" + count : "") + "]";
    count = 0;
  }
  const input = text;
  for (let i = 0; i < input.length;) {
    if (input[i] === "[") {
      const label = /^\[([^\]:：[\s]{1,10})(?=[:：\]])/u.exec(input.slice(i, i + 13))?.[1];
      if (media.has(label)) {
        let depth = 1, j = i + 1;
        for (; j < input.length && depth; j++) {
          if (input[j] === "[") depth++;
          if (input[j] === "]") depth--;
        }
        if (depth) {
          // Unclosed tags are plain text. Avoid rescanning a malformed suffix.
          flush();
          plain += input.slice(i);
          display += input.slice(i);
          break;
        }
        if (last !== label) flush();
        last = label;
        tags++;
        count++;
        i = j;
        continue;
      }
    }
    flush();
    plain += input[i];
    display += input[i++];
  }
  flush();
  const length = (plain.replace(/@\d{5,15}\b/gu, " ").match(/[\p{L}\p{N}]/gu) || []).length;
  return { length, tags, text: tags ? display.replace(/\s+/gu, " ").trim() : text };
}

export function sampleDate(rows, budget, start, end, botPolicy = null) {
  const n = Math.min(24, Math.ceil((end - start) / 900000));
  const bins = Array.from({ length: n }, () => ({ total: 0, media: 0, otherBot: 0, candidates: [], taken: 0 }));
  const freq = new Map(), messages = new Map(), roots = new Map(), threads = new Map();
  const candidates = [], gaps = [];
  let previous;
  for (const row of rows) {
    const bin = bins[Math.min(n - 1, Math.floor((row.created_at - start) * n / (end - start)))];
    bin.total++;
    const parent = row.reply_to_id && messages.get(row.reply_to_id);
    if (row.message_id) messages.set(row.message_id, row.id);
    const botCheck = botPolicy ? botPolicy.classifyLog(row) : null;
    if (botCheck?.exclude) {
      bin.otherBot++;
      continue;
    }
    const signal = messageSignal(stripLeadingMemoryTs(row.text));
    const root = roots.get(parent) ?? row.id;
    roots.set(row.id, root);
    if (!signal.length) {
      if (signal.tags) bin.media++;
      continue;
    }
    const item = {
      row, bin, signal, parent, penalty: botCheck?.penalty || 0,
      gap: previous ? row.created_at - previous.row.created_at : 0,
    };
    if (previous) previous.nextGap = item.gap;
    if (item.gap >= 600000) gaps.push(item);
    previous = item;
    freq.set(row.sender_id, (freq.get(row.sender_id) || 0) + 1);
    if (!threads.has(root)) threads.set(root, []);
    threads.get(root).push(item);
    bin.candidates.push(item);
    candidates.push(item);
  }
  const groups = [...threads.values()].sort((a,b) => b.length - a.length);
  for (const group of groups) {
    for (const x of group) {
      x.short = group.length <= 3;
      const isolation = Math.min(3, Math.log10(1 + (x.gap + (x.nextGap || 0)) / 2000));
      x.score = 3 / Math.sqrt(freq.get(x.row.sender_id)) + isolation +
        Math.min(2.5, x.signal.length / 20) + (x.row.reply_to_id ? 1 : 0) -
        Math.log2(1 + x.signal.tags) - (x.row.is_bot ? 2 : 0) - x.penalty;
    }
  }
  const ranked = [...candidates].sort((a,b) => b.score - a.score);
  const active = bins.filter(b => b.candidates.length);
  const picked = new Map();
  function pick(x, priority) {
    if (!x || picked.has(x) || picked.size >= budget) return;
    picked.set(x, priority);
    x.bin.taken++;
  }
  const anchors = Math.min(active.length, budget);
  for (let i = 0; i < anchors; i++) {
    const bin = active[Math.round(i * (active.length - 1) / Math.max(1, anchors - 1))];
    pick(bin.candidates.reduce((a,b) => a.score >= b.score ? a : b), 5);
  }
  const substantive = candidates.filter(x => x.signal.length >= x.signal.tags || x.row.reply_to_id);
  pick(substantive[0], 3);
  pick(substantive.at(-1), 3);
  for (const x of gaps.sort((a,b) => b.gap - a.gap).slice(0, Math.ceil(budget / 12))) pick(x, 3);
  const cap = Math.max(3, Math.ceil(2 * budget / Math.max(1, active.length)));
  const shortTarget = picked.size + Math.ceil((budget - picked.size) * 0.45);
  for (const x of ranked) {
    if (picked.size >= shortTarget) break;
    if (x.short && x.bin.taken < cap) pick(x, 4);
  }
  for (const group of groups) {
    if (group.length < 2 || picked.size >= budget) break;
    for (const x of [group.at(-1), group[0]]) if (x.bin.taken < cap && (x.signal.length >= x.signal.tags || x.row.reply_to_id)) pick(x, 4);
  }
  for (const x of ranked) if (x.bin.taken < cap) pick(x, 2);
  for (const x of ranked) pick(x, 1);
  const sampled = candidates.filter(x => picked.has(x)).map(x => ({
    ...x.row, text: x.signal.text, replyToLogId: x.parent || undefined, _prio: picked.get(x),
  }));
  return { sampled, bins, fullCoverage: sampled.length === rows.length };
}

export function dateWire(result, bins) {
  const { window, coverage, timeline, memories } = result;
  const speakers = [], refs = new Map();
  const rows = timeline.map(r => {
    const key = JSON.stringify([r.senderId, r.senderName, !!r.isBot]);
    if (!refs.has(key)) {
      refs.set(key, speakers.length);
      speakers.push([r.senderId, r.senderName, ...(r.isBot ? ["bot"] : [])]);
    }
    const time = window.dayKey === window.endDayKey ? r.atIso.slice(11,16) : r.atIso.slice(0,16);
    return [r.id, time, refs.get(key), r.text, ...(r.replyToLogId ? [r.replyToLogId] : [])];
  });
  const { timeBuckets, topSpeakers, note, dropped, totalVisibleMessages, windowTotalKnown, ...summary } = coverage;
  const ids = new Set(timeline.map(r => r.id));
  const otherBotTotal = Number(coverage.otherBotFilteredCount) || 0;
  const buckets = bins.map(b => {
    const sampledCount = b.candidates.filter(x => ids.has(x.row.id)).length;
    return otherBotTotal > 0 ? [b.total, b.media, sampledCount, b.otherBot || 0] : [b.total, b.media, sampledCount];
  });
  const uncovered = bins.flatMap((b,i) => b.candidates.length && !buckets[i][2] ? [i] : []);
  const scannedTotal = Number(coverage.scannedVisibleMessages) || 0;
  const filterNote = !rows.length && otherBotTotal > 0 && scannedTotal > 0 && (otherBotTotal + (Number(coverage.mediaOnlyCount) || 0)) >= scannedTotal
    ? (otherBotTotal >= scannedTotal ? "本页可见消息均为其他机器人输出" : "本页可见消息均为其他机器人输出或纯媒体")
    : "";
  return {
    ok: true, window: { dayKey: window.dayKey, startIso: window.startIso, endIso: window.endIso },
    timelineCols: ["logId","time","speakerIndex","text","replyToLogId?"],
    speakers, timeline: rows, memories, episodes: [],
    coverage: {
      ...summary,
      bucketCols: otherBotTotal > 0
        ? "equal window slices: total,mediaOnly,sampled,otherBot"
        : "equal window slices: total,mediaOnly,sampled",
      buckets,
      ...(filterNote ? { filterNote } : {}),
      ...(uncovered.length ? { uncoveredTextBucketIndices: uncovered } : {}),
    },
  };
}
