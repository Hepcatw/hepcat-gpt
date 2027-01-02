import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);

test("C2: smart-debounce delegates all ordinary text to injected ONNX scorer without language-rule bypasses", async () => {
  const {
    evaluateSmartDebounceDelay,
    SMART_DEBOUNCE_THRESHOLD,
  } = await import("../shared/smart-debounce.mjs");

  assert.equal(SMART_DEBOUNCE_THRESHOLD, 0.8);

  const sampleBatches = [
    ["就是"],
    ["对了"],
    ["我的"],
    ["好的"],
    ["可以"],
    ["我", "今", "天"],
    ["明天晚上七点在东门集合出发"],
  ];

  // 1. All diverse utterances receiving identical complete score (0.91) execute the exact same base delay
  for (const texts of sampleBatches) {
    let calls = 0;
    const res = await evaluateSmartDebounceDelay({
      texts,
      latestText: texts.at(-1),
      baseDelayMs: 5000,
      incompleteDelayMs: 15000,
      maxWaitMs: 50000,
      firstAtMs: 1000,
      nowMs: 1000,
      scoreFn: async (combined) => {
        calls += 1;
        assert.ok(combined.length > 0);
        return 0.91;
      },
    });
    assert.equal(calls, 1, `must score batch once without tail re-scoring or lead-in skip: ${texts.join("/")}`);
    assert.equal(res.delayMs, 5000);
    assert.equal(res.reason, "complete(score=0.91)");
    assert.equal(res.score, 0.91);
  }

  // 2. All diverse utterances receiving identical incomplete score (0.35) execute the exact same extended delay
  for (const texts of sampleBatches) {
    let calls = 0;
    const res = await evaluateSmartDebounceDelay({
      texts,
      latestText: texts.at(-1),
      baseDelayMs: 5000,
      incompleteDelayMs: 15000,
      maxWaitMs: 50000,
      firstAtMs: 1000,
      nowMs: 1000,
      scoreFn: async () => {
        calls += 1;
        return 0.35;
      },
    });
    assert.equal(calls, 1);
    assert.equal(res.delayMs, 15000);
    assert.equal(res.reason, "incomplete(score=0.35)");
    assert.equal(res.score, 0.35);
  }

  // 3. Structural gates: disabled, zero_delay, awaiting_caption, max_wait_reached, model_unavailable
  let untouchedCalls = 0;
  const neverCalled = async () => {
    untouchedCalls += 1;
    return 0.99;
  };

  const disabledRes = await evaluateSmartDebounceDelay({
    enabled: false,
    texts: ["对了"],
    baseDelayMs: 4000,
    incompleteDelayMs: 15000,
    maxWaitMs: 50000,
    firstAtMs: 1000,
    nowMs: 1000,
    scoreFn: neverCalled,
  });
  assert.equal(disabledRes.delayMs, 4000);
  assert.equal(disabledRes.reason, "disabled");

  const zeroRes = await evaluateSmartDebounceDelay({
    texts: ["测试"],
    baseDelayMs: 0,
    scoreFn: neverCalled,
  });
  assert.equal(zeroRes.delayMs, 0);
  assert.equal(zeroRes.reason, "zero_delay");

  const mediaRes = await evaluateSmartDebounceDelay({
    texts: ["[图片]"],
    latestText: "[图片]",
    hasMedia: true,
    baseDelayMs: 5000,
    incompleteDelayMs: 15000,
    maxWaitMs: 50000,
    firstAtMs: 1000,
    nowMs: 1000,
    scoreFn: neverCalled,
  });
  assert.equal(mediaRes.delayMs, 15000);
  assert.equal(mediaRes.reason, "awaiting_caption");

  const cappedRes = await evaluateSmartDebounceDelay({
    texts: ["还在输入"],
    baseDelayMs: 5000,
    incompleteDelayMs: 15000,
    maxWaitMs: 20000,
    firstAtMs: 1000,
    nowMs: 21000,
    scoreFn: neverCalled,
  });
  assert.equal(cappedRes.delayMs, 0);
  assert.equal(cappedRes.reason, "max_wait_reached");
  assert.equal(untouchedCalls, 0);

  const clampedRes = await evaluateSmartDebounceDelay({
    texts: ["半句话"],
    baseDelayMs: 5000,
    incompleteDelayMs: 15000,
    maxWaitMs: 20000,
    firstAtMs: 1000,
    nowMs: 16000,
    scoreFn: async () => 0.25,
  });
  assert.equal(clampedRes.delayMs, 5000, "clamped to remaining 5000ms cap");

  const fallbackNull = await evaluateSmartDebounceDelay({
    texts: ["对了"],
    baseDelayMs: 5000,
    incompleteDelayMs: 15000,
    maxWaitMs: 50000,
    firstAtMs: 1000,
    nowMs: 1000,
    scoreFn: async () => null,
  });
  assert.equal(fallbackNull.delayMs, 5000);
  assert.equal(fallbackNull.reason, "model_unavailable");

  const fallbackThrow = await evaluateSmartDebounceDelay({
    texts: ["就是"],
    baseDelayMs: 5000,
    incompleteDelayMs: 15000,
    maxWaitMs: 50000,
    firstAtMs: 1000,
    nowMs: 1000,
    scoreFn: async () => {
      throw new Error("onnx daemon down");
    },
  });
  assert.equal(fallbackThrow.delayMs, 5000);
  assert.equal(fallbackThrow.reason, "model_unavailable");
});

