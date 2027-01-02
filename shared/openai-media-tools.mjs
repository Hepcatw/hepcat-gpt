// OpenAI native media tools for Hepcat GPT:
// 1. generate_image: gpt-image-2.6-sunburst / gpt-image-2.6-flare (text-to-image + reference-image editing)
// 2. send_voice_message: gpt-4o-mini-tts (steerable voice + instructions -> mp3 -> QQ PTT voice)

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const MEDIA_OUT_DIR = path.join(os.tmpdir(), "hepcat-gpt-media");
const MEDIA_TTL_MS = 30 * 60 * 1000;
const DEFAULT_IMAGE_MODEL = "gpt-image-2.6-sunburst";
const FAST_IMAGE_MODEL = "gpt-image-2.6-flare";
const DEFAULT_TTS_MODEL = "gpt-4o-mini-tts";
const VALID_TTS_VOICES = new Set([
  "alloy", "ash", "ballad", "coral", "echo", "fable",
  "nova", "onyx", "sage", "shimmer", "verse", "marin", "cedar",
]);
const VALID_IMAGE_QUALITIES = new Set(["low", "medium", "high", "auto"]);
const VALID_IMAGE_SIZES = new Set(["1024x1024", "1536x1024", "1024x1536", "auto"]);

export const OPENAI_CHAT_FUNCTION_TOOLS = [
  {
    type: "function",
    name: "generate_image",
    strict: false,
    description:
      "Generate a new image or edit/remix reference image(s) from the current message or quoted message, then queue it to be sent to QQ. Use when the user asks to draw, generate, photoshop, edit an image, or make a meme.",
    parameters: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description:
            "Detailed visual description of the image to generate, or clear editing instructions when modifying reference image(s).",
        },
        use_reference_images: {
          type: "boolean",
          description:
            "Set true ONLY when explicitly editing or remixing image(s) attached in the current turn or quoted message. Leave false or omit for pure text-to-image generation.",
        },
        quality: {
          type: "string",
          enum: ["low", "medium", "high"],
          description: "Image quality: low for quick meme/draft, medium (default) for balanced quality, high for detailed artwork.",
        },
        size: {
          type: "string",
          enum: ["1024x1024", "1536x1024", "1024x1536", "auto"],
          description: "Output aspect ratio / resolution. Default auto.",
        },
        fast: {
          type: "boolean",
          description: "Set true to use faster flare model for quick drafts/memes; false (default) uses flagship sunburst model.",
        },
      },
      required: ["prompt"],
    },
  },
  {
    type: "function",
    name: "send_voice_message",
    strict: false,
    description:
      "Synthesize a spoken QQ voice message (PTT audio bubble) with controllable tone, emotion, accent, and style, then queue it to send to QQ. Use when the user asks you to speak, send a voice note, voice-act, or do audio comedy.",
    parameters: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description:
            "Pure spoken script to read aloud (Chinese/English/etc.). Must NOT contain tags like <reply:...>, <sticker:...>, |||, emojis, or stage directions in parentheses.",
        },
        instructions: {
          type: "string",
          description:
            "Delivery style / emotion / tone / pace instructions (e.g., '播音腔一本正经地播报', '气急败坏语速偏快地吐槽', '温柔慢速轻声细语', '阴阳怪气拉长音调').",
        },
        voice: {
          type: "string",
          enum: ["alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse", "marin", "cedar"],
          description: "Voice timbre. Default 'ash' (natural expressive male) or choose 'coral'/'nova'/'shimmer' for female, 'onyx'/'echo' for deep male.",
        },
      },
      required: ["text"],
    },
  },
];

function pruneOldMediaFiles() {
  try {
    if (!fs.existsSync(MEDIA_OUT_DIR)) return;
    const now = Date.now();
    for (const name of fs.readdirSync(MEDIA_OUT_DIR)) {
      const full = path.join(MEDIA_OUT_DIR, name);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && now - st.mtimeMs > MEDIA_TTL_MS) {
          fs.unlinkSync(full);
        }
      } catch {}
    }
  } catch {}
}

function guessMime(filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return "image/jpeg";
}

