// Shared model search paths and WordPiece tokenizer for the local debouncer-small ONNX model.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const pluginModelsDir = fileURLToPath(new URL("../models/", import.meta.url));
export const sharedModelsRoot = (
  process.env.HEPCAT_SHARED_MODELS_DIR || path.join(os.homedir(), ".hepcat-bot", "shared-models")
).trim();

export function resolveDebouncerModelInfo() {
  const candidates = [
    { dir: path.join(sharedModelsRoot, "debouncer-small"), file: "model.onnx", name: "debouncer-small" },
    { dir: path.join(pluginModelsDir, "debouncer-small"), file: "model.onnx", name: "debouncer-small" },
    { dir: path.join(os.homedir(), ".dsh", "profiles", "web", "node_modules", "dsh-aurabot-qq", "data", "models", "debouncer-small"), file: "model.onnx", name: "debouncer-small" },
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c.dir, c.file)) && fs.existsSync(path.join(c.dir, "vocab.txt"))) {
      return c;
    }
  }
  return null;
}

export function buildWordPieceTokenizer(vocabPath) {
  const vocab = new Map();
  fs.readFileSync(vocabPath, "utf8").split(/\r?\n/).forEach((w, i) => {
    if (w || i === 0) vocab.set(w, i);
  });
  const cls = vocab.get("[CLS]") ?? 101;
  const sep = vocab.get("[SEP]") ?? 102;
  const unk = vocab.get("[UNK]") ?? 100;
  const splitCJK = /[\u4e00-\u9fff]/;

  function sliceCodePoints(str, maxPoints) {
    const s = String(str ?? "");
    if (s.length <= maxPoints) return s;
    let count = 0;
    let i = 0;
    while (i < s.length && count < maxPoints) {
      const cp = s.codePointAt(i);
      i += cp > 0xffff ? 2 : 1;
      count += 1;
    }
    return s.slice(0, i);
  }

  function clean(s) {
    const text = sliceCodePoints(s, 8192).normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    let out = "";
    for (const ch of text) {
      const c = ch.toLowerCase();
      if (/\s/.test(c)) out += " ";
      else if (splitCJK.test(c) || !/[\p{L}\p{N}]/u.test(c)) out += " " + c + " ";
      else out += c;
    }
    return out.trim().split(/\s+/).filter(Boolean);
  }

  function pieces(tok) {
    if (vocab.has(tok)) return [vocab.get(tok)];
    const chars = Array.from(tok);
    if (chars.length > 100) return [unk];
    const out = [];
    for (let start = 0; start < chars.length;) {
      let end = chars.length;
      while (end > start) {
        const id = vocab.get((start ? "##" : "") + chars.slice(start, end).join(""));
        if (id != null) {
          out.push(id);
          break;
        }
        end -= 1;
      }
      if (end === start) return [unk];
      start = end;
    }
    return out;
  }

  return function encode(text, maxLen = 64) {
    const ids = [cls];
    for (const tok of clean(text)) {
      for (const id of pieces(tok)) {
        ids.push(id);
        if (ids.length >= maxLen - 1) break;
      }
      if (ids.length >= maxLen - 1) break;
    }
    ids.push(sep);
    return ids;
  };
}
