// End-to-end flow test for /api/transport against a THROWAWAY MongoDB.
//   TRANSPORT_TEST_MONGO_URI="mongodb://127.0.0.1:27017/deewaraya_transport_test" node --test tests/transportFlow.integration.test.js
// The database is dropped at the end. Never point this at production data.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const URI = process.env.TRANSPORT_TEST_MONGO_URI;

test("transport end-to-end flow", { skip: !URI && "set TRANSPORT_TEST_MONGO_URI to run" }, async (t) => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || "transport-test-secret";
  const mongoose = require("mongoose");
  const express = require("express");
  const jwt = require("jsonwebtoken");
  const User = require("../models/User");
  const { DriverProfile, FishInventory } = require("../models/transport");

  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();
  const app = express();
  app.use(express.json());
  app.use("/api/transport", require("../routes/transportRoutes"));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/transport`;
  const created = [];

  t.after(async () => {
    server.close();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    for (const f of created) fs.rmSync(path.join(__dirname, "..", f), { force: true });
  });

  const mkUser = async (name, role, n) =>
    User.create({ name, email: `${name}@test.local`, phone: `07${String(n).padStart(8, "0")}`, nic: String(n).padStart(12, "0"), address: "Test", password: "x".repeat(10), role });
  const manager = await mkUser("mgr", "transport_manager", 1);
  const driver = await mkUser("drv", "truck_driver", 2);
  const buyer = await mkUser("buyer", "buyer", 3);
  await DriverProfile.create({ user: driver._id, licenceNumber: "B1234567", licenceExpiry: new Date(Date.now() + 365 * 86400000) });
  const tok = (u) => jwt.sign({ id: u._id, role: u.role }, process.env.JWT_SECRET);
  const T = { m: tok(manager), d: tok(driver), b: tok(buyer) };

  const call = async (who, method, url, body, { form } = {}) => {
    const headers = { Authorization: `Bearer ${T[who]}` };
    let payload;
    if (form) payload = form;
    else if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const r = await fetch(base + url, { method, headers, body: payload });
    const json = await r.json();
    return { status: r.status, ...json };
  };
  const ok = (r, code = 200) => {
    assert.equal(r.status, code, JSON.stringify(r));
    return r.data;
  };
  const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");
  const formWith = (fields) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.append(k, typeof v === "string" ? v : JSON.stringify(v));
    f.append("photos", new Blob([PNG], { type: "image/png" }), "p.png");
    return f;
  };
  const track = (r) => {
    (r.data?.photos || r.data?.loading?.photos || []).forEach((p) => created.push(p.replace(/^\//, "")));
    return r;
  };

  // --- catalog & stock ---
  const harbour = ok(await call("m", "POST", "/harbours", { name: "Test Harbour", code: "TST", location: { latitude: 6.9, longitude: 79.85 } }), 201);
  const fish = ok(await call("m", "POST", "/fish-types", { name: "Yellowfin Tuna", marketPricePerKg: 1750 }), 201);
  ok(await call("m", "POST", "/inventory", { fishType: fish._id, harbour: harbour._id, quantityKg: 600, pricePerKg: 1750 }), 201);
  const avail = ok(await call("b", "GET", `/inventory/availability?harbour=${harbour._id}`));
  assert.equal(avail[0].availableKg, 600);

  // --- order ---
  const dest = { address: "Jaffna Market", island: "Northern", location: { latitude: 9.66, longitude: 80.02 } };
  const tomorrow = new Date(Date.now() + 86400000).toISOString();
  assert.equal((await call("b", "POST", "/orders", { harbour: harbour._id, items: [{ fishType: fish._id, quantityKg: 700, expectedPricePerKg: 1750 }], destination: dest, deliveryDate: tomorrow })).status, 409, "over-stock order rejected");
  const order = ok(await call("b", "POST", "/orders", { harbour: harbour._id, items: [{ fishType: fish._id, quantityKg: 500, expectedPricePerKg: 1750 }], destination: dest, deliveryDate: tomorrow }), 201);
  assert.equal(order.totalValue, 875000);
  assert.equal((await call("b", "POST", "/orders", { harbour: harbour._id, items: [{ fishType: fish._id, quantityKg: 500, expectedPricePerKg: 1750 }], destination: dest, deliveryDate: tomorrow })).status, 409, "duplicate order blocked");
  assert.equal((await call("b", "POST", `/orders/${order._id}/approve`, {})).status, 403, "buyer can't approve");
  ok(await call("m", "POST", `/orders/${order._id}/approve`, {}));
  const lot = await FishInventory.findOne({ fishType: fish._id }).lean();
  assert.equal(lot.availableKg, 100);
  assert.equal(lot.reservedKg, 500);

  // --- trucks & assignment ---
  const small = ok(await call("m", "POST", "/trucks", { registrationNumber: "SM-1", model: "Canter", truckType: "Box", maxCapacityKg: 300, refrigerated: false, fuelType: "auto_diesel", fuelTankCapacityL: 80, currentFuelL: 60 }), 201);
  const big = ok(await call("m", "POST", "/trucks", { registrationNumber: "BG-1", model: "Isuzu", truckType: "Reefer", maxCapacityKg: 1000, refrigerated: true, fuelType: "auto_diesel", fuelTankCapacityL: 120, currentFuelL: 100, fuelEfficiencyKmPerL: 8 }), 201);
  const start = new Date(Date.now() + 3600000).toISOString();
  const rec = ok(await call("m", "GET", `/orders/${order._id}/recommendations?scheduledStart=${start}&durationHours=8`));
  assert.equal(String(rec.trucks[0].truck._id), String(big._id));
  assert.equal(rec.trucks.find((x) => String(x.truck._id) === String(small._id)).eligible, false);
  assert.equal((await call("m", "POST", "/deliveries", { orderId: order._id, truckId: small._id, driverId: driver._id, scheduledStart: start, durationHours: 8 })).status, 409, "capacity rule");
  const delivery = ok(await call("m", "POST", "/deliveries", { orderId: order._id, truckId: big._id, driverId: driver._id, scheduledStart: start, durationHours: 8 }), 201);

  const order2 = ok(await call("b", "POST", "/orders", { harbour: harbour._id, items: [{ fishType: fish._id, quantityKg: 50, expectedPricePerKg: 1750 }], destination: dest, deliveryDate: tomorrow }), 201);
  ok(await call("m", "POST", `/orders/${order2._id}/approve`, {}));
  assert.equal((await call("m", "POST", "/deliveries", { orderId: order2._id, truckId: big._id, driverId: driver._id, scheduledStart: start, durationHours: 2 })).status, 409, "overlap rule");

  // --- driver flow ---
  const D = `/deliveries/${delivery._id}`;
  track(await call("d", "POST", `${D}/loading`, undefined, { form: formWith({ items: [{ fishType: fish._id, loadedKg: 500 }], locationName: "Test Harbour" }) }));
  ok(await call("m", "POST", `${D}/loading/verify`, { status: "verified" }));
  ok(await call("d", "POST", `${D}/start`, { startFuelL: 100 }));
  ok(await call("d", "POST", `${D}/location`, { latitude: 7.5, longitude: 80.0 }), 201);
  ok(await call("d", "POST", `${D}/status`, { status: "In Transit" }));
  ok(await call("d", "POST", `${D}/arrive`, {}));
  track(await call("d", "POST", `${D}/damage-report`, undefined, { form: formWith({ items: [{ fishType: fish._id, damagedKg: 20 }], reason: "Physical damage", description: "Crushed crates" }) }));
  ok(await call("d", "POST", `${D}/completion-report`, { endFuelL: 40, actualDistanceKm: 400, receiverName: "Buyer" }));
  assert.equal((await call("d", "POST", `${D}/verification`, {})).status, 403, "driver can't verify for buyer");

  // --- buyer verification (spec example) ---
  const badSum = await call("b", "POST", `${D}/verification`, undefined, { form: formWith({ decision: "partial", items: [{ fishType: fish._id, receivedKg: 480, goodKg: 450, damagedKg: 30, missingKg: 15 }] }) });
  assert.equal(badSum.status, 400, "quantities must add up");
  const v = track(await call("b", "POST", `${D}/verification`, undefined, { form: formWith({ decision: "partial", items: [{ fishType: fish._id, receivedKg: 485, goodKg: 450, damagedKg: 35, missingKg: 15 }] }) }));
  const a = ok(v, 201).assessment;
  assert.equal(a.status, "flagged_for_review");
  assert.equal(a.totals.damagePercent, 7);
  assert.equal(a.totals.missingPercent, 3);
  assert.equal(a.totals.damageValue, 61250);
  assert.equal(a.totals.missingValue, 26250);

  const approved = ok(await call("m", "POST", `${D}/assessment/approve`, { basis: "buyer" }));
  assert.equal(approved.invoice.totals.finalPayable, 787500);
  const full = ok(await call("m", "GET", D));
  assert.equal(full.status, "Completed");
  assert.equal(full.locked, true);
  assert.equal(full.order.status, "Partially Accepted");

  // --- expenses, return, loss ---
  ok(await call("m", "POST", `${D}/expenses`, { category: "fuel", fuel: { startL: 60, purchasedL: 40, endL: 30, pricePerLitre: 392 } }), 201);
  ok(await call("m", "POST", `${D}/expenses`, { category: "ferry", amount: 5000 }), 201);
  const costs = ok(await call("m", "GET", `${D}/costs`));
  assert.equal(costs.deliveryCost, 32440);
  assert.equal(costs.costPerKg, 64.88);
  assert.equal(costs.costPerKm, 81.1);

  const ret = ok(await call("m", "POST", "/returns", { deliveryId: delivery._id, fishType: fish._id, returnKg: 35, decision: "dispose", reason: "Spoiled", approveNow: true }), 201);
  assert.equal(ret.status, "Approved");
  assert.equal((await call("m", "POST", "/returns", { deliveryId: delivery._id, fishType: fish._id, returnKg: 1, decision: "dispose", reason: "x" })).status, 400, "can't return more than damaged");
  assert.equal((await call("m", "POST", `${D}/loss/finalize`, {})).status, 409, "responsibility required first");
  ok(await call("m", "PUT", `${D}/assessment/responsibility`, { party: "Shared Responsibility", shares: [{ party: "Driver Responsibility", percent: 50 }, { party: "Transportation Company Responsibility", percent: 50 }] }));
  assert.equal((await call("m", "POST", `${D}/loss/finalize`, {})).status, 409, "open return blocks finalization");
  ok(await call("m", "POST", `/returns/${ret._id}/complete`, { disposedKg: 35 }));
  const loss = ok(await call("m", "POST", `${D}/loss/finalize`, {}));
  assert.equal(loss.snapshot.figures.netLoss, 119940);
  assert.equal(loss.allocation[0].amount + loss.allocation[1].amount, 119940);
  assert.equal((await call("m", "POST", `${D}/expenses`, { category: "toll", amount: 100 })).status, 409, "expenses locked after finalization");

  // --- payment ---
  const inv = approved.invoice;
  assert.equal((await call("m", "POST", `/invoices/${inv._id}/payments`, { amount: 900000, method: "Bank Transfer" })).status, 400, "overpayment blocked");
  const paid = ok(await call("m", "POST", `/invoices/${inv._id}/payments`, { amount: 787500, method: "Bank Transfer", reference: "TX-1" }), 201);
  assert.equal(paid.inv.paymentStatus, "Paid");
  const buyerInvoices = ok(await call("b", "GET", "/invoices"));
  assert.equal(buyerInvoices.length, 1);

  const overview = ok(await call("m", "GET", "/dashboard/overview"));
  assert.equal(overview.completedDeliveries, 1);
  assert.equal(overview.totalFinancialLoss, 119940);
});
