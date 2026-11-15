// Truck + driver recommendation for a delivery.
// scoreTruck is pure (unit tested); recommendForOrder loads data and applies it.
const { round2 } = require("./helpers");
const { BLOCKED_TRUCK_CONDITIONS, ACTIVE_DELIVERY_STATUSES } = require("./constants");

const CONDITION_POINTS = { Excellent: 20, Good: 15, "Needs Maintenance": 2 };

const scoreTruck = (truck, ctx) => {
  const { requiredKg, distanceKm, longDistanceKm, needsRefrigeration, scheduledEnd, busyTruckIds } = ctx;
  const reasons = [];
  const warnings = [];
  const blockers = [];
  let score = 0;

  // ---- hard rules ----
  if (BLOCKED_TRUCK_CONDITIONS.includes(truck.condition)) blockers.push(`Condition is "${truck.condition}"`);
  if (truck.availability === "unavailable" || truck.availability === "maintenance") {
    blockers.push(`Truck availability is "${truck.availability}"`);
  }
  if (truck.maxCapacityKg < requiredKg) {
    blockers.push(`Capacity ${truck.maxCapacityKg} kg is below the required ${requiredKg} kg`);
  }
  if (busyTruckIds.has(String(truck._id))) blockers.push("Already assigned to an overlapping delivery");

  // ---- capacity fit: prefer trucks that are well used without being overloaded ----
  const utilisation = truck.maxCapacityKg > 0 ? requiredKg / truck.maxCapacityKg : 0;
  score += Math.round(Math.min(utilisation, 1) * 30);
  reasons.push(`Load uses ${round2(utilisation * 100)}% of ${truck.maxCapacityKg} kg capacity`);

  // ---- condition ----
  score += CONDITION_POINTS[truck.condition] || 0;
  if (truck.condition === "Needs Maintenance") warnings.push("Truck is flagged as needing maintenance");
  else if (CONDITION_POINTS[truck.condition]) reasons.push(`Condition: ${truck.condition}`);

  // ---- refrigeration ----
  const isLong = distanceKm != null && distanceKm >= longDistanceKm;
  if (truck.refrigerated) {
    score += isLong ? 30 : needsRefrigeration ? 15 : 5;
    reasons.push(isLong ? "Refrigerated — prioritised for long-distance delivery" : "Refrigerated");
  } else if (isLong) {
    score -= 25;
    warnings.push(`Not refrigerated, but the trip is long distance (≥ ${longDistanceKm} km)`);
  } else if (needsRefrigeration) {
    score -= 10;
    warnings.push("Not refrigerated, and the ordered fish requires refrigeration");
  }

  // ---- fuel (needs a recorded efficiency; never guessed) ----
  if (distanceKm != null && truck.fuelEfficiencyKmPerL) {
    const neededL = round2((distanceKm * 2) / truck.fuelEfficiencyKmPerL); // round trip
    if (truck.currentFuelL >= neededL) {
      score += 10;
      reasons.push(`Fuel ${truck.currentFuelL} L covers the ~${neededL} L round trip`);
    } else if (truck.fuelTankCapacityL >= neededL) {
      warnings.push(`Needs refuelling: has ${truck.currentFuelL} L, round trip needs ~${neededL} L`);
    } else {
      score -= 5;
      warnings.push(`Round trip (~${neededL} L) exceeds tank capacity; a refuel stop is required`);
    }
  } else {
    warnings.push("Fuel sufficiency unknown (distance or truck fuel efficiency not recorded)");
  }

  // ---- maintenance due during the delivery ----
  if (truck.nextMaintenanceDate && scheduledEnd && new Date(truck.nextMaintenanceDate) <= new Date(scheduledEnd)) {
    score -= 10;
    warnings.push("Scheduled maintenance falls due before this delivery ends");
  }

  return { eligible: blockers.length === 0, score, reasons, warnings, blockers };
};

