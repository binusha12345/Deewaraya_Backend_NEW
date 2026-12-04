// Demo data for the boat owner / boat driver dashboards.
//
//   npm run seed:demo            -> (re)creates the demo data
//   npm run seed:demo -- --remove -> deletes ONLY the demo data
//
// Every demo account uses an @demo.deewaraya.lk email; boats, trips, finance, weather, messages and
// files are linked to those accounts, so --remove never touches real data.
//
// Demo logins (all use the same password):
//   Owner  : owner@demo.deewaraya.lk
//   Driver : driver1@demo.deewaraya.lk  (boat "Sagara Kumari", currently at sea)
//   Driver : driver2@demo.deewaraya.lk  (boat "Muhudu Pubudu")
//   Driver : driver3@demo.deewaraya.lk  (boat "Ranmal Diyawara", under maintenance)
//   Password: Demo@12345
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const PDFDocument = require("pdfkit");

const User = require("../models/User");
const Boat = require("../models/Boat");
const Trip = require("../models/Trip");
const DailyFinance = require("../models/Finance");
const WeatherLog = require("../models/WeatherLog");
const EmergencyLog = require("../models/EmergencyLog");
const Notification = require("../models/Notification");
const Message = require("../models/Message");
const BoatFile = require("../models/BoatFile");
const ScheduledMessage = require("../models/ScheduledMessage");
const UserSettings = require("../models/UserSettings");
const Location = require("../models/Location");
const { calculateTripDistanceKm } = require("../utils/tripDistance");

const DEMO_DOMAIN = /@demo\.deewaraya\.lk$/i;
const PASSWORD = "Demo@12345";
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

// Deterministic randomness so the demo looks the same every time.
let seed = 20261116;
const rand = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
const between = (a, b) => a + rand() * (b - a);
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const r2 = (n) => Math.round(n * 100) / 100;

// Prices from the existing price feeds (cfhc-fish-data.json / market-data.json).
const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "..", f), "utf8"));
  } catch {
    return {};
  }
};
const FISH = (readJson("cfhc-fish-data.json").fish_prices || []).map((f) => ({ name: f.name, price: f.price_lkr }));
if (!FISH.length) {
  FISH.push(
    { name: "Yellowfin Tuna (කෙලවල්ලා)", price: 1750 },
    { name: "Skipjack Tuna (බලයා)", price: 1050 },
    { name: "Seer Fish (තෝරා)", price: 2400 },
    { name: "Trevally (පරවා)", price: 1500 },
    { name: "Goldstripe Sardinella (සාලයා)", price: 450 }
  );
}
const FUEL = { auto_diesel: 392, kerosene: 285, ...(readJson("market-data.json").fuel || {}) };

const HARBOURS = {
  negombo: { latitude: 7.2083, longitude: 79.8358, name: "Negombo Lagoon harbour" },
  chilaw: { latitude: 7.5758, longitude: 79.7953, name: "Chilaw fishery harbour" },
  beruwala: { latitude: 6.4789, longitude: 79.9828, name: "Beruwala fishery harbour" },
};

const PEOPLE = {
  owner: { name: "Nimal Fernando (Demo)", email: "owner@demo.deewaraya.lk", phone: "0770000101", nic: "197512345601", address: "No. 24, Sea Street, Negombo", role: "owner" },
  d1: { name: "Sunil Perera (Demo)", email: "driver1@demo.deewaraya.lk", phone: "0770000102", nic: "198203456702", address: "Kochchikade, Negombo", role: "driver" },
  d2: { name: "Kasun Silva (Demo)", email: "driver2@demo.deewaraya.lk", phone: "0770000103", nic: "199007890103", address: "Wella Road, Chilaw", role: "driver" },
  d3: { name: "Ruwan Jayasuriya (Demo)", email: "driver3@demo.deewaraya.lk", phone: "0770000104", nic: "198811223304", address: "Maradana, Beruwala", role: "driver" },
};

