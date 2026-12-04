// Trucks, maintenance history and fuel records.
const { Truck, TruckMaintenance, TruckFuelRecord, DeliveryAssignment, DriverProfile } = require("../../models/transport");
const h = require("../../services/transport/helpers");
const { audit } = require("../../services/transport/audit");
const { TRUCK_CONDITIONS, TRUCK_AVAILABILITY, FUEL_TYPES, ROLES, ACTIVE_DELIVERY_STATUSES } = require("../../services/transport/constants");

const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

const truckBody = (b, partial = false) =>
  clean({
    registrationNumber: h.str(b.registrationNumber, "registrationNumber", { required: !partial, max: 20 }),
    model: h.str(b.model, "model", { required: !partial, max: 60 }),
    truckType: h.str(b.truckType, "truckType", { required: !partial, max: 60 }),
    maxCapacityKg: h.num(b.maxCapacityKg, "maxCapacityKg", { required: !partial, allowZero: false, max: 100000 }),
    refrigerated: b.refrigerated === undefined ? undefined : Boolean(b.refrigerated),
    condition: h.str(b.condition, "condition", { required: false, oneOf: TRUCK_CONDITIONS }),
    fuelType: h.str(b.fuelType, "fuelType", { required: !partial, oneOf: FUEL_TYPES }),
    fuelTankCapacityL: h.num(b.fuelTankCapacityL, "fuelTankCapacityL", { required: !partial, allowZero: false, max: 2000 }),
    currentFuelL: h.num(b.currentFuelL, "currentFuelL", { required: false, max: 2000 }),
    fuelEfficiencyKmPerL: h.num(b.fuelEfficiencyKmPerL, "fuelEfficiencyKmPerL", { required: false, max: 100 }),
    odometerKm: h.num(b.odometerKm, "odometerKm", { required: false }),
    lastMaintenanceDate: h.date(b.lastMaintenanceDate, "lastMaintenanceDate", { required: false }),
    nextMaintenanceDate: h.date(b.nextMaintenanceDate, "nextMaintenanceDate", { required: false }),
    availability: h.str(b.availability, "availability", { required: false, oneOf: TRUCK_AVAILABILITY }),
    homeHarbour: b.homeHarbour === undefined ? undefined : b.homeHarbour ? h.objectId(b.homeHarbour, "homeHarbour") : null,
    notes: h.str(b.notes, "notes", { required: false, max: 1000 }),
  });

exports.listTrucks = async (req, res) => {
  const filter = {};
  if (req.query.condition) filter.condition = h.str(req.query.condition, "condition", { oneOf: TRUCK_CONDITIONS });
  if (req.query.availability) filter.availability = h.str(req.query.availability, "availability", { oneOf: TRUCK_AVAILABILITY });
  if (req.query.refrigerated !== undefined) filter.refrigerated = req.query.refrigerated === "true";
  if (req.query.minCapacityKg) filter.maxCapacityKg = { $gte: h.num(req.query.minCapacityKg, "minCapacityKg") };
  if (req.query.search) filter.registrationNumber = { $regex: String(req.query.search).replace(/[^\w-]/g, ""), $options: "i" };
  const p = h.paginate(req.query, { sortable: ["registrationNumber", "maxCapacityKg", "condition", "createdAt", "nextMaintenanceDate"], defaultSort: "registrationNumber" });
  const [items, total] = await Promise.all([
    Truck.find(filter).populate("homeHarbour", "name code").sort(p.sort).skip(p.skip).limit(p.limit).lean(),
    Truck.countDocuments(filter),
  ]);
  const now = new Date();
  const enriched = items.map((t) => ({
    ...t,
    fuelPercent: t.fuelTankCapacityL ? h.round2((t.currentFuelL / t.fuelTankCapacityL) * 100) : null,
    maintenanceOverdue: Boolean(t.nextMaintenanceDate && new Date(t.nextMaintenanceDate) < now),
  }));
  res.json(h.pageResult(enriched, total, p));
};

exports.getTruck = async (req, res) => {
  const truck = await Truck.findById(h.objectId(req.params.id, "id")).populate("homeHarbour", "name code").lean();
  if (!truck) throw h.notFound("Truck");
  if (req.user.role === ROLES.DRIVER) {
    const profile = await DriverProfile.findOne({ user: req.user._id }).lean();
    const onDelivery = await DeliveryAssignment.exists({ truck: truck._id, driver: req.user._id });
    if (String(profile?.assignedTruck) !== String(truck._id) && !onDelivery) throw h.notFound("Truck");
  }
  const [maintenance, fuel, deliveries] = await Promise.all([
    TruckMaintenance.find({ truck: truck._id }).sort("-performedAt").limit(50).populate("recordedBy", "name").lean(),
    TruckFuelRecord.find({ truck: truck._id }).sort("-recordedAt").limit(50).lean(),
    DeliveryAssignment.find({ truck: truck._id }).sort("-scheduledStart").limit(20).populate("driver", "name").lean(),
  ]);
  res.json({ success: true, data: { ...truck, maintenance, fuel, deliveries } });
};

