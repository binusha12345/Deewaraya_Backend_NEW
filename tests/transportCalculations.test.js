const test = require("node:test");
const assert = require("node:assert/strict");
const calc = require("../services/transport/calculations");
const { scoreTruck } = require("../services/transport/recommendation");

test("spec example: 500 kg loaded, 450 good, 35 damaged, 15 missing", () => {
  const { totals } = calc.computeAssessment([
    { fishType: "a", fishName: "Tuna", pricePerKg: 1750, loadedKg: 500, goodKg: 450, damagedKg: 35, missingKg: 15 },
  ]);
  assert.equal(totals.acceptedKg, 450);
  assert.equal(totals.damagedKg, 35);
  assert.equal(totals.missingKg, 15);
  assert.equal(totals.damagePercent, 7);
  assert.equal(totals.missingPercent, 3);
  assert.equal(totals.damageValue, 61250);
  assert.equal(totals.missingValue, 26250);
  assert.equal(totals.acceptedValue, 787500);
});

test("rejected good fish reduces accepted quantity, not damage", () => {
  const i = calc.computeAssessmentItem({ fishType: "a", pricePerKg: 100, loadedKg: 100, goodKg: 90, damagedKg: 10, missingKg: 0, rejectedKg: 20 });
  assert.equal(i.acceptedKg, 70);
  assert.equal(i.damagedKg, 10);
  assert.equal(i.rejectedValue, 2000);
});

test("verification must satisfy loaded = good + damaged + missing", () => {
  assert.deepEqual(calc.validateVerificationItem({ receivedKg: 485, goodKg: 450, damagedKg: 35, missingKg: 15 }, 500), []);
  assert.equal(calc.validateVerificationItem({ receivedKg: 480, goodKg: 450, damagedKg: 30, missingKg: 15 }, 500).length, 1);
  assert.equal(calc.validateVerificationItem({ receivedKg: 400, goodKg: 450, damagedKg: 35, missingKg: 15 }, 500).length, 1);
  assert.equal(calc.validateVerificationItem({ receivedKg: 485, goodKg: 450, damagedKg: 35, missingKg: 15, rejectedKg: 460 }, 500).length, 1);
});

test("driver vs buyer damage difference is flagged; missing fish is flagged", () => {
  const loadingItems = [{ fishType: "a", loadedKg: 500 }];
  const same = calc.detectDiscrepancies({ loadingItems, driverItems: [{ fishType: "a", loadedKg: 500, damagedKg: 35 }], buyerItems: [{ fishType: "a", receivedKg: 500, damagedKg: 35, missingKg: 0 }] });
  assert.equal(same.flagged, false);
  const diff = calc.detectDiscrepancies({ loadingItems, driverItems: [{ fishType: "a", loadedKg: 500, damagedKg: 20 }], buyerItems: [{ fishType: "a", receivedKg: 500, damagedKg: 35, missingKg: 0 }] });
  assert.equal(diff.flagged, true);
  assert.equal(diff.details[0].differenceKg, 15);
  const tolerant = calc.detectDiscrepancies({ loadingItems, toleranceKg: 20, driverItems: [{ fishType: "a", loadedKg: 500, damagedKg: 20 }], buyerItems: [{ fishType: "a", receivedKg: 500, damagedKg: 35, missingKg: 0 }] });
  assert.equal(tolerant.flagged, false);
  const missing = calc.detectDiscrepancies({ loadingItems, driverItems: [{ fishType: "a", loadedKg: 500, damagedKg: 35 }], buyerItems: [{ fishType: "a", receivedKg: 485, damagedKg: 35, missingKg: 15 }] });
  assert.equal(missing.details[0].field, "missingKg");
});

test("fuel consumed = start + purchased - end", () => {
  assert.deepEqual(calc.computeFuel({ startL: 60, purchasedL: 40, endL: 30, pricePerLitre: 392 }), { consumedL: 70, cost: 27440 });
  assert.throws(() => calc.computeFuel({ startL: 10, purchasedL: 0, endL: 20, pricePerLitre: 1 }));
});

