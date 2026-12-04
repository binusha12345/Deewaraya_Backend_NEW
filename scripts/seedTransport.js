// One-time setup for the transport module:
//   node scripts/seedTransport.js
// - creates the default transport settings document
// - creates/updates fish types from the existing cfhc-fish-data.json price feed
// - builds the new collections' indexes
// Harbours, trucks, drivers and managers are real business data: add them through the dashboard/API.
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const models = require("../models/transport");

(async () => {
  await mongoose.connect(process.env.MONGO_URI, { family: 4 });
  console.log("Connected.");

  for (const [name, model] of Object.entries(models)) {
    if (model?.syncIndexes) {
      await model.syncIndexes();
      console.log(`  indexes ok: ${name}`);
    }
  }

  await models.TransportSetting.updateOne({ key: "default" }, { $setOnInsert: { key: "default" } }, { upsert: true });
  console.log("Settings ready.");

  const feed = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "cfhc-fish-data.json"), "utf8"));
  for (const f of feed.fish_prices || []) {
    const m = String(f.name).match(/^(.*?)\s*\((.*)\)\s*$/);
    const name = (m ? m[1] : f.name).trim();
    await models.FishType.updateOne(
      { name },
      {
        $set: { marketPricePerKg: f.price_lkr, priceSource: feed.source || "CFHC feed", priceUpdatedAt: new Date() },
        $setOnInsert: { localName: m ? m[2].trim() : "", active: true, requiresRefrigeration: true },
      },
      { upsert: true }
    );
    console.log(`  fish type: ${name} (LKR ${f.price_lkr}/kg from "${feed.source}")`);
  }

  await mongoose.disconnect();
  console.log("Done.");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