exports.createTruck = async (req, res) => {
  const truck = await Truck.create(truckBody(req.body));
  await audit(req, { action: "truck.create", entityType: "Truck", entityId: truck._id, after: truck });
  res.status(201).json({ success: true, data: truck });
};

exports.updateTruck = async (req, res) => {
  const truck = await Truck.findById(h.objectId(req.params.id, "id"));
  if (!truck) throw h.notFound("Truck");
  const data = truckBody(req.body, true);
  if (data.currentFuelL != null && data.currentFuelL > (data.fuelTankCapacityL ?? truck.fuelTankCapacityL)) {
    throw h.badRequest("currentFuelL cannot exceed the tank capacity");
  }
  if (data.condition && ["Under Repair", "Unavailable"].includes(data.condition)) {
    const active = await DeliveryAssignment.exists({ truck: truck._id, status: { $in: ACTIVE_DELIVERY_STATUSES } });
    if (active) throw h.conflict("Truck has an active/scheduled delivery. Reassign that delivery first.");
  }
  const before = truck.toObject();
  truck.set(data);
  await truck.save();
  await audit(req, { action: "truck.update", entityType: "Truck", entityId: truck._id, before, after: truck });
  res.json({ success: true, data: truck });
};

exports.addMaintenance = async (req, res) => {
  const truck = await Truck.findById(h.objectId(req.params.id, "id"));
  if (!truck) throw h.notFound("Truck");
  const b = req.body;
  const rec = await TruckMaintenance.create({
    truck: truck._id,
    type: h.str(b.type, "type", { oneOf: ["service", "repair", "inspection", "breakdown", "other"] }),
    description: h.str(b.description, "description", { max: 1000 }),
    cost: h.num(b.cost, "cost", { required: false }) || 0,
    performedAt: h.date(b.performedAt, "performedAt"),
    nextDueDate: h.date(b.nextDueDate, "nextDueDate", { required: false }) || null,
    conditionAfter: h.str(b.conditionAfter, "conditionAfter", { required: false, oneOf: TRUCK_CONDITIONS }) || null,
    recordedBy: req.user._id,
  });
  truck.lastMaintenanceDate = rec.performedAt;
  if (rec.nextDueDate) truck.nextMaintenanceDate = rec.nextDueDate;
  if (rec.conditionAfter) truck.condition = rec.conditionAfter;
  await truck.save();
  await audit(req, { action: "truck.maintenance", entityType: "Truck", entityId: truck._id, after: rec });
  res.status(201).json({ success: true, data: rec });
};

// Fuel gauge reading or purchase not tied to a delivery expense (deliveries record fuel via expenses).
exports.addFuelRecord = async (req, res) => {
  const truck = await Truck.findById(h.objectId(req.params.id, "id"));
  if (!truck) throw h.notFound("Truck");
  if (req.user.role === ROLES.DRIVER) {
    const profile = await DriverProfile.findOne({ user: req.user._id });
    const onDelivery = await DeliveryAssignment.exists({ truck: truck._id, driver: req.user._id, status: { $in: ACTIVE_DELIVERY_STATUSES } });
    if (String(profile?.assignedTruck) !== String(truck._id) && !onDelivery) throw h.forbidden("This is not your truck");
  }
  const b = req.body;
  const kind = h.str(b.kind, "kind", { oneOf: ["purchase", "manual_reading"] });
  const litres = h.num(b.litres, "litres", { max: truck.fuelTankCapacityL });
  const pricePerLitre = kind === "purchase" ? h.num(b.pricePerLitre, "pricePerLitre", { allowZero: false }) : null;
  const rec = await TruckFuelRecord.create({
    truck: truck._id,
    kind,
    litres,
    pricePerLitre,
    totalCost: pricePerLitre ? h.round2(litres * pricePerLitre) : null,
    odometerKm: h.num(b.odometerKm, "odometerKm", { required: false }) ?? null,
    photos: h.photoPaths(req),
    recordedBy: req.user._id,
  });
  truck.currentFuelL = kind === "purchase" ? Math.min(truck.fuelTankCapacityL, h.round2(truck.currentFuelL + litres)) : litres;
  if (rec.odometerKm) truck.odometerKm = rec.odometerKm;
  await truck.save();
  res.status(201).json({ success: true, data: rec, truck });
};
