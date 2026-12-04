// Real data for the boat owner and boat driver dashboards.
const Boat = require("../models/Boat");
const Trip = require("../models/Trip");
const DailyFinance = require("../models/Finance");
const WeatherLog = require("../models/WeatherLog");
const EmergencyLog = require("../models/EmergencyLog");
const Message = require("../models/Message");
const BoatFile = require("../models/BoatFile");

const toRad = (d) => (d * Math.PI) / 180;
const km = (a, b) => {
  const R = 6371;
  const dLat = toRad(b.latitude - a.latitude);
  const dLng = toRad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
const bearing = (a, b) => {
  const y = Math.sin(toRad(b.longitude - a.longitude)) * Math.cos(toRad(b.latitude));
  const x = Math.cos(toRad(a.latitude)) * Math.sin(toRad(b.latitude)) - Math.sin(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.cos(toRad(b.longitude - a.longitude));
  return Math.round(((Math.atan2(y, x) * 180) / Math.PI + 360) % 360);
};
const round = (n, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

// Speed (knots) and heading from the last two GPS points of a trip.
const motion = (points = []) => {
  if (points.length < 2) return { speedKnots: null, headingDeg: null };
  const a = points[points.length - 2];
  const b = points[points.length - 1];
  const hours = (new Date(b.recordedAt) - new Date(a.recordedAt)) / 3600000;
  if (hours <= 0) return { speedKnots: null, headingDeg: null };
  return { speedKnots: round(km(a, b) / 1.852 / hours, 1), headingDeg: bearing(a, b) };
};

// Most recent known position for a boat from all the places the system stores one.
const positionOf = (boat, activeTrip, lastWeather) => {
  const candidates = [];
  const last = activeTrip?.points?.[activeTrip.points.length - 1];
  if (last) candidates.push({ latitude: last.latitude, longitude: last.longitude, at: last.recordedAt, source: "trip" });
  if (boat.signalLocation?.latitude != null) candidates.push({ latitude: boat.signalLocation.latitude, longitude: boat.signalLocation.longitude, at: boat.signalLocation.recordedAt, source: "signal" });
  if (lastWeather?.location?.latitude != null) candidates.push({ latitude: lastWeather.location.latitude, longitude: lastWeather.location.longitude, at: lastWeather.createdAt, source: "weather", placeName: lastWeather.location.placeName });
  if (boat.latitude != null && boat.longitude != null) candidates.push({ latitude: boat.latitude, longitude: boat.longitude, at: null, source: "boat" });
  candidates.sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0));
  return candidates[0] || null;
};

const weatherOut = (w) =>
  w
    ? {
        boat: w.boatName,
        placeName: w.location?.placeName || "",
        checkedAt: w.createdAt,
        temperature: w.weather?.temperature,
        humidity: w.weather?.humidity,
        windSpeedKts: w.weather?.windSpeedKts,
        windSpeedKmh: w.weather?.windSpeedKmh,
        windDirection: w.weather?.windDirection,
        waveHeight: w.weather?.estimatedWaveHeight,
        description: w.weather?.description,
        condition: w.weather?.weatherCondition || w.weather?.weatherMain,
        rainChance: w.weather?.precipitationProbability,
        daily: (w.weather?.dailyForecast || []).slice(0, 4),
        alerts: w.alerts || [],
        safe: (w.weather?.windSpeedKts ?? 0) < 20,
      }
    : null;

const monthRange = (offset = 0) => {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth() + offset, 1);
  const end = new Date(now.getFullYear(), now.getMonth() + offset + 1, 1);
  return { start, end };
};

const sumFinance = (rows) => ({
  income: rows.reduce((s, r) => s + (r.totalIncome || 0), 0),
  expenses: rows.reduce((s, r) => s + (r.totalExpenses || 0), 0),
  profit: rows.reduce((s, r) => s + (r.netProfit || 0), 0),
  days: rows.length,
  fishKg: rows.reduce((s, r) => s + (r.totalFishQuantity || 0), 0),
});