const BOATS = [
  { key: "b1", driver: "d1", harbour: "negombo", boatName: "Sagara Kumari", registrationNumber: "IMUL-A-0345-NBO", boatType: "Multi-day (IMUL)", modelYear: "2018", engineSerial: "YNM-6LY3-118734", fuelCapacity: 1200, horsepower: 120, engineType: "Inboard diesel", boatStatus: "ACTIVE", fuel: "auto_diesel", litresPerTrip: [160, 260], catchKg: [280, 750], tripHours: [16, 30], rangeKm: [35, 60], trips: 9 },
  { key: "b2", driver: "d2", harbour: "chilaw", boatName: "Muhudu Pubudu", registrationNumber: "OFRP-A-1278-CHW", boatType: "Outboard FRP (OFRP)", modelYear: "2021", engineSerial: "YMH-E25-559201", fuelCapacity: 120, horsepower: 25, engineType: "Outboard kerosene (Yamaha 25)", boatStatus: "ACTIVE", fuel: "kerosene", litresPerTrip: [22, 38], catchKg: [25, 85], tripHours: [6, 10], rangeKm: [8, 18], trips: 16 },
  { key: "b3", driver: "d3", harbour: "beruwala", boatName: "Ranmal Diyawara", registrationNumber: "IDAY-A-0562-BWA", boatType: "One-day (IDAY)", modelYear: "2015", engineSerial: "ISZ-4JB1-330918", fuelCapacity: 450, horsepower: 60, engineType: "Inboard diesel", boatStatus: "MAINTENANCE", fuel: "auto_diesel", litresPerTrip: [70, 110], catchKg: [90, 260], tripHours: [10, 16], rangeKm: [15, 30], trips: 7 },
];

// Out to the fishing ground (west, into the sea), work the area, come back.
const tripPoints = (harbour, start, hours, rangeKm, stepMin) => {
  const bearingDeg = between(240, 300); // west-ish
  const rad = (bearingDeg * Math.PI) / 180;
  const total = Math.max(4, Math.round((hours * 60) / stepMin));
  const pts = [];
  for (let i = 0; i <= total; i += 1) {
    const f = i / total;
    // 0 -> 1 -> 0 distance profile with time spent at the ground
    const d = rangeKm * (f < 0.3 ? f / 0.3 : f > 0.75 ? (1 - f) / 0.25 : 1) + (f > 0.3 && f < 0.75 ? between(-1.5, 1.5) : 0);
    pts.push({
      latitude: Math.round((harbour.latitude + (Math.max(0, d) * Math.cos(rad)) / 111) * 1e6) / 1e6,
      longitude: Math.round((harbour.longitude + (Math.max(0, d) * Math.sin(rad)) / (111 * Math.cos((harbour.latitude * Math.PI) / 180))) * 1e6) / 1e6,
      recordedAt: new Date(start.getTime() + i * stepMin * MIN),
    });
  }
  return pts;
};

const weatherDoc = (boat, by, at, loc, windKts) => {
  const temp = Math.round(between(27, 31));
  const daily = [0, 1, 2, 3].map((d) => {
    const date = new Date(at.getTime() + d * DAY);
    return { date: date.toISOString().slice(0, 10), maxTemp: Math.round(between(29, 32)), minTemp: Math.round(between(24, 26)), rainProbability: Math.round(between(10, 70)) };
  });
  return {
    boat: boat._id,
    boatName: boat.boatName,
    registrationNumber: boat.registrationNumber,
    checkedBy: by._id,
    checkedByName: by.name,
    checkedByRole: by.role,
    location: { latitude: loc.latitude, longitude: loc.longitude, placeName: loc.name || "Off the west coast" },
    weather: {
      temperature: temp,
      humidity: Math.round(between(70, 85)),
      windSpeedKts: windKts,
      windSpeedKmh: r2(windKts * 1.852),
      windDeg: 225,
      windDirection: "SW",
      visibilityKm: 10,
      description: windKts >= 20 ? "strong winds, scattered showers" : "partly cloudy",
      weatherMain: windKts >= 20 ? "Rain" : "Clouds",
      weatherCondition: windKts >= 20 ? "Rainy" : "Cloudy",
      estimatedWaveHeight: r2(windKts / 4.9),
      precipitationProbability: windKts >= 20 ? 80 : 30,
      dailyForecast: daily,
    },
    alerts: windKts >= 20 ? [{ title: "Not safe for fishing", message: `Wind speed is ${windKts} kts.` }] : [],
    createdAt: at,
    updatedAt: at,
  };
};