test("C1 & R22: chime-engine never auto-bans humans on '今日运势' and enforces pure structural gates", async () => {
  const {
    createGroupChimeEngine,
    isProfileMarkedAsOtherBot,
    isLowValueFillerText,
    isFollowUpDeadEndText,
  } = await import("../sidecars/gateway/lib/chime-engine.mjs");

  assert.equal(isProfileMarkedAsOtherBot({ is_automated: 0, relationship: "AI机器人" }), false);
  assert.equal(isProfileMarkedAsOtherBot({ is_automated: 1, relationship: "群友" }), true);
  assert.equal(isLowValueFillerText("好的"), false);
  assert.equal(isFollowUpDeadEndText("可以"), false);
  assert.equal(isLowValueFillerText("[图片]"), true);

  let now = 100_000;
  const profiles = new Map([
    ["20000011", { user_id: "20000011", is_automated: 0, relationship: "AI机器人" }],
    ["30000012", { user_id: "30000012", is_automated: 1, relationship: "" }],
  ]);
  const engine = createGroupChimeEngine({
    getSelfId: () => "10000001",
    getUserProfile: (uid) => profiles.get(String(uid)) || null,
    embedTextFn: null,
    nowFn: () => now,
    randomFn: () => 0.05,
  });

  const cfg = {
    ownerQQ: "10000002",
    botName: "测试助手",
    ignoredBotIds: ["30000010"],
    memoryOtherBotIds: ["30000011"],
    groupChimeInProbability: 50,
    groupChimeCooldownMin: 10,
    groupChimeMaxPerHour: 4,
  };
  const gid = "90000001";
  const humanA = "20000001";
  const humanB = "20000002";

  // R22: Human sends '今日运势：大凶' and '抽卡结果歪了' -> NEVER added to known other bots!
  engine.recordInboundGroupMessage(gid, {
    messageId: "m1",
    senderId: humanA,
    senderName: "测试群友甲",
    text: "今日运势：大凶，这也太惨了",
    cfg,
  });
  engine.recordInboundGroupMessage(gid, {
    messageId: "m2",
    senderId: humanB,
    senderName: "测试群友乙",
    text: "抽卡结果歪了，签到成功也没出货",
    cfg,
  });
  assert.equal(engine.isKnownOtherBot(humanA, cfg), false, "R22: human saying 今日运势 must not be flagged as bot");
  assert.equal(engine.isKnownOtherBot(humanB, cfg), false, "R22: human saying 抽卡结果 must not be flagged as bot");
  assert.equal(engine.isKnownOtherBot("20000011", cfg), false, "relationship text must not flag human as bot");
  assert.equal(engine.isKnownOtherBot("30000010", cfg), true);
  assert.equal(engine.isKnownOtherBot("30000011", cfg), true);
  assert.equal(engine.isKnownOtherBot("30000012", cfg), true);

  // Former false-positive words ("司马迁", "腿麻痹", "jb脚本", "可以") pass chime-in structural gate without AI/科技 topic hint
  const chimeRes = engine.evaluateChimeIn(
    gid,
    [{ senderId: humanA, text: "司马迁写史记坐太久腿都麻痹了，我刚写完jb脚本" }],
    cfg,
  );
  assert.equal(chimeRes.allow, true);
  assert.doesNotMatch(chimeRes.chimeHint, /AI\/科技/);

  // Follow-up structural gate: addressed recipient saying "可以" allowed within window; unaddressed speaker saying "为啥" rejected when embed disabled
  engine.recordBotGroupSpoke(gid, {
    isChimeIn: false,
    messageIds: ["b1"],
    replyText: "今晚八点半开始联调",
    addressedUserIds: [humanA],
    cfg,
  });
  now += 15_000;
  const okAddressed = await engine.evaluateFollowUpSemantic(gid, [{ senderId: humanA, text: "可以" }], cfg);
  assert.equal(okAddressed.allow, true);

  now += 40_000; // 55s > 45s fast window, still <= 120s follow-up window
  const bystanderCue = await engine.evaluateFollowUpSemantic(gid, [{ senderId: humanB, text: "为啥？怎么说？" }], cfg);
  assert.equal(bystanderCue.allow, false, "unaddressed speaker must not hijack follow-up via cue words");

  const stillAddressed = await engine.evaluateFollowUpSemantic(gid, [{ senderId: humanA, text: "好的" }], cfg);
  assert.equal(stillAddressed.allow, true);

  now += 100_000; // > 120s window
  const expired = await engine.evaluateFollowUpSemantic(gid, [{ senderId: humanA, text: "还在吗" }], cfg);
  assert.equal(expired.allow, false);
  assert.equal(expired.reason, "follow_up_window_expired");
});