const unreadFor = (user) =>
  Message.countDocuments({
    $or: [user.role === "owner" ? { owner: user._id } : { driver: user._id }, { recipient: user._id }, { members: user._id }],
    sender: { $ne: user._id },
    readBy: { $ne: user._id },
    deletedAt: null,
  });

// ---------- owner ----------
exports.owner = async (req, res) => {
  const me = req.user;
  const boats = await Boat.find({ owner: me._id }).populate("driver", "name phone").lean();
  const boatIds = boats.map((b) => b._id);
  const thisMonth = monthRange(0);
  const lastMonth = monthRange(-1);

  const [activeTrips, latestWeatherPerBoat, financeNow, financeBefore, emergencies, files, recentTrips, unread] = await Promise.all([
    Trip.find({ boat: { $in: boatIds }, endedAt: null }).lean(),
    WeatherLog.aggregate([{ $match: { boat: { $in: boatIds } } }, { $sort: { createdAt: -1 } }, { $group: { _id: "$boat", doc: { $first: "$$ROOT" } } }]),
    DailyFinance.find({ ownerId: me._id, date: { $gte: thisMonth.start, $lt: thisMonth.end } }).lean(),
    DailyFinance.find({ ownerId: me._id, date: { $gte: lastMonth.start, $lt: lastMonth.end } }).lean(),
    EmergencyLog.find({ ownerId: me._id, status: "active" }).populate("boatId", "boatName").populate("driverId", "name").lean(),
    BoatFile.find({ boat: { $in: boatIds }, expiresAt: { $ne: null, $lt: new Date(Date.now() + 30 * 86400000) } }).populate("boat", "boatName").lean(),
    Trip.find({ boat: { $in: boatIds } }).sort({ startedAt: -1 }).limit(6).populate("boat", "boatName").populate("driver", "name").select("-points").lean(),
    unreadFor(me),
  ]);

  const tripByBoat = new Map(activeTrips.map((t) => [String(t.boat), t]));
  const weatherByBoat = new Map(latestWeatherPerBoat.map((w) => [String(w._id), w.doc]));

  const fleet = boats.map((b) => {
    const trip = tripByBoat.get(String(b._id));
    return {
      _id: b._id,
      boatName: b.boatName,
      registrationNumber: b.registrationNumber,
      boatType: b.boatType,
      boatStatus: b.boatStatus,
      connectionStatus: b.connectionStatus,
      imageUrl: b.imageUrl,
      driver: b.driver ? { name: b.driver.name, phone: b.driver.phone } : null,
      atSea: !!trip,
      trip: trip ? { startedAt: trip.startedAt, distanceKm: round(trip.distanceKm || 0), ...motion(trip.points) } : null,
      position: positionOf(b, trip, weatherByBoat.get(String(b._id))),
    };
  });

  // Things that need the owner's attention (real data only).
  const attention = [
    ...emergencies.map((e) => ({ type: "sos", severity: "high", boat: e.boatId?.boatName, text: `${e.driverId?.name || "Driver"} — ${String(e.emergencyType || "emergency").replace(/_/g, " ")}`, params: { driver: e.driverId?.name || "", kind: e.emergencyType || "emergency" }, at: e.createdAt })),
    ...boats.filter((b) => b.boatStatus === "MAINTENANCE").map((b) => ({ type: "maintenance", severity: "medium", boat: b.boatName, text: "Marked as under maintenance", at: b.updatedAt })),
    ...fleet.filter((b) => tripByBoat.has(String(b._id)) && ["poor", "offline"].includes(b.connectionStatus)).map((b) => ({ type: "signal", severity: b.connectionStatus === "offline" ? "high" : "medium", boat: b.boatName, text: b.connectionStatus === "offline" ? "At sea and offline" : "Weak signal at sea", params: { offline: b.connectionStatus === "offline" }, at: null })),
    ...files.map((f) => ({ type: "document", severity: f.expiresAt < new Date() ? "high" : "low", boat: f.boat?.boatName, text: `${f.name} ${f.expiresAt < new Date() ? "expired" : "expires"} ${f.expiresAt.toISOString().slice(0, 10)}`, params: { name: f.name, date: f.expiresAt.toISOString().slice(0, 10), expired: f.expiresAt < new Date() }, at: f.expiresAt })),
  ];

  const weatherDocs = latestWeatherPerBoat.map((w) => w.doc).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const now = sumFinance(financeNow);
  const before = sumFinance(financeBefore);

  res.json({
    success: true,
    data: {
      stats: {
        totalBoats: boats.length,
        activeBoats: boats.filter((b) => b.boatStatus === "ACTIVE").length,
        atSea: activeTrips.length,
        withDriver: boats.filter((b) => b.driver).length,
        month: now,
        lastMonth: before,
      },
      fleet,
      attention,
      weather: weatherOut(weatherDocs[0]),
      recentTrips: recentTrips.map((t) => ({ _id: t._id, boat: t.boat?.boatName, driver: t.driver?.name, startedAt: t.startedAt, endedAt: t.endedAt, distanceKm: round(t.distanceKm || 0), durationSeconds: t.durationSeconds })),
      unreadMessages: unread,
    },
  });
};

