// Markdown-to-plain-text sanitizer for QQ chat messages:
// Convert Markdown to clean QQ plain text, split long messages safely,
// and truncate without breaking UTF-16 emoji surrogate pairs.
import { scanCodeSpans } from "./code-spans.mjs";

export function truncateText(value, max) {
  const s = String(value ?? "");
  const limit = Number.isFinite(Number(max)) ? Math.max(0, Math.floor(Number(max))) : 0;
  if (limit === 0) return "";
  if (s.length <= limit) return s;
  let cut = limit;
  const code = s.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  if (cut <= 0) {
    const first = s.charCodeAt(0);
    const second = s.charCodeAt(1);
    cut = (first >= 0xd800 && first <= 0xdbff && second >= 0xdc00 && second <= 0xdfff) ? 2 : 1;
  }
  return s.slice(0, cut);
}

export function sanitizeSingleLine(value, max = 200) {
  const cleaned = String(value ?? "")
    .replace(/[\s\u00a0\u3000]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\ufeff]/g, "")
    .trim();
  return truncateText(cleaned, max);
}

function isAsciiWordChar(ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isLowerAsciiIdent(str) {
  if (!str) return false;
  const first = str.charCodeAt(0);
  if (!(first >= 97 && first <= 122)) return false;
  for (let i = 1; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57))) return false;
  }
  return true;
}

function stripDoubleUnderscoreBold(str) {
  let out = "";
  let i = 0;
  while (i < str.length) {
    if (str[i] === "_" && str[i + 1] === "_") {
      const prev = i > 0 ? str[i - 1] : "";
      if (!isAsciiWordChar(prev)) {
        const close = str.indexOf("__", i + 2);
        if (close > i + 2) {
          const inner = str.slice(i + 2, close);
          const next = close + 2 < str.length ? str[close + 2] : "";
          const validBoundary = !isAsciiWordChar(next);
          const validInner = !inner.includes("\n")
            && !inner.includes("_")
            && inner[0] !== " "
            && inner[inner.length - 1] !== " "
            && !isLowerAsciiIdent(inner);
          if (validBoundary && validInner) {
            out += inner;
            i = close + 2;
            continue;
          }
        }
      }
    }
    out += str[i];
    i += 1;
  }
  return out;
}

function extractCodeSpanBody(str, span) {
  const raw = str.slice(span.start, span.end);
  if (span.kind === "fenced") {
    const firstNl = raw.indexOf("\n");
    if (firstNl === -1) return "";
    let body = raw.slice(firstNl + 1);
    if (span.closed) {
      let endPos = body.length;
      if (endPos > 0 && body[endPos - 1] === "\n") endPos -= 1;
      if (endPos > 0 && body[endPos - 1] === "\r") endPos -= 1;
      const lastNl = body.lastIndexOf("\n", endPos - 1);
      body = lastNl === -1 ? "" : body.slice(0, lastNl);
    }
    while (body.endsWith("\n") || body.endsWith("\r")) {
      body = body.slice(0, -1);
    }
    return body;
  }
  let ticks = 0;
  while (ticks < raw.length && raw[ticks] === "`") ticks += 1;
  return raw.slice(ticks, raw.length - ticks);
}

export function mdToPlain(md) {
  const normalized = String(md ?? "").replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const codeSlots = [];
  let tokenPrefix = "\uE000HEPCATCODE";
  while (normalized.includes(tokenPrefix)) tokenPrefix += "X";
  const stashCode = (code) => {
    const idx = codeSlots.length;
    codeSlots.push(code);
    return `${tokenPrefix}${idx}\uE001`;
  };

  // Protect fenced code blocks (with full info-string stripping) & inline code spans deterministically
  const spans = scanCodeSpans(normalized);
  let s;
  if (spans.length === 0) {
    s = normalized;
  } else {
    const pieces = [];
    let cursor = 0;
    for (const span of spans) {
      if (span.start > cursor) pieces.push(normalized.slice(cursor, span.start));
      pieces.push(stashCode(extractCodeSpanBody(normalized, span)));
      cursor = span.end;
    }
    if (cursor < normalized.length) pieces.push(normalized.slice(cursor));
    s = pieces.join("");
  }

  // Images & links (bounded to prevent ReDoS)
  s = s.replace(/!\[([^\]\n]{0,500})\]\(([^)\s]{1,2000})\)/g, (_, alt, url) => alt || url);
  s = s.replace(/\[([^\]\n]{0,500})\]\(([^)\s]{1,2000})\)/g, "$1 ($2)");
  // Bold / italic / strikethrough
  s = s.replace(/\*\*\*([^*]+)\*\*\*/g, "$1");
  s = s.replace(/\*\*([^*]+)\*\*/g, "$1");
  s = s.replace(/\*(?!\s)([^*\n]*?[^\s*])\*/g, "$1");
  s = s.replace(/~~([^~]+)~~/g, "$1");
  s = stripDoubleUnderscoreBold(s);
  // Headings & blockquotes
  s = s.replace(/^#{1,6}\s+/gm, "");
  s = s.replace(/^>\s?/gm, "");
  // Unordered & ordered lists
  s = s.replace(/^\s*[-*+]\s+/gm, "• ");
  s = s.replace(/^\s*\d+\.\s+/gm, (m) => `${m.trim()} `);
  // Tables
  s = s
    .split("\n")
    .filter((line) => !/^\s*\|?[\s:|-]+\|?\s*$/.test(line) || !line.includes("|") || /\S/.test(line.replace(/[\s:|-]/g, "")))
    .join("\n");
  s = s.replace(/^\s*\|/gm, "").replace(/\|\s*$/gm, "");
  // Collapse extra blank lines
  s = s.replace(/\n{3,}/g, "\n\n");
  // Restore protected code text verbatim (function replacer keeps $&/$1 literal)
  if (codeSlots.length > 0) {
    const restoreRe = new RegExp(`${tokenPrefix}(\\d+)\uE001`, "g");
    s = s.replace(restoreRe, (_, idx) => codeSlots[Number(idx)] ?? "");
  }
  return s.trim();
}

export function splitForQQ(text, max = 3800) {
  const safeMax = Number.isFinite(max) && max >= 1 ? Math.floor(max) : 3800;
  const parts = [];
  let rest = String(text ?? "");
  while (rest.length > safeMax) {
    let cut = rest.lastIndexOf("\n", safeMax - 1);
    let eat = 0;
    if (cut <= 0) {
      cut = safeMax;
    } else {
      eat = 1;
    }
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    if (cut <= 0) {
      const first = rest.charCodeAt(0);
      const second = rest.charCodeAt(1);
      cut = (first >= 0xd800 && first <= 0xdbff && second >= 0xdc00 && second <= 0xdfff) ? 2 : 1;
      eat = 0;
    }
    parts.push(rest.slice(0, cut + eat));
    rest = rest.slice(cut + eat);
  }
  if (rest.length > 0) parts.push(rest);
  return parts;
}