function normalizeImageUsage(rawUsage, model) {
  if (!rawUsage || typeof rawUsage !== "object") {
    // Fallback rough estimate for a standard medium 1024x1024 image (~500 output image tokens)
    return {
      model,
      source: "image_gen",
      inputTokens: 100,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      outputTokens: 500,
      thoughtTokens: 0,
      totalTokens: 600,
      estimated: true,
    };
  }
  const textIn = Math.max(0, Math.round(Number(rawUsage.input_tokens_details?.text_tokens ?? 0) || 0));
  const imageIn = Math.max(0, Math.round(Number(rawUsage.input_tokens_details?.image_tokens ?? 0) || 0));
  const rawIn = Math.max(0, Math.round(Number(rawUsage.input_tokens ?? 0) || (textIn + imageIn)));
  // Preserve the existing price estimate separately from the actual API count.
  const weightedInput = imageIn > 0
    ? Math.round(Math.max(0, rawIn - imageIn) + imageIn * 1.6)
    : rawIn;
  const outputTokens = Math.max(0, Math.round(Number(rawUsage.output_tokens ?? 0) || 0));
  const totalTokens = Math.max(1, Math.round(Number(rawUsage.total_tokens ?? 0) || (rawIn + outputTokens)));
  return {
    model,
    source: "image_gen",
    inputTokens: rawIn,
    costInputTokens: weightedInput,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    outputTokens,
    thoughtTokens: 0,
    totalTokens,
    estimated: false,
  };
}

