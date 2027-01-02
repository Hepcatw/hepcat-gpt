// Deterministic linear O(n) Markdown code-span & outbound protocol-tag scanner.
// Uses pure character state-machine scanning (zero regular expressions) to protect:
//   - Fenced code blocks (` ``` ` / ` ~~~ ` of length >= 3, including 4+ outer fences and unclosed EOF fences)
//   - Inline code spans (` `...` `, ` ``...`` `, etc.; unmatched stray backticks remain normal text)
//   - Delimiter splitting (`|||`) and angle-bracket protocol tags (`<draw:...>`, `<mem:...>`, etc.) outside code.

function countRun(str, pos, ch) {
  let end = pos;
  while (end < str.length && str[end] === ch) end += 1;
  return end - pos;
}

function findLineEnd(str, pos) {
  const nl = str.indexOf("\n", pos);
  return nl === -1 ? str.length : nl;
}

function skipSpacesAndTabs(str, pos, end) {
  let cur = pos;
  while (cur < end && (str[cur] === " " || str[cur] === "\t")) cur += 1;
  return cur;
}

function tryReadOpeningFence(str, lineStart) {
  const lineEnd = findLineEnd(str, lineStart);
  let indent = 0;
  while (indent < 3 && lineStart + indent < lineEnd && str[lineStart + indent] === " ") {
    indent += 1;
  }
  const pos = lineStart + indent;
  if (pos >= lineEnd) return null;
  const ch = str[pos];
  if (ch !== "`" && ch !== "~") return null;
  const runLen = countRun(str, pos, ch);
  if (runLen < 3) return null;
  // CommonMark rule: backtick fence info string cannot contain backticks on the same line.
  if (ch === "`") {
    for (let i = pos + runLen; i < lineEnd; i += 1) {
      if (str[i] === "`") return null;
    }
  }
  return {
    fenceChar: ch,
    fenceLen: runLen,
    nextLineStart: lineEnd < str.length ? lineEnd + 1 : str.length,
  };
}

function isClosingFenceLine(str, lineStart, fenceChar, minLen) {
  const lineEnd = findLineEnd(str, lineStart);
  let contentEnd = lineEnd;
  if (contentEnd > lineStart && str[contentEnd - 1] === "\r") contentEnd -= 1;
  let indent = 0;
  while (indent < 3 && lineStart + indent < contentEnd && str[lineStart + indent] === " ") {
    indent += 1;
  }
  const pos = lineStart + indent;
  if (pos >= contentEnd || str[pos] !== fenceChar) return null;
  const runLen = countRun(str, pos, fenceChar);
  if (runLen < minLen) return null;
  const rest = skipSpacesAndTabs(str, pos + runLen, contentEnd);
  if (rest !== contentEnd) return null;
  return lineEnd < str.length ? lineEnd + 1 : str.length;
}

export function scanCodeSpans(rawText) {
  const str = String(rawText ?? "");
  const spans = [];
  if (!str) return spans;

  let i = 0;
  let atLineStart = true;

  while (i < str.length) {
    if (atLineStart) {
      const open = tryReadOpeningFence(str, i);
      if (open) {
        const fenceStart = i;
        let cursor = open.nextLineStart;
        let closed = false;
        while (cursor < str.length) {
          const afterClose = isClosingFenceLine(str, cursor, open.fenceChar, open.fenceLen);
          if (afterClose !== null) {
            spans.push({ start: fenceStart, end: afterClose, kind: "fenced", closed: true });
            i = afterClose;
            atLineStart = true;
            closed = true;
            break;
          }
          const nl = findLineEnd(str, cursor);
          cursor = nl < str.length ? nl + 1 : str.length;
        }
        if (!closed) {
          spans.push({ start: fenceStart, end: str.length, kind: "fenced", closed: false });
          return spans;
        }
        continue;
      }
    }

    const ch = str[i];
    if (ch === "\n") {
      i += 1;
      atLineStart = true;
      continue;
    }

    atLineStart = false;

    if (ch === "`") {
      const openLen = countRun(str, i, "`");
      let search = i + openLen;
      let matchedEnd = -1;
      while (search < str.length) {
        const nextTick = str.indexOf("`", search);
        if (nextTick === -1) break;
        // Stop inline search if a fenced block opens on an intervening line start.
        let nl = str.indexOf("\n", search);
        let hitFence = false;
        while (nl !== -1 && nl < nextTick) {
          if (tryReadOpeningFence(str, nl + 1)) {
            hitFence = true;
            break;
          }
          nl = str.indexOf("\n", nl + 1);
        }
        if (hitFence) break;
        const closeLen = countRun(str, nextTick, "`");
        if (closeLen === openLen) {
          matchedEnd = nextTick + closeLen;
          break;
        }
        search = nextTick + closeLen;
      }
      if (matchedEnd !== -1) {
        spans.push({ start: i, end: matchedEnd, kind: "inline", closed: true });
        i = matchedEnd;
        atLineStart = i > 0 && str[i - 1] === "\n";
        continue;
      }
      i += openLen;
      continue;
    }

    i += 1;
  }

  return spans;
}

