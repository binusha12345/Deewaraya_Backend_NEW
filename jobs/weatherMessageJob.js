// Posts weather warnings into boat chats. It reads the weather the driver/owner already checked
// (WeatherLog) and uses the same "not safe" threshold as weatherController (wind >= 20 kts).
const WeatherLog = require("../models/WeatherLog");
const Message = require("../models/Message");
const { postSystemMessage } = require("../services/messageService");

const WIND_LIMIT_KTS = 20;
const CHECK_EVERY_MS = 15 * 60 * 1000;
const LOOKBACK_MS = 20 * 60 * 1000;
const REPEAT_AFTER_MS = 6 * 60 * 60 * 1000; // one warning per boat per 6 hours

const weatherWarningText = (log) => {
  const w = log.weather || {};
  const where = log.location?.placeName ? ` near ${log.location.placeName}` : "";
  return `⚠️ Weather warning${where}: wind ${w.windSpeedKts} kts${w.windDirection ? ` from ${w.windDirection}` : ""}${w.estimatedWaveHeight ? `, waves about ${w.estimatedWaveHeight} m` : ""}. Not safe for fishing — return to harbour if you are at sea.`;
};

const checkOnce = async () => {
  const since = new Date(Date.now() - LOOKBACK_MS);
  const logs = await WeatherLog.find({ createdAt: { $gte: since }, "weather.windSpeedKts": { $gte: WIND_LIMIT_KTS } })
    .sort({ createdAt: -1 })
    .lean();
  const seen = new Set();
  for (const log of logs) {
    const boatId = String(log.boat);
    if (seen.has(boatId)) continue;
    seen.add(boatId);
    const recent = await Message.exists({
      boat: log.boat,
      senderRole: "system",
      text: /^⚠️ Weather warning/,
      createdAt: { $gte: new Date(Date.now() - REPEAT_AFTER_MS) },
    });
    if (!recent) {
      const w = log.weather || {};
      await postSystemMessage(log.boat, weatherWarningText(log), {
        important: true,
        meta: { key: "weather", params: { place: log.location?.placeName || "", wind: w.windSpeedKts, dir: w.windDirection || "", waves: w.estimatedWaveHeight || null } },
      });
    }
  }
};

const startWeatherMessageJob = () => {
  const run = () => checkOnce().catch((e) => console.warn("Weather message job:", e.message));
  setTimeout(run, 60 * 1000);
  setInterval(run, CHECK_EVERY_MS);
};

module.exports = { startWeatherMessageJob, weatherWarningText, checkOnce };
