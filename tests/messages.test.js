const test = require("node:test");
const assert = require("node:assert/strict");
const svc = require("../services/messageService");
const { weatherWarningText } = require("../jobs/weatherMessageJob");

const { online, lastSeen, lastWhatsApp } = svc._test;
const reset = () => {
  online.clear();
  lastSeen.clear();
  lastWhatsApp.clear();
};

test("sender can delete own message only within 5 minutes", () => {
  const now = Date.now();
  const m = { sender: "u1", createdAt: new Date(now - 4 * 60 * 1000), deletedAt: null };
  assert.equal(svc.canDelete(m, "u1", now), true);
  assert.equal(svc.canDelete(m, "u2", now), false);
  assert.equal(svc.canDelete({ ...m, createdAt: new Date(now - 6 * 60 * 1000) }, "u1", now), false);
  assert.equal(svc.canDelete({ ...m, deletedAt: new Date() }, "u1", now), false);
  assert.equal(svc.canDelete({ ...m, sender: null }, "u1", now), false); // system messages
});

test("recipients exclude the sender", () => {
  const m = { owner: "o", driver: "d", recipient: null, sender: "d" };
  assert.deepEqual(svc.recipientsOf(m), ["o"]);
  assert.equal(svc.isRecipient(m, "o"), true);
  assert.equal(svc.isRecipient(m, "d"), false);
  assert.deepEqual(svc.recipientsOf({ owner: "o", driver: "d", sender: null }), ["o", "d"]); // system
});

test("previews describe each message type", () => {
  assert.equal(svc.preview({ kind: "photo" }), "📷 Photo");
  assert.equal(svc.preview({ kind: "catch", catch: { fishName: "Tuna", quantityKg: 40 } }), "🐟 Catch: Tuna 40 kg");
  assert.equal(svc.preview({ kind: "text", text: "hi", deletedAt: new Date() }), "Message deleted");
});

test("WhatsApp fallback only when recipient is away, and throttled", () => {
  reset();
  const now = Date.now();
  const normal = { kind: "text", important: false };
  // online -> never
  online.set("r", 1);
  assert.equal(svc.shouldWhatsApp(normal, "r", now), false);
  online.clear();
  // seen 2 minutes ago -> wait
  lastSeen.set("r", new Date(now - 2 * 60 * 1000));
  assert.equal(svc.shouldWhatsApp(normal, "r", now), false);
  // away 15 minutes -> send
  lastSeen.set("r", new Date(now - 15 * 60 * 1000));
  assert.equal(svc.shouldWhatsApp(normal, "r", now), true);
  // just sent one -> throttled
  lastWhatsApp.set("r", now - 60 * 1000);
  assert.equal(svc.shouldWhatsApp(normal, "r", now), false);
  // important messages (broadcast/admin/weather) skip the "away" wait but keep a short throttle
  lastSeen.set("r", new Date(now - 60 * 1000));
  lastWhatsApp.set("r", now - 3 * 60 * 1000);
  assert.equal(svc.shouldWhatsApp({ kind: "broadcast", important: true }, "r", now), true);
  // SOS is handled by the emergency alert service
  assert.equal(svc.shouldWhatsApp({ kind: "sos", important: true }, "r", now), false);
  reset();
});

test("weather warning text", () => {
  const t = weatherWarningText({ weather: { windSpeedKts: 24, windDirection: "SW", estimatedWaveHeight: 4.9 }, location: { placeName: "Beruwala" } });
  assert.match(t, /^⚠️ Weather warning near Beruwala: wind 24 kts from SW, waves about 4.9 m/);
});

test("group messages go to every member except the sender", () => {
  const m = { group: "o", owner: "o", members: ["o", "d1", "d2"], sender: "d1" };
  assert.deepEqual(svc.recipientsOf(m), ["o", "d2"]);
  assert.equal(svc.isRecipient(m, "d2"), true);
  assert.equal(svc.isRecipient(m, "d1"), false);
  assert.deepEqual(svc.audience(m).sort(), ["d1", "d2", "o"]);
});