export function findCodeRanges(rawText) {
  return scanCodeSpans(rawText).map((s) => [s.start, s.end]);
}

export function mapOutsideCode(rawText, transformFn, precomputedSpans = null) {
  const str = String(rawText ?? "");
  if (!str || typeof transformFn !== "function") return str;
  const spans = Array.isArray(precomputedSpans) ? precomputedSpans : scanCodeSpans(str);
  if (spans.length === 0) return String(transformFn(str, 0) ?? "");

  const parts = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) {
      parts.push(String(transformFn(str.slice(cursor, span.start), cursor) ?? ""));
    }
    parts.push(str.slice(span.start, span.end));
    cursor = span.end;
  }
  if (cursor < str.length) {
    parts.push(String(transformFn(str.slice(cursor), cursor) ?? ""));
  }
  return parts.join("");
}

export function splitOutsideCode(rawText, delimiter = "|||") {
  const str = String(rawText ?? "");
  const delim = String(delimiter ?? "");
  if (!delim) return [str];
  if (!str) return [""];

  const spans = scanCodeSpans(str);
  const out = [];
  let segStart = 0;
  let searchPos = 0;
  let spanIdx = 0;

  while (searchPos <= str.length - delim.length) {
    const hit = str.indexOf(delim, searchPos);
    if (hit === -1) break;
    const hitEnd = hit + delim.length;

    while (spanIdx < spans.length && spans[spanIdx].end <= hit) {
      spanIdx += 1;
    }
    const activeSpan = spanIdx < spans.length ? spans[spanIdx] : null;
    if (activeSpan && activeSpan.start < hitEnd && activeSpan.end > hit) {
      searchPos = Math.max(hit + 1, activeSpan.end);
      continue;
    }

    out.push(str.slice(segStart, hit));
    segStart = hitEnd;
    searchPos = hitEnd;
  }

  out.push(str.slice(segStart));
  return out;
}

function isAsciiAlphaNumOrHyphen(code) {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 45 ||
    code === 95
  );
}

/**
 * Scan non-code regions for colon-bearing control tags `<tagName:payload>` (and optional
 * self-contained `<tagName>` / `</tagName>` when `allowBare` is true).
 * Returns `{ tags, strippedText }` without using regular expressions.
 */
