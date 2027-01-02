// Zero-main-LLM-token utilities:
// 1. Free Open-Meteo weather forecast (no API key needed)
// 2. Deterministic no-op stubs for retired NLP thinking-tier / owner-tool heuristics (Round 30 A3)

const WEATHER_CODE_ZH = {
  0: "晴朗 ☀️",
  1: "大部晴朗 🌤️",
  2: "多云 ⛅",
  3: "阴天 ☁️",
  45: "有雾 🌫️",
  48: "冻雾 🌫️",
  51: "毛毛雨 🌦️",
  53: "小雨 🌦️",
  55: "中雨 🌧️",
  61: "小雨 🌧️",
  63: "中雨 🌧️",
  65: "大雨 🌧️",
  71: "小雪 ❄️",
  73: "中雪 ❄️",
  75: "大雪 ❄️",
  80: "阵雨 🌦️",
  81: "中阵雨 🌧️",
  82: "强阵雨 ⛈️",
  95: "雷阵雨 ⛈️",
  96: "雷阵雨伴冰雹 ⛈️",
  99: "强雷暴 ⛈️",
};

const cityGeoCache = new Map();
const MAX_CITY_GEO_CACHE = 200;

export async function fetchOpenMeteoWeather(cityName = "北京") {
  const city = String(cityName || "北京").trim() || "北京";
  let geo = cityGeoCache.get(city);
  if (!geo) {
    const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=zh&format=json`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    try {
      const res = await fetch(geoUrl, { signal: ctrl.signal });
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        throw new Error(`Geocoding HTTP ${res.status}`);
      }
      const data = await res.json();
      const first = data?.results?.[0];
      if (!first) throw new Error(`找不到城市：${city}`);
      geo = {
        name: first.name || city,
        admin: first.admin1 || "",
        lat: first.latitude,
        lon: first.longitude,
      };
      if (cityGeoCache.size >= MAX_CITY_GEO_CACHE) {
        const oldestKey = cityGeoCache.keys().next().value;
        if (oldestKey !== undefined) cityGeoCache.delete(oldestKey);
      }
      cityGeoCache.set(city, geo);
    } finally {
      clearTimeout(timer);
    }
  }

  const wUrl = `https://api.open-meteo.com/v1/forecast?latitude=${geo.lat}&longitude=${geo.lon}&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=Asia%2FShanghai&forecast_days=1`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetch(wUrl, { signal: ctrl.signal });
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`Weather HTTP ${res.status}`);
    }
    const w = await res.json();
    const cur = w?.current || {};
    const daily = w?.daily || {};
    const curDesc = WEATHER_CODE_ZH[cur.weather_code] || "多云";
    const dayDesc = WEATHER_CODE_ZH[daily.weather_code?.[0]] || curDesc;
    const parseTemp = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v));
    const nMin = parseTemp(daily.temperature_2m_min?.[0] ?? cur.temperature_2m);
    const nMax = parseTemp(daily.temperature_2m_max?.[0] ?? cur.temperature_2m);
    const nNow = parseTemp(cur.temperature_2m ?? daily.temperature_2m_max?.[0]);
    if (!Number.isFinite(nMin) || !Number.isFinite(nMax) || !Number.isFinite(nNow)) {
      throw new Error(`天气接口返回温度数据异常（${geo.name}）`);
    }
    const tMin = Math.round(nMin);
    const tMax = Math.round(nMax);
    const tNow = Math.round(nNow);
    const rawRain = Number(daily.precipitation_probability_max?.[0]);
    const rainProb = Number.isFinite(rawRain) ? Math.max(0, Math.min(100, Math.round(rawRain))) : 0;

    const tip = rainProb >= 50
      ? "今天可能会下雨，出门记得带伞。"
      : tMax >= 32
        ? "气温较高，注意多喝水防晒。"
        : tMin <= 5
          ? "气温较低，注意添衣保暖。"
          : "天气不错，体感比较舒适。";

    return {
      ok: true,
      city: geo.name,
      summary: `${geo.name}今日天气：${dayDesc}，${tMin}~${tMax}°C（当前 ${tNow}°C），降水概率 ${rainProb}%。${tip}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

const VALID_DETERMINISTIC_TIERS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);

export function detectExplicitTierDirective(_text = "") {
  return null;
}

export async function classifyThinkingTier(
  {
    isWorkMode = false,
  } = {},
  cfg = {},
) {
  const configured = String(
    (cfg?.agentBackend === "openai" ? cfg?.openaiReasoningEffort : cfg?.thinkingLevel) || "",
  ).trim().toLowerCase();
  const defaultTier = VALID_DETERMINISTIC_TIERS.has(configured)
    ? configured
    : (isWorkMode ? "medium" : "low");
  return {
    tier: defaultTier,
    source: "deterministic",
    reason: "fixed_default",
    elapsedMs: 0,
  };
}

export function needsOwnerCodingTools(_opts = {}) {
  return false;
}
