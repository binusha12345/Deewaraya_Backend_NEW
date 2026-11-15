// Harbours, fish types and inventory. Fish types/prices come from the existing CFHC price feed and
// inventory can be published from the existing owners' daily catch records (DailyFinance).
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const DailyFinance = require("../../models/Finance");
const { Harbour, FishType, FishInventory } = require("../../models/transport");
const h = require("../../services/transport/helpers");
const { audit } = require("../../services/transport/audit");

// ---------- Harbours ----------
exports.listHarbours = async (req, res) => {
  const filter = req.user.role === "transport_manager" ? {} : { active: true };
  res.json({ success: true, data: await Harbour.find(filter).sort("name").lean() });
};

const harbourBody = (b, partial = false) => ({
  name: h.str(b.name, "name", { required: !partial, max: 100 }),
  code: h.str(b.code, "code", { required: !partial, max: 12 }),
  island: h.str(b.island, "island", { required: false, max: 100 }),
  address: h.str(b.address, "address", { required: false, max: 300 }),
  location: h.geo(b.location, "location"),
  active: b.active === undefined ? undefined : Boolean(b.active),
});
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

exports.createHarbour = async (req, res) => {
  const harbour = await Harbour.create(clean(harbourBody(req.body)));
  await audit(req, { action: "harbour.create", entityType: "Harbour", entityId: harbour._id, after: harbour });
  res.status(201).json({ success: true, data: harbour });
};

exports.updateHarbour = async (req, res) => {
  const harbour = await Harbour.findById(h.objectId(req.params.id, "id"));
  if (!harbour) throw h.notFound("Harbour");
  const before = harbour.toObject();
  harbour.set(clean(harbourBody(req.body, true)));
  await harbour.save();
  await audit(req, { action: "harbour.update", entityType: "Harbour", entityId: harbour._id, before, after: harbour });
  res.json({ success: true, data: harbour });
};

// ---------- Fish types ----------
exports.listFishTypes = async (req, res) => {
  const filter = req.query.all === "true" && req.user.role === "transport_manager" ? {} : { active: true };
  res.json({ success: true, data: await FishType.find(filter).sort("name").lean() });
};

const fishBody = (b, partial = false) =>
  clean({
    name: h.str(b.name, "name", { required: !partial, max: 100 }),
    localName: h.str(b.localName, "localName", { required: false, max: 100 }),
    category: h.str(b.category, "category", { required: false, max: 60 }),
    imageUrl: h.str(b.imageUrl, "imageUrl", { required: false, max: 500 }),
    marketPricePerKg: h.num(b.marketPricePerKg, "marketPricePerKg", { required: false }),
    requiresRefrigeration: b.requiresRefrigeration === undefined ? undefined : Boolean(b.requiresRefrigeration),
    active: b.active === undefined ? undefined : Boolean(b.active),
  });

exports.createFishType = async (req, res) => {
  const data = fishBody(req.body);
  if (data.marketPricePerKg != null) Object.assign(data, { priceSource: "manager", priceUpdatedAt: new Date() });
  const fish = await FishType.create(data);
  await audit(req, { action: "fishType.create", entityType: "FishType", entityId: fish._id, after: fish });
  res.status(201).json({ success: true, data: fish });
};

exports.updateFishType = async (req, res) => {
  const fish = await FishType.findById(h.objectId(req.params.id, "id"));
  if (!fish) throw h.notFound("Fish type");
  const before = fish.toObject();
  const data = fishBody(req.body, true);
  if (data.marketPricePerKg != null) Object.assign(data, { priceSource: "manager", priceUpdatedAt: new Date() });
  fish.set(data);
  await fish.save();
  await audit(req, { action: "fishType.update", entityType: "FishType", entityId: fish._id, before, after: fish });
  res.json({ success: true, data: fish });
};