export function extractAngleTagsOutsideCode(rawText, tagNames, { allowBare = false, strip = true } = {}) {
  const str = String(rawText ?? "");
  const allowed = new Set(
    (Array.isArray(tagNames) ? tagNames : [...(tagNames || [])])
      .map((n) => String(n || "").trim().toLowerCase())
      .filter(Boolean),
  );
  if (!str || allowed.size === 0) return { tags: [], strippedText: str };

  const spans = scanCodeSpans(str);
  const tags = [];

  const scanSegment = (segment, baseOffset) => {
    const kept = [];
    let cursor = 0;
    let i = 0;
    while (i < segment.length) {
      if (segment[i] !== "<") {
        i += 1;
        continue;
      }
      let p = i + 1;
      let closing = false;
      if (allowBare && p < segment.length && segment[p] === "/") {
        closing = true;
        p += 1;
      }
      const nameStart = p;
      while (p < segment.length && isAsciiAlphaNumOrHyphen(segment.charCodeAt(p))) {
        p += 1;
      }
      const rawName = segment.slice(nameStart, p).toLowerCase();
      if (!rawName || !allowed.has(rawName) || p >= segment.length) {
        i += 1;
        continue;
      }
      const sep = segment[p];
      if (!closing && sep === ":") {
        const payloadStart = p + 1;
        const closeGt = segment.indexOf(">", payloadStart);
        if (closeGt === -1) {
          i += 1;
          continue;
        }
        const payload = segment.slice(payloadStart, closeGt);
        // Reject multiline HTML-like drift unless explicitly single-line control payload
        if (payload.includes("\n") && rawName !== "think") {
          i += 1;
          continue;
        }
        const raw = segment.slice(i, closeGt + 1);
        tags.push({
          name: rawName,
          payload,
          closing: false,
          hasPayload: true,
          raw,
          start: baseOffset + i,
          end: baseOffset + closeGt + 1,
        });
        if (strip) {
          if (i > cursor) kept.push(segment.slice(cursor, i));
          cursor = closeGt + 1;
        }
        i = closeGt + 1;
        continue;
      }
      if (allowBare) {
        let q = skipSpacesAndTabs(segment, p, segment.length);
        if (!closing && q < segment.length && segment[q] === "/") q += 1;
        if (q < segment.length && segment[q] === ">") {
          const raw = segment.slice(i, q + 1);
          tags.push({
            name: rawName,
            payload: "",
            closing,
            hasPayload: false,
            raw,
            start: baseOffset + i,
            end: baseOffset + q + 1,
          });
          if (strip) {
            if (i > cursor) kept.push(segment.slice(cursor, i));
            cursor = q + 1;
          }
          i = q + 1;
          continue;
        }
      }
      i += 1;
    }
    if (!strip) return segment;
    if (cursor < segment.length) kept.push(segment.slice(cursor));
    return kept.join("");
  };

  const strippedText = mapOutsideCode(str, scanSegment, spans);
  return { tags, strippedText };
}

/**
 * Extract `<tagName>inner</tagName>` blocks where BOTH opening and closing tags lie outside code spans.
 */
export function extractPairedBlocksOutsideCode(rawText, tagName, { strip = true } = {}) {
  const str = String(rawText ?? "");
  const target = String(tagName || "").trim().toLowerCase();
  if (!str || !target) return { blocks: [], strippedText: str };

  const spans = scanCodeSpans(str);
  const { tags } = extractAngleTagsOutsideCode(str, [target], { allowBare: true, strip: false });
  const bareTags = tags.filter((t) => !t.hasPayload);
  if (bareTags.length === 0) return { blocks: [], strippedText: str };

  const removals = [];
  const blocks = [];
  let openTag = null;
  for (const t of bareTags) {
    if (!t.closing) {
      if (!openTag) openTag = t;
    } else if (openTag) {
      const innerRaw = str.slice(openTag.end, t.start);
      blocks.push({
        name: target,
        content: innerRaw,
        start: openTag.start,
        end: t.end,
      });
      if (strip) removals.push([openTag.start, t.end]);
      openTag = null;
    } else if (strip) {
      removals.push([t.start, t.end]);
    }
  }
  if (openTag && strip) {
    removals.push([openTag.start, openTag.end]);
  }

  if (!strip || removals.length === 0) {
    return { blocks, strippedText: str };
  }

  const pieces = [];
  let pos = 0;
  for (const [rStart, rEnd] of removals) {
    if (rStart > pos) pieces.push(str.slice(pos, rStart));
    pos = rEnd;
  }
  if (pos < str.length) pieces.push(str.slice(pos));
  void spans;
  return { blocks, strippedText: pieces.join("") };
}