// ---------- driver ----------
exports.driver = async (req, res) => {
  const me = req.user;
  const boats = await Boat.find({ driver: me._id }).populate("owner", "name phone").lean();
  const boat = boats.find((b) => String(b._id) === String(req.query.boatId)) || boats[0] || null;
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  const { start: monthStart } = monthRange(0);

  const [activeTrip, lastWeather, tripsToday, tripsMonth, recentTrips, emergency, unread] = await Promise.all([
    Trip.findOne({ driver: me._id, endedAt: null }).lean(),
    boat ? WeatherLog.findOne({ boat: boat._id }).sort({ createdAt: -1 }).lean() : null,
    Trip.find({ driver: me._id, startedAt: { $gte: dayStart } }).select("distanceKm durationSeconds").lean(),
    Trip.find({ driver: me._id, startedAt: { $gte: monthStart } }).select("distanceKm durationSeconds").lean(),
    Trip.find({ driver: me._id }).sort({ startedAt: -1 }).limit(5).populate("boat", "boatName").select("-points").lean(),
    EmergencyLog.findOne({ driverId: me._id, status: "active" }).lean(),
    unreadFor(me),
  ]);

  const sumTrips = (list) => ({ trips: list.length, distanceKm: round(list.reduce((s, t) => s + (t.distanceKm || 0), 0)), hours: round(list.reduce((s, t) => s + (t.durationSeconds || 0), 0) / 3600) });

  res.json({
    success: true,
    data: {
      boats: boats.map((b) => ({ _id: b._id, boatName: b.boatName })),
      boat: boat
        ? {
            _id: boat._id,
            boatName: boat.boatName,
            registrationNumber: boat.registrationNumber,
            boatType: boat.boatType,
            modelYear: boat.modelYear,
            engineType: boat.engineType,
            horsepower: boat.horsepower,
            fuelCapacity: boat.fuelCapacity,
            boatStatus: boat.boatStatus,
            connectionStatus: boat.connectionStatus,
            imageUrl: boat.imageUrl,
            owner: boat.owner ? { name: boat.owner.name, phone: boat.owner.phone } : null,
            position: positionOf(boat, activeTrip && String(activeTrip.boat) === String(boat._id) ? activeTrip : null, lastWeather),
          }
        : null,
      activeTrip: activeTrip
        ? { _id: activeTrip._id, startedAt: activeTrip.startedAt, distanceKm: round(activeTrip.distanceKm || 0), path: (activeTrip.points || []).slice(-300).map((p) => [p.latitude, p.longitude]), ...motion(activeTrip.points) }
        : null,
      today: sumTrips(tripsToday),
      month: sumTrips(tripsMonth),
      weather: weatherOut(lastWeather),
      recentTrips: recentTrips.map((t) => ({ _id: t._id, boat: t.boat?.boatName, startedAt: t.startedAt, endedAt: t.endedAt, distanceKm: round(t.distanceKm || 0), durationSeconds: t.durationSeconds })),
      activeEmergency: emergency ? { _id: emergency._id, type: emergency.emergencyType, at: emergency.createdAt } : null,
      unreadMessages: unread,
    },
  });
};

module.exports._test = { motion, positionOf, km, bearing };