export async function generateOpenAiImage({
  baseUrl,
  apiKey,
  prompt,
  referenceImages = [],
  useReferenceImages = undefined,
  quality = "medium",
  size = "auto",
  fast = false,
  signal,
} = {}) {
  const cleanPrompt = String(prompt || "").trim();
  if (!cleanPrompt) throw new Error("画图提示词不能为空");
  const model = fast ? FAST_IMAGE_MODEL : DEFAULT_IMAGE_MODEL;
  const q = VALID_IMAGE_QUALITIES.has(String(quality || "").toLowerCase())
    ? String(quality).toLowerCase()
    : "medium";
  const sz = VALID_IMAGE_SIZES.has(String(size || "").toLowerCase())
    ? String(size).toLowerCase()
    : "auto";

  const validRefs = (Array.isArray(referenceImages) ? referenceImages : [])
    .filter((p) => {
      try {
        return Boolean(p && fs.existsSync(p) && fs.statSync(p).isFile() && fs.statSync(p).size > 0);
      } catch {
        return false;
      }
    })
    .slice(0, 3);

  if (useReferenceImages !== undefined && useReferenceImages !== null && typeof useReferenceImages !== "boolean") {
    throw new Error("use_reference_images 必须为布尔值 true 或 false");
  }
  if (useReferenceImages === true && validRefs.length === 0) {
    throw new Error("当前消息或引用消息中没有可用的参考图片，无法执行改图（use_reference_images=true）");
  }
  const shouldEdit = validRefs.length > 0 && useReferenceImages === true;

  let res;
  if (shouldEdit) {
    const form = new FormData();
    form.append("model", model);
    form.append("prompt", cleanPrompt);
    if (sz !== "auto") form.append("size", sz);
    if (q !== "auto") form.append("quality", q);
    const fieldName = validRefs.length > 1 ? "image[]" : "image";
    for (let i = 0; i < validRefs.length; i++) {
      const rp = validRefs[i];
      const buf = await fs.promises.readFile(rp);
      const mime = guessMime(rp);
      const ext = path.extname(rp) || ".png";
      form.append(fieldName, new Blob([buf], { type: mime }), `ref-${i}${ext}`);
    }
    res = await fetch(`${baseUrl}/images/edits`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal,
    });
  } else {
    const body = {
      model,
      prompt: cleanPrompt,
      n: 1,
    };
    if (sz !== "auto") body.size = sz;
    if (q !== "auto") body.quality = q;
    res = await fetch(`${baseUrl}/images/generations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal,
    });
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`OpenAI Image API HTTP ${res.status}: ${errText.slice(0, 320)}`);
  }

  const data = await res.json();
  const first = Array.isArray(data?.data) ? data.data[0] : null;
  if (!first) {
    throw new Error("OpenAI Image API 未返回图片数据");
  }

  let imgBuf;
  if (first.b64_json) {
    imgBuf = Buffer.from(first.b64_json, "base64");
  } else if (first.url) {
    const dl = await fetch(first.url, { signal });
    if (!dl.ok) throw new Error(`下载生成图片失败 HTTP ${dl.status}`);
    imgBuf = Buffer.from(await dl.arrayBuffer());
  } else {
    throw new Error("OpenAI Image API 返回格式异常（无 b64_json/url）");
  }

  pruneOldMediaFiles();
  fs.mkdirSync(MEDIA_OUT_DIR, { recursive: true });
  const filePath = path.join(MEDIA_OUT_DIR, `img-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.png`);
  await fs.promises.writeFile(filePath, imgBuf);

  return {
    filePath,
    model,
    edited: shouldEdit,
    refCount: shouldEdit ? validRefs.length : 0,
    bytes: imgBuf.length,
    usage: normalizeImageUsage(data?.usage, model),
  };
}

export async function synthesizeOpenAiSpeech({
  baseUrl,
  apiKey,
  text,
  voice = "ash",
  instructions = "",
  signal,
} = {}) {
  const cleanText = String(text || "")
    .replace(/<reply:[^>]+>/gi, "")
    .replace(/<sticker:[^>]+>/gi, "")
    .replace(/<react:[^>]+>/gi, "")
    .replace(/<mem:[^>]+>/gi, "")
    .replace(/\|\|\|/g, "，")
    .trim();
  if (!cleanText) throw new Error("语音台词不能为空");
  const clippedText = cleanText.length > 600 ? cleanText.slice(0, 600) : cleanText;
  const chosenVoice = VALID_TTS_VOICES.has(String(voice || "").trim().toLowerCase())
    ? String(voice).trim().toLowerCase()
    : "ash";
  const cleanInstructions = String(instructions || "").trim().slice(0, 300);

  let usedModel = DEFAULT_TTS_MODEL;
  let usedVoice = chosenVoice;
  let payload = {
    model: usedModel,
    voice: usedVoice,
    input: clippedText,
    response_format: "mp3",
    ...(cleanInstructions ? { instructions: cleanInstructions } : {}),
  };

  let res = await fetch(`${baseUrl}/audio/speech`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
    signal,
  });

  // Graceful fallback to tts-1 if gpt-4o-mini-tts is ever retired or rejects a voice
  if (!res.ok && (res.status === 404 || res.status === 400)) {
    const legacyVoice = ["alloy", "echo", "fable", "onyx", "nova", "shimmer"].includes(chosenVoice)
      ? chosenVoice
      : "echo";
    usedModel = "tts-1";
    usedVoice = legacyVoice;
    res = await fetch(`${baseUrl}/audio/speech`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: usedModel,
        voice: usedVoice,
        input: clippedText,
        response_format: "mp3",
      }),
      signal,
    });
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`OpenAI TTS API HTTP ${res.status}: ${errText.slice(0, 320)}`);
  }

  const audioBuf = Buffer.from(await res.arrayBuffer());
  if (audioBuf.length < 128) {
    throw new Error("OpenAI TTS 返回音频为空");
  }

  pruneOldMediaFiles();
  fs.mkdirSync(MEDIA_OUT_DIR, { recursive: true });
  const filePath = path.join(MEDIA_OUT_DIR, `tts-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.mp3`);
  await fs.promises.writeFile(filePath, audioBuf);

  // Estimate token usage for billing ledger:
  // - gpt-4o-mini-tts: ~$0.60/1M text input + ~$12/1M audio output (~50 audio tokens/sec; mp3 ~16KB/sec at 128kbps)
  // - tts-1: $15/1M input characters
  const estDurationSec = Math.max(1, audioBuf.length / 16_000);
  const usage = usedModel === "tts-1"
    ? {
        model: usedModel,
        source: "tts",
        inputTokens: clippedText.length,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        outputTokens: 0,
        thoughtTokens: 0,
        totalTokens: Math.max(1, clippedText.length),
        estimated: true,
      }
    : {
        model: usedModel,
        source: "tts",
        inputTokens: Math.max(1, Math.round((clippedText.length + cleanInstructions.length) * 1.5)),
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        outputTokens: Math.max(25, Math.round(estDurationSec * 50)),
        thoughtTokens: 0,
        totalTokens: Math.max(30, Math.round((clippedText.length + cleanInstructions.length) * 1.5) + Math.round(estDurationSec * 50)),
        estimated: true,
      };

  return {
    filePath,
    model: usedModel,
    voice: usedVoice,
    text: clippedText,
    instructions: cleanInstructions,
    bytes: audioBuf.length,
    usage,
  };
}