const makePdf = (file, title, lines) =>
  new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 50 });
    const out = fs.createWriteStream(file);
    doc.pipe(out);
    doc.fontSize(18).text(title, { underline: true }).moveDown();
    doc.fontSize(11);
    lines.forEach((l) => doc.text(l).moveDown(0.4));
    doc.moveDown().fontSize(9).fillColor("#888").text("DEMO DOCUMENT — generated by scripts/seedDemo.js. Not a real licence.");
    doc.end();
    out.on("finish", resolve);
    out.on("error", reject);
  });

async function removeDemo() {
  const users = await User.find({ email: DEMO_DOMAIN }).select("_id").lean();
  const ids = users.map((u) => u._id);
  if (!ids.length) return 0;
  const boats = await Boat.find({ $or: [{ owner: { $in: ids } }, { driver: { $in: ids } }] }).select("_id").lean();
  const boatIds = boats.map((b) => b._id);
  const files = await BoatFile.find({ boat: { $in: boatIds } }).lean();
  files.forEach((f) => fs.promises.unlink(path.join(__dirname, "..", f.url)).catch(() => {}));
  const msgs = await Message.find({ $or: [{ owner: { $in: ids } }, { driver: { $in: ids } }, { recipient: { $in: ids } }, { members: { $in: ids } }] }).select("attachment").lean();
  msgs.forEach((m) => m.attachment?.url && fs.promises.unlink(path.join(__dirname, "..", m.attachment.url)).catch(() => {}));
  await Promise.all([
    Trip.deleteMany({ $or: [{ driver: { $in: ids } }, { boat: { $in: boatIds } }] }),
    DailyFinance.deleteMany({ ownerId: { $in: ids } }),
    WeatherLog.deleteMany({ boat: { $in: boatIds } }),
    EmergencyLog.deleteMany({ $or: [{ ownerId: { $in: ids } }, { driverId: { $in: ids } }] }),
    Notification.deleteMany({ owner: { $in: ids } }),
    Message.deleteMany({ $or: [{ owner: { $in: ids } }, { driver: { $in: ids } }, { recipient: { $in: ids } }, { members: { $in: ids } }] }),
    BoatFile.deleteMany({ boat: { $in: boatIds } }),
    ScheduledMessage.deleteMany({ sender: { $in: ids } }),
    UserSettings.deleteMany({ user: { $in: ids } }),
    Location.deleteMany({ owner: { $in: ids } }),
  ]);
  await Boat.deleteMany({ _id: { $in: boatIds } });
  await User.deleteMany({ _id: { $in: ids } });
  return ids.length;
}