// Pulls names + prices from the existing cfhc-fish-data.json feed (kept fresh by cfhcScraperService).
exports.syncFishTypesFromFeed = async (req, res) => {
  const file = path.join(__dirname, "..", "..", "cfhc-fish-data.json");
  const feed = JSON.parse(fs.readFileSync(file, "utf8"));
  const results = [];
  for (const f of feed.fish_prices || []) {
    const m = String(f.name).match(/^(.*?)\s*\((.*)\)\s*$/);
    const name = (m ? m[1] : f.name).trim();
    const localName = m ? m[2].trim() : "";
    const fish = await FishType.findOneAndUpdate(
      { name },
      {
        $set: { marketPricePerKg: f.price_lkr, priceSource: feed.source || "CFHC feed", priceUpdatedAt: new Date() },
        $setOnInsert: { localName, active: true },
      },
      { upsert: true, returnDocument: "after" }
    );
    results.push(fish);
  }
  res.json({ success: true, message: `Synced ${results.length} fish types`, source: feed.source, data: results });
};

// ---------- Inventory ----------
// Aggregated availability for buyers: per fish type (and harbour), with the lowest lot price.
exports.availability = async (req, res) => {
  const match = { status: "available", availableKg: { $gt: 0 } };
  if (req.query.harbour) match.harbour = new mongoose.Types.ObjectId(h.objectId(req.query.harbour, "harbour"));
  const rows = await FishInventory.aggregate([
    { $match: match },
    {
      $group: {
        _id: { fishType: "$fishType", harbour: "$harbour" },
        availableKg: { $sum: "$availableKg" },
        minPricePerKg: { $min: "$pricePerKg" },
        maxPricePerKg: { $max: "$pricePerKg" },
        latestCatch: { $max: "$catchDate" },
      },
    },
    { $lookup: { from: "fishtypes", localField: "_id.fishType", foreignField: "_id", as: "fishType" } },
    { $lookup: { from: "harbours", localField: "_id.harbour", foreignField: "_id", as: "harbour" } },
    { $unwind: "$fishType" },
    { $unwind: "$harbour" },
    { $match: { "fishType.active": true } },
    {
      $project: {
        _id: 0,
        fishType: { _id: "$fishType._id", name: "$fishType.name", localName: "$fishType.localName", imageUrl: "$fishType.imageUrl", marketPricePerKg: "$fishType.marketPricePerKg", requiresRefrigeration: "$fishType.requiresRefrigeration" },
        harbour: { _id: "$harbour._id", name: "$harbour.name", code: "$harbour.code", island: "$harbour.island" },
        availableKg: { $round: ["$availableKg", 2] },
        minPricePerKg: 1,
        maxPricePerKg: 1,
        latestCatch: 1,
      },
    },
    { $sort: { "fishType.name": 1 } },
  ]);
  res.json({ success: true, data: rows });
};

exports.listInventory = async (req, res) => {
  const filter = {};
  if (req.query.fishType) filter.fishType = h.objectId(req.query.fishType, "fishType");
  if (req.query.harbour) filter.harbour = h.objectId(req.query.harbour, "harbour");
  if (req.query.status) filter.status = h.str(req.query.status, "status", { oneOf: ["available", "depleted", "withdrawn"] });
  if (req.user.role === "owner") filter.sourceOwner = req.user._id;
  const p = h.paginate(req.query, { sortable: ["createdAt", "catchDate", "availableKg", "pricePerKg"] });
  const [items, total] = await Promise.all([
    FishInventory.find(filter).populate("fishType", "name localName").populate("harbour", "name code").sort(p.sort).skip(p.skip).limit(p.limit).lean(),
    FishInventory.countDocuments(filter),
  ]);
  res.json(h.pageResult(items, total, p));
};

