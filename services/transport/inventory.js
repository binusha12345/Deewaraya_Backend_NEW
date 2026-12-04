// Inventory reservation against harbour fish lots (FIFO by catch date).
// Each lot update is a conditional atomic $inc, so concurrent approvals can never oversell.
// When MongoDB transactions are unavailable, applied changes are compensated on failure.
const { FishInventory, TransportSetting } = require("../../models/transport");
const { conflict, round2 } = require("./helpers");

const getSettings = async () => {
  let s = await TransportSetting.findOne({ key: "default" });
  if (!s) s = await TransportSetting.create({ key: "default" });
  return s;
};

const reserveForOrder = async (order, session) => {
  const applied = [];
  try {
    for (const item of order.items) {
      let remaining = round2(item.quantityKg);
      item.allocations = [];
      const lots = await FishInventory.find({
        fishType: item.fishType,
        harbour: order.harbour,
        status: "available",
        availableKg: { $gt: 0 },
      })
        .sort({ catchDate: 1, createdAt: 1 })
        .session(session || null);

      for (const lot of lots) {
        if (remaining <= 0) break;
        const take = round2(Math.min(lot.availableKg, remaining));
        const updated = await FishInventory.findOneAndUpdate(
          { _id: lot._id, availableKg: { $gte: take } },
          { $inc: { availableKg: -take, reservedKg: take } },
          { returnDocument: "after", session: session || undefined }
        );
        if (!updated) continue; // someone else took it; try the next lot
        applied.push({ lot: lot._id, kg: take });
        item.allocations.push({ lot: lot._id, kg: take });
        remaining = round2(remaining - take);
      }
      if (remaining > 0) {
        throw conflict(`Not enough ${item.fishName} in stock at this harbour (short by ${remaining} kg)`, {
          fishType: item.fishType,
          shortKg: remaining,
        });
      }
    }
  } catch (err) {
    if (!session) {
      for (const a of applied) {
        await FishInventory.updateOne({ _id: a.lot }, { $inc: { availableKg: a.kg, reservedKg: -a.kg } });
      }
    }
    throw err;
  }
};

const releaseForOrder = async (order, session) => {
  for (const item of order.items) {
    for (const a of item.allocations || []) {
      await FishInventory.updateOne(
        { _id: a.lot },
        { $inc: { availableKg: a.kg, reservedKg: -a.kg } },
        { session: session || undefined }
      );
    }
    item.allocations = [];
  }
};

// After loading: loaded fish becomes sold; anything reserved but not loaded goes back to stock.
const consumeOnLoading = async (order, loadedByFishType, session) => {
  for (const item of order.items) {
    let loadedLeft = round2(loadedByFishType.get(String(item.fishType)) || 0);
    for (const a of item.allocations || []) {
      const sold = round2(Math.min(a.kg, loadedLeft));
      const back = round2(a.kg - sold);
      loadedLeft = round2(loadedLeft - sold);
      await FishInventory.updateOne(
        { _id: a.lot },
        { $inc: { reservedKg: -a.kg, soldKg: sold, availableKg: back } },
        { session: session || undefined }
      );
    }
  }
};

module.exports = { getSettings, reserveForOrder, releaseForOrder, consumeOnLoading };