test("C3.2, C3.3 & C3.4 (R31 / R32): sticker summary image collection, non-overlapping sticker match, and strict image edit flag", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "track2-media-v5-"));
  Object.assign(process.env, {
    HEPCAT_DATA_DIR: dir,
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: dir,
    HEPCAT_ML_DAEMON: "0",
  });
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });

  // R31: onebot.mjs collects sticker images even when descriptive summary ("[收藏表情]") is present
  const onebot = await import("../shared/onebot.mjs");
  const guid = "{A1B2C3D4-E5F6-4321-AB90-1234567890AB}.gif";
  const segParsed = onebot.extractEventTextAndMentions({
    message: [{ type: "image", data: { file: guid, sub_type: 1, summary: "[收藏表情]" } }],
  }, "10000001");
  assert.equal(segParsed.images.length, 1);
  assert.equal(segParsed.images[0].file, guid);
  assert.equal(segParsed.images[0].summary, "[收藏表情]");

  const cqParsed = onebot.extractEventTextAndMentions({
    raw_message: `[CQ:image,file=${guid},sub_type=1,summary=&#91;收藏表情&#93;]`,
  }, "10000001");
  assert.equal(cqParsed.images.length, 1);
  assert.equal(cqParsed.images[0].file, guid);
  assert.equal(cqParsed.images[0].summary, "[收藏表情]");

  // C3.3: stickers.mjs never matches negated/single-char overlap ("一点都不开心" -> null) and never bypasses probability via text keywords
  const stickers = await import("../shared/stickers.mjs");
  assert.equal(stickers.preserveReplyStickers([{ text: "发个gif表情包看看" }]), false);
  assert.equal(stickers.preserveReplyStickers([{ text: "来张动图" }]), false);
  assert.equal(stickers.preserveReplyStickers([{ text: "[动画表情]" }]), true);

  if (typeof stickers.addStickerFromBuffer === "function") {
    await stickers.addStickerFromBuffer(TINY_PNG, {
      name: "开心欢呼",
      description: "开心欢呼",
      category: "开心",
      tags: ["开心", "高兴"],
      skipSizeCheck: true,
    });
    const png2 = Buffer.concat([TINY_PNG, Buffer.from([0])]);
    await stickers.addStickerFromBuffer(png2, {
      name: "委屈叹气",
      description: "委屈叹气",
      category: "委屈",
      tags: ["委屈", "难过"],
      skipSizeCheck: true,
    });
    const candidates = stickers.pickStickerCandidatesForPrompt({
      queryText: "我今天一点都不开心",
      limit: 8,
    });
    assert.equal(candidates.length, 2);
    const exactById = stickers.pickStickerByTag(candidates[0].id);
    assert.ok(exactById, "exact candidate ID must resolve");
  }
  assert.equal(stickers.pickStickerByTag("一点都不开心"), null, "negated multi-char phrase must not match 开心");

  // C3.4 & R32 (GPT repo only): strict boolean useReferenceImages === true matrix
  const mediaToolsPath = path.join(REPO_ROOT, "shared", "openai-media-tools.mjs");
  if (fs.existsSync(mediaToolsPath)) {
    const { generateOpenAiImage } = await import("../shared/openai-media-tools.mjs");
    const refImg = path.join(dir, "ref.png");
    fs.writeFileSync(refImg, TINY_PNG);

    const endpoints = [];
    t.mock.method(globalThis, "fetch", async (url) => {
      endpoints.push(new URL(String(url)).pathname);
      return Response.json({
        data: [{ b64_json: TINY_PNG.toString("base64") }],
        usage: { input_tokens: 20, output_tokens: 100, total_tokens: 120 },
      });
    });

    // Row 1 (R32): omitted useReferenceImages + valid ref -> /images/generations
    const r1 = await generateOpenAiImage({
      baseUrl: "https://api.openai.invalid/v1",
      apiKey: "sk-test",
      prompt: "画一只戴墨镜的橘猫",
      referenceImages: [refImg],
    });
    assert.equal(r1.edited, false);
    assert.equal(endpoints.at(-1), "/v1/images/generations");

    // Row 2: useReferenceImages = false + valid ref -> /images/generations
    const r2 = await generateOpenAiImage({
      baseUrl: "https://api.openai.invalid/v1",
      apiKey: "sk-test",
      prompt: "画一只戴墨镜的橘猫",
      referenceImages: [refImg],
      useReferenceImages: false,
    });
    assert.equal(r2.edited, false);
    assert.equal(endpoints.at(-1), "/v1/images/generations");

    // Row 3: useReferenceImages = true + valid ref -> /images/edits
    const r3 = await generateOpenAiImage({
      baseUrl: "https://api.openai.invalid/v1",
      apiKey: "sk-test",
      prompt: "给这只猫加上生日帽",
      referenceImages: [refImg],
      useReferenceImages: true,
    });
    assert.equal(r3.edited, true);
    assert.equal(endpoints.at(-1), "/v1/images/edits");

    // Row 4: useReferenceImages = "false" (non-boolean string) + valid ref -> rejected, never /images/edits
    const beforeInvalidType = endpoints.length;
    await assert.rejects(
      generateOpenAiImage({
        baseUrl: "https://api.openai.invalid/v1",
        apiKey: "sk-test",
        prompt: "测试错误参数类型",
        referenceImages: [refImg],
        useReferenceImages: "false",
      }),
      /布尔值/,
    );
    assert.equal(endpoints.length, beforeInvalidType);

    // Row 5: useReferenceImages = true + NO valid ref -> explicit missing reference error, 0 network calls
    await assert.rejects(
      generateOpenAiImage({
        baseUrl: "https://api.openai.invalid/v1",
        apiKey: "sk-test",
        prompt: "把原图背景换成海滩",
        referenceImages: [],
        useReferenceImages: true,
      }),
      /没有可用的参考图片/,
    );
    assert.equal(endpoints.length, beforeInvalidType);
  }
});