exports.addInventory = async (req, res) => {
  const b = req.body;
  const fishType = await FishType.findById(h.objectId(b.fishType, "fishType"));
  if (!fishType) throw h.notFound("Fish type");
  const harbour = await Harbour.findById(h.objectId(b.harbour, "harbour"));
  if (!harbour) throw h.notFound("Harbour");
  const lot = await FishInventory.create({
    fishType: fishType._id,
    harbour: harbour._id,
    availableKg: h.num(b.quantityKg, "quantityKg", { allowZero: false }),
    pricePerKg: h.num(b.pricePerKg, "pricePerKg"),
    catchDate: h.date(b.catchDate, "catchDate", { required: false }) || new Date(),
    notes: h.str(b.notes, "notes", { required: false, max: 500 }) || "",
    source: "manual",
    createdBy: req.user._id,
  });
  await audit(req, { action: "inventory.add", entityType: "FishInventory", entityId: lot._id, after: lot });
  res.status(201).json({ success: true, data: lot });
};

// Manager stock correction (e.g. spoilage at harbour). Reserved stock can't be touched here.
exports.adjustInventory = async (req, res) => {
  const lot = await FishInventory.findById(h.objectId(req.params.id, "id"));
  if (!lot) throw h.notFound("Inventory lot");
  const reason = h.str(req.body.reason, "reason", { max: 500 });
  const before = lot.toObject();
  if (req.body.availableKg !== undefined) lot.availableKg = h.num(req.body.availableKg, "availableKg");
  if (req.body.pricePerKg !== undefined) lot.pricePerKg = h.num(req.body.pricePerKg, "pricePerKg");
  if (req.body.status !== undefined) lot.status = h.str(req.body.status, "status", { oneOf: ["available", "depleted", "withdrawn"] });
  await lot.save();
  await audit(req, { action: "inventory.adjust", entityType: "FishInventory", entityId: lot._id, before, after: lot, reason });
  res.json({ success: true, data: lot });
};

// Boat owner publishes fish from one of their existing daily catch records (DailyFinance) to a harbour.
exports.publishFromFinance = async (req, res) => {
  const record = await DailyFinance.findById(h.objectId(req.params.financeId, "financeId"));
  if (!record) throw h.notFound("Finance record");
  if (String(record.ownerId) !== String(req.user._id)) throw h.forbidden("You can only publish your own catch records");
  const harbour = await Harbour.findById(h.objectId(req.body.harbour, "harbour"));
  if (!harbour) throw h.notFound("Harbour");

  // Optional subset: [{ fishName, quantityKg }]; defaults to every fish entry in the record.
  const wanted = Array.isArray(req.body.entries) ? req.body.entries : null;
  const created = [];
  const skipped = [];
  for (const entry of record.fishEntries) {
    const pick = wanted ? wanted.find((w) => w.fishName === entry.fishName) : entry;
    if (!pick) continue;
    const qty = wanted ? h.num(pick.quantityKg, `${entry.fishName} quantityKg`, { allowZero: false, max: entry.quantity }) : entry.quantity;
    const baseName = entry.fishName.replace(/\s*\(.*\)\s*$/, "").trim();
    const fishType = await FishType.findOne({ name: { $in: [entry.fishName, baseName] } });
    if (!fishType) {
      skipped.push({ fishName: entry.fishName, reason: "No matching fish type. Ask a manager to add or sync it." });
      continue;
    }
    try {
      const lot = await FishInventory.create({
        fishType: fishType._id,
        harbour: harbour._id,
        availableKg: qty,
        pricePerKg: entry.pricePerUnit,
        catchDate: record.date,
        source: "finance_record",
        sourceFinance: record._id,
        sourceOwner: record.ownerId,
        sourceBoat: record.boatId || null,
        createdBy: req.user._id,
      });
      created.push(lot);
      await audit(req, { action: "inventory.publishFromCatch", entityType: "FishInventory", entityId: lot._id, after: lot });
    } catch (err) {
      if (err.code === 11000) skipped.push({ fishName: entry.fishName, reason: "Already published from this record" });
      else throw err;
    }
  }
  res.status(created.length ? 201 : 200).json({ success: true, data: created, skipped });
};