async function createDemo() {
  const now = new Date();
  const hash = await bcrypt.hash(PASSWORD, 10);

  // Clash check: a real account using one of the demo phone/NIC numbers would block creation.
  const clash = await User.findOne({
    email: { $not: DEMO_DOMAIN },
    $or: Object.values(PEOPLE).flatMap((p) => [{ phone: p.phone }, { nic: p.nic }, { name: p.name }]),
  }).lean();
  if (clash) throw new Error(`A real account already uses a demo name/phone/NIC (${clash.email}). Edit PEOPLE in scripts/seedDemo.js.`);

  const users = {};
  for (const [k, p] of Object.entries(PEOPLE)) users[k] = await User.create({ ...p, password: hash });
  for (const u of Object.values(users)) await UserSettings.create({ user: u._id });

  const boats = {};
  for (const b of BOATS) {
    const h = HARBOURS[b.harbour];
    boats[b.key] = await Boat.create({
      owner: users.owner._id,
      driver: users[b.driver]._id,
      boatName: b.boatName,
      registrationNumber: b.registrationNumber,
      boatType: b.boatType,
      modelYear: b.modelYear,
      engineSerial: b.engineSerial,
      fuelCapacity: b.fuelCapacity,
      horsepower: b.horsepower,
      engineType: b.engineType,
      boatStatus: b.boatStatus,
      latitude: h.latitude,
      longitude: h.longitude,
      connectionStatus: "good",
      connectionCheckedAt: now,
    });
  }

  // ---------- trips + daily finance ----------
  let tripCount = 0;
  let financeCount = 0;
  for (const b of BOATS) {
    const boat = boats[b.key];
    const driver = users[b.driver];
    const h = HARBOURS[b.harbour];
    const usedDays = new Set();
    for (let i = 0; i < b.trips; i += 1) {
      const dayOffset = Math.round(between(1, 30));
      if (usedDays.has(dayOffset)) continue;
      usedDays.add(dayOffset);
      const start = new Date(now.getTime() - dayOffset * DAY);
      start.setHours(Math.round(between(3, 6)), Math.round(between(0, 59)), 0, 0);
      const hours = between(...b.tripHours);
      const end = new Date(start.getTime() + hours * HOUR);
      if (end > now) continue;
      const points = tripPoints(h, start, hours, between(...b.rangeKm), b.key === "b1" ? 15 : 5);
      await Trip.create({ driver: driver._id, boat: boat._id, startedAt: start, endedAt: end, durationSeconds: Math.round(hours * 3600), distanceKm: r2(calculateTripDistanceKm(points)), points });
      tripCount += 1;

      // Catch sold the day the boat came back + that trip's expenses.
      const kg = between(...b.catchKg);
      const species = [...FISH].sort(() => rand() - 0.5).slice(0, b.key === "b2" ? 2 : 3);
      const shares = species.map(() => between(0.2, 1));
      const totalShare = shares.reduce((a, c) => a + c, 0);
      const litres = Math.round(between(...b.litresPerTrip));
      const date = new Date(end);
      date.setHours(0, 0, 0, 0);
      await DailyFinance.create({
        ownerId: users.owner._id,
        boatId: boat._id,
        date,
        fishEntries: species.map((f, j) => ({ fishName: f.name, quantity: Math.round((kg * shares[j]) / totalShare), unit: "kg", pricePerUnit: Math.round(f.price * between(0.9, 1.08)) })),
        expenses: [
          { category: "fuel", description: `${litres} L ${b.fuel.replace("_", " ")}`, amount: Math.round(litres * FUEL[b.fuel]), fuelLiters: litres },
          { category: "ice", description: `${Math.ceil(kg / 60)} ice blocks`, amount: Math.ceil(kg / 60) * 650 },
          { category: "driver_salary", description: `${driver.name.replace(" (Demo)", "")} — trip share`, amount: Math.round((kg * 1100 * 0.12) / 100) * 100 },
          ...(rand() < 0.25 ? [{ category: "repair_maintenance", description: pick(["Net repair", "Propeller check", "Engine oil change", "Bilge pump service"]), amount: Math.round(between(2500, 9000) / 100) * 100 }] : []),
        ],
        notes: `${boat.boatName} — ${Math.round(hours)} h trip`,
      });
      financeCount += 1;
    }
  }

  // Sagara Kumari is at sea right now (trip started ~5 hours ago, still running).
  const b1 = boats.b1;
  const liveStart = new Date(now.getTime() - 5 * HOUR);
  const livePts = tripPoints(HARBOURS.negombo, liveStart, 12, 42, 6).filter((p) => p.recordedAt <= new Date(now.getTime() - 2 * MIN));
  const liveTrip = await Trip.create({ driver: users.d1._id, boat: b1._id, startedAt: liveStart, endedAt: null, distanceKm: r2(calculateTripDistanceKm(livePts)), points: livePts });
  const last = livePts[livePts.length - 1];
  await Boat.updateOne({ _id: b1._id }, { signalLocation: { latitude: last.latitude, longitude: last.longitude, accuracy: 12, recordedAt: last.recordedAt, status: "good" }, connectionCheckedAt: now });
  tripCount += 1;

  // ---------- weather checks ----------
  const weatherDocs = [];
  for (const b of BOATS) {
    const boat = boats[b.key];
    const h = HARBOURS[b.harbour];
    for (let d = 3; d >= 1; d -= 1) weatherDocs.push(weatherDoc(boat, users[b.driver], new Date(now.getTime() - d * DAY), h, Math.round(between(8, 15))));
  }
  weatherDocs.push(weatherDoc(boats.b3, users.d3, new Date(now.getTime() - 2 * DAY + 3 * HOUR), HARBOURS.beruwala, 23)); // a rough day
  weatherDocs.push(weatherDoc(b1, users.d1, new Date(now.getTime() - 40 * MIN), { ...last, name: "34 km off Negombo" }, 12));
  await WeatherLog.insertMany(weatherDocs);

  // ---------- emergency (resolved) + notifications ----------
  const sosAt = new Date(now.getTime() - 9 * DAY);
  await EmergencyLog.create({ driverId: users.d2._id, boatId: boats.b2._id, ownerId: users.owner._id, emergencyType: "engine_failure", latitude: 7.55, longitude: 79.71, placeName: "11 km off Chilaw", message: "Outboard stopped, drifting. Towed back by Kalpitiya boat.", status: "safe", resolvedAt: new Date(sosAt.getTime() + 2 * HOUR), createdAt: sosAt });
  await Notification.insertMany([
    { owner: users.owner._id, boat: boats.b2._id, type: "emergency_sos", message: "SOS: Kasun Silva (Demo) reported engine failure on Muhudu Pubudu.", createdAt: sosAt, readAt: sosAt },
    { owner: users.owner._id, boat: boats.b2._id, type: "emergency_safe", message: "Kasun Silva (Demo) marked safe after an emergency on Muhudu Pubudu.", createdAt: new Date(sosAt.getTime() + 2 * HOUR), readAt: new Date(sosAt.getTime() + 3 * HOUR) },
    { owner: users.owner._id, boat: b1._id, type: "connection_warning", status: "poor", message: "Sagara Kumari has a weak signal (poor).", createdAt: new Date(now.getTime() - 3 * HOUR) },
    { owner: users.owner._id, boat: b1._id, type: "connection_recovery", status: "good", message: "Sagara Kumari is back online (good).", createdAt: new Date(now.getTime() - 2.6 * HOUR) },
  ]);

  // ---------- messages ----------
  const owner = users.owner;
  const at = (minsAgo) => new Date(now.getTime() - minsAgo * MIN);
  const chat = (boat, driver, list) =>
    list.map(([minsAgo, from, body]) => ({
      boat: boat._id,
      owner: owner._id,
      driver: driver._id,
      sender: from === "sys" ? null : from === "o" ? owner._id : driver._id,
      senderRole: from === "sys" ? "system" : from === "o" ? "owner" : "driver",
      readBy: [owner._id, driver._id],
      deliveredAt: at(minsAgo - 1),
      readAt: from === "sys" ? null : at(minsAgo - 2),
      createdAt: at(minsAgo),
      updatedAt: at(minsAgo),
      kind: "text",
      ...body,
    }));

  const msgs = [
    ...chat(b1, users.d1, [
      [24 * 60 + 40, "o", { text: "Sunil, are you going out tomorrow? Weather looks fine." }],
      [24 * 60 + 25, "d", { text: "Yes, leaving around 4 am. Ice is loaded." }],
      [300, "sys", { text: "🚤 Trip started by Sunil Perera (Demo).", meta: { key: "tripStarted", params: { name: "Sunil Perera (Demo)" } } }],
      [298, "d", { kind: "quick", quickKey: "leaving", text: "Leaving harbour now" }],
      [180, "d", { kind: "quick", quickKey: "reached", text: "Reached the fishing ground" }],
      [178, "o", { text: "👍 Good. Tell me when you start hauling.", reactions: [{ user: users.d1._id, emoji: "✅" }] }],
      [95, "d", { kind: "location", location: { latitude: last.latitude, longitude: last.longitude, placeName: "Fishing ground, west of Negombo" } }],
      [60, "d", { kind: "catch", catch: { fishName: FISH[0].name.split(" (")[0], quantityKg: 180 }, text: "" }],
      [58, "o", { text: "Nice catch! Price is good at Negombo today.", reactions: [{ user: users.d1._id, emoji: "❤️" }] }],
      [40, "sys", { text: "⚠️ Wind is picking up in the afternoon — keep an eye on the weather.", important: true }],
      [12, "d", { text: "Sea is calm here. Will haul once more and come back by evening." }],
    ]),
    ...chat(boats.b2, users.d2, [
      [9 * 24 * 60, "d", { kind: "sos", text: "engine failure — Outboard stopped, drifting.", location: { latitude: 7.55, longitude: 79.71, placeName: "11 km off Chilaw" }, important: true }],
      [9 * 24 * 60 - 115, "sys", { text: "✅ Kasun Silva (Demo) marked safe.", meta: { key: "markedSafe", params: { name: "Kasun Silva (Demo)" } }, important: true }],
      [26 * 60, "o", { text: "Kasun, the mechanic checked the outboard. It's fine now." }],
      [25 * 60, "d", { kind: "quick", quickKey: "ok", text: "OK, noted" }],
      [8 * 60, "sys", { text: "⚓ Trip ended — 8 h 10 min, 21.4 km.", meta: { key: "tripEnded", params: { minutes: 490, km: 21.4 } } }],
      [7 * 60 + 50, "d", { kind: "catch", catch: { fishName: "Goldstripe Sardinella", quantityKg: 62 }, text: "" }],
    ]),
    ...chat(boats.b3, users.d3, [
      [3 * 24 * 60, "o", { text: "Ruwan, the boat is in the yard for the hull repair until Friday." }],
      [3 * 24 * 60 - 30, "d", { text: "හරි, මම සිකුරාදා උදේ එන්නම්." }],
    ]),
  ];
  // Group chat: owner + all three drivers
  const members = [owner._id, users.d1._id, users.d2._id, users.d3._id];
  const group = (minsAgo, from, text, extra = {}) => ({ group: owner._id, owner: owner._id, members, sender: from._id, senderRole: from.role, kind: "text", text, readBy: members, deliveredAt: at(minsAgo - 1), readAt: at(minsAgo - 2), createdAt: at(minsAgo), updatedAt: at(minsAgo), ...extra });
  msgs.push(
    group(2 * 24 * 60, owner, "Everyone: fuel price went up. Please note the litres on every trip.", { pinned: true, pinnedAt: at(2 * 24 * 60) }),
    group(2 * 24 * 60 - 20, users.d2, "Noted 👍", { reactions: [{ user: owner._id, emoji: "👍" }] }),
    group(2 * 24 * 60 - 15, users.d1, "Noted. I'll write it in the catch report."),
    group(30, users.d2, "Is anyone going near Kalpitiya tomorrow? I need a spare propeller.")
  );
  await Message.insertMany(msgs);

  // ---------- boat documents (demo PDFs) ----------
  const dir = path.join(__dirname, "..", "uploads", "boat-files");
  fs.mkdirSync(dir, { recursive: true });
  const docs = [
    { boat: b1, name: "Fishing licence 2026", category: "licence", expiresAt: new Date(now.getTime() + 18 * DAY) },
    { boat: b1, name: "Boat registration certificate", category: "boat_document", expiresAt: null },
    { boat: boats.b2, name: "Fishing licence 2026", category: "licence", expiresAt: new Date(now.getTime() + 210 * DAY) },
    { boat: boats.b3, name: "Insurance policy", category: "insurance", expiresAt: new Date(now.getTime() - 5 * DAY) },
  ];
  for (const d of docs) {
    const file = `demo-${d.boat.registrationNumber}-${d.category}-${Date.now()}-${Math.round(rand() * 1e6)}.pdf`;
    await makePdf(path.join(dir, file), d.name, [`Boat: ${d.boat.boatName}`, `Registration: ${d.boat.registrationNumber}`, `Owner: ${owner.name}`, d.expiresAt ? `Valid until: ${d.expiresAt.toISOString().slice(0, 10)}` : "No expiry"]);
    const size = fs.statSync(path.join(dir, file)).size;
    await BoatFile.create({ boat: d.boat._id, owner: owner._id, uploadedBy: owner._id, name: d.name, category: d.category, expiresAt: d.expiresAt, url: `/uploads/boat-files/${file}`, mimeType: "application/pdf", size });
  }

  return { users: Object.keys(users).length, boats: BOATS.length, trips: tripCount, financeDays: financeCount, weather: weatherDocs.length, messages: msgs.length, files: docs.length, liveTrip: String(liveTrip._id) };
}

(async () => {
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI is not set in server/.env");
  await mongoose.connect(process.env.MONGO_URI, { family: 4 });
  const removed = await removeDemo();
  if (process.argv.includes("--remove")) {
    console.log(removed ? `Removed demo data (${removed} demo accounts and everything linked to them).` : "No demo data found.");
  } else {
    const r = await createDemo();
    console.log("Demo data ready:", r);
    console.log(`\nLog in with password ${PASSWORD}:\n  owner@demo.deewaraya.lk\n  driver1@demo.deewaraya.lk (at sea now)\n  driver2@demo.deewaraya.lk\n  driver3@demo.deewaraya.lk`);
  }
  await mongoose.disconnect();
})().catch(async (e) => {
  console.error("❌", e.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