test("costs: shared journey counted once, pending excluded, per kg/km", () => {
  const exps = [
    { scope: "delivery", category: "fuel", amount: 27440, status: "approved" },
    { scope: "delivery", category: "ferry", amount: 5000, status: "approved" },
    { scope: "shared", category: "driver_payment", amount: 7560, status: "approved" },
    { scope: "return", category: "unloading", amount: 1500, status: "approved" },
    { scope: "delivery", category: "toll", amount: 999, status: "submitted" },
    { scope: "delivery", category: "other", amount: 50, status: "rejected" },
  ];
  const c = calc.computeCosts(exps, { loadedKg: 500, distanceKm: 200 });
  assert.equal(c.deliveryCost, 40000);
  assert.equal(c.returnCost, 1500);
  assert.equal(c.totalTransportCost, 41500);
  assert.equal(c.costPerKg, 80);
  assert.equal(c.costPerKm, 200);
  assert.equal(c.pendingApprovalTotal, 999);
});

test("invoice: accepted + charges - discounts - refunds; can't go negative", () => {
  const lines = [{ loadedKg: 500, acceptedKg: 450, damagedKg: 35, missingKg: 15, acceptedValue: 787500 }];
  const t = calc.computeInvoiceTotals(lines, [
    { kind: "charge", amount: 2500 },
    { kind: "discount", amount: 10000 },
    { kind: "refund", amount: 5000 },
    { kind: "charge", amount: 9999, approved: false },
  ]);
  assert.equal(t.finalPayable, 775000);
  assert.throws(() => calc.computeInvoiceTotals(lines, [{ kind: "discount", amount: 800000 }]));
});

test("payment status", () => {
  assert.equal(calc.computePaymentStatus({ finalPayable: 100 }), "Pending");
  assert.equal(calc.computePaymentStatus({ finalPayable: 100, amountPaid: 40 }), "Partially Paid");
  assert.equal(calc.computePaymentStatus({ finalPayable: 100, amountPaid: 100 }), "Paid");
  assert.equal(calc.computePaymentStatus({ finalPayable: 100, amountPaid: 40, dueDate: new Date(0) }), "Overdue");
  assert.equal(calc.computePaymentStatus({ finalPayable: 100, amountPaid: 100, amountRefunded: 100 }), "Refunded");
});

test("net loss formula and responsibility split", () => {
  const l = calc.computeLoss({ damagedValue: 61250, missingValue: 26250, deliveryCost: 40000, returnCost: 1500, otherApprovedLosses: 0, recoveries: 5000, insuranceCompensation: 10000, supplierCompensation: 0 });
  assert.equal(l.grossLoss, 129000);
  assert.equal(l.netLoss, 114000);
  const split = calc.allocateResponsibility(100, { party: "Shared Responsibility", shares: [{ party: "Driver Responsibility", percent: 33.33 }, { party: "Supplier Responsibility", percent: 66.67 }] });
  assert.equal(split[0].amount + split[1].amount, 100);
  assert.throws(() => calc.allocateResponsibility(100, { party: "Undetermined" }));
  assert.throws(() => calc.allocateResponsibility(100, { party: "Shared Responsibility", shares: [{ party: "Driver Responsibility", percent: 50 }] }));
});

test("truck scoring: blocks bad trucks, prefers refrigerated for long trips", () => {
  const ctx = { requiredKg: 500, distanceKm: 250, longDistanceKm: 100, needsRefrigeration: true, scheduledEnd: new Date(), busyTruckIds: new Set(["busy"]) };
  const base = { _id: "t1", condition: "Good", availability: "available", maxCapacityKg: 1000, refrigerated: false, currentFuelL: 50, fuelTankCapacityL: 80, fuelEfficiencyKmPerL: 10 };
  assert.equal(scoreTruck({ ...base, maxCapacityKg: 400 }, ctx).eligible, false);
  assert.equal(scoreTruck({ ...base, condition: "Under Repair" }, ctx).eligible, false);
  assert.equal(scoreTruck({ ...base, _id: "busy" }, ctx).eligible, false);
  const plain = scoreTruck(base, ctx);
  const cold = scoreTruck({ ...base, refrigerated: true }, ctx);
  assert.ok(cold.score > plain.score);
  assert.ok(plain.warnings.some((w) => /long distance/.test(w)));
  assert.ok(plain.reasons.some((w) => /covers/.test(w))); // 500 km round trip at 10 km/L = 50 L, has 50 L
  const low = scoreTruck({ ...base, currentFuelL: 30 }, ctx);
  assert.ok(low.warnings.some((w) => /refuel/i.test(w)));
});
