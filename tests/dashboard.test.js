const test = require("node:test");
const assert = require("node:assert/strict");
const { _test } = require("../controllers/dashboardController");

test("speed in knots and heading from the last two GPS points", () => {
  const t0 = new Date("2026-11-16T05:00:00Z");
  const points = [
    { latitude: 7.2, longitude: 79.8, recordedAt: t0 },
    { latitude: 7.2 + 1 / 111.2, longitude: 79.8, recordedAt: new Date(t0.getTime() + 5 * 60000) }, // ~1 km north in 5 min
  ];
  const m = _test.motion(points);
  assert.ok(Math.abs(m.speedKnots - 6.5) < 0.2, `speed ${m.speedKnots}`);
  assert.equal(m.headingDeg, 0);
  assert.deepEqual(_test.motion([points[0]]), { speedKnots: null, headingDeg: null });
});

test("latest known position wins", () => {
  const boat = { signalLocation: { latitude: 1, longitude: 1, recordedAt: new Date("2026-11-16T01:00:00Z") }, latitude: 9, longitude: 9 };
  const trip = { points: [{ latitude: 2, longitude: 2, recordedAt: new Date("2026-11-16T03:00:00Z") }] };
  assert.equal(_test.positionOf(boat, trip, null).source, "trip");
  assert.equal(_test.positionOf(boat, null, null).source, "signal");
  assert.equal(_test.positionOf({ latitude: 9, longitude: 9 }, null, null).source, "boat");
});