// Finds trucks/drivers already booked in [start, end).
const overlappingFilter = (start, end, excludeDeliveryId) => ({
  status: { $in: ACTIVE_DELIVERY_STATUSES },
  scheduledStart: { $lt: end },
  scheduledEnd: { $gt: start },
  ...(excludeDeliveryId ? { _id: { $ne: excludeDeliveryId } } : {}),
});

const recommendForOrder = async ({ order, scheduledStart, scheduledEnd, distanceKm, models, settings }) => {
  const { Truck, DriverProfile, DeliveryAssignment, FishType } = models;
  const busy = await DeliveryAssignment.find(overlappingFilter(scheduledStart, scheduledEnd)).select("truck driver").lean();
  const busyTruckIds = new Set(busy.map((b) => String(b.truck)));
  const busyDriverIds = new Set(busy.map((b) => String(b.driver)));

  const fishTypes = await FishType.find({ _id: { $in: order.items.map((i) => i.fishType) } }).lean();
  const needsRefrigeration = fishTypes.some((f) => f.requiresRefrigeration);

  const ctx = {
    requiredKg: order.totalQuantityKg,
    distanceKm,
    longDistanceKm: settings.longDistanceKm,
    needsRefrigeration,
    scheduledStart,
    scheduledEnd,
    busyTruckIds,
  };

  const deliveryDay = new Date(scheduledEnd);
  const drivers = await DriverProfile.find({}).populate("user", "name phone email role").lean();
  const driverOptions = drivers
    .filter((d) => d.user && d.user.role === "truck_driver")
    .map((d) => {
      const blockers = [];
      const warnings = [];
      if (d.availability === "unavailable") blockers.push("Driver is marked unavailable");
      if (d.availability === "off_duty") warnings.push("Driver is currently offline (off duty)");
      if (busyDriverIds.has(String(d.user._id))) blockers.push("Driver has an overlapping delivery");
      if (new Date(d.licenceExpiry) < deliveryDay) blockers.push("Driving licence expires before the delivery date");
      return {
        driverId: d.user._id,
        name: d.user.name,
        phone: d.user.phone,
        assignedTruck: d.assignedTruck,
        availability: d.availability,
        licenceExpiry: d.licenceExpiry,
        eligible: blockers.length === 0,
        blockers,
        warnings,
      };
    });

  const trucks = await Truck.find({}).lean();
  const recommendations = trucks
    .map((t) => {
      const result = scoreTruck(t, ctx);
      // Prefer the driver normally assigned to this truck.
      const eligibleDrivers = driverOptions.filter((d) => d.eligible);
      const preferred = eligibleDrivers.find((d) => String(d.assignedTruck) === String(t._id));
      if (preferred) {
        result.score += 5;
        result.reasons.push(`Regular driver ${preferred.name} is available`);
      }
      if (!eligibleDrivers.length) result.warnings.push("No driver is available for this time window");
      return {
        truck: {
          _id: t._id,
          registrationNumber: t.registrationNumber,
          model: t.model,
          truckType: t.truckType,
          maxCapacityKg: t.maxCapacityKg,
          refrigerated: t.refrigerated,
          condition: t.condition,
          currentFuelL: t.currentFuelL,
          fuelTankCapacityL: t.fuelTankCapacityL,
        },
        suggestedDriverId: preferred ? preferred.driverId : eligibleDrivers[0]?.driverId || null,
        ...result,
      };
    })
    .sort((a, b) => Number(b.eligible) - Number(a.eligible) || b.score - a.score);

  return {
    requiredKg: order.totalQuantityKg,
    distanceKm,
    isLongDistance: distanceKm != null && distanceKm >= settings.longDistanceKm,
    needsRefrigeration,
    window: { scheduledStart, scheduledEnd },
    trucks: recommendations,
    drivers: driverOptions.sort((a, b) => Number(b.eligible) - Number(a.eligible)),
  };
};

module.exports = { scoreTruck, recommendForOrder, overlappingFilter };
