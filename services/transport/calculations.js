// Pure calculation functions for the transport module. No database access, so they are unit-tested
// in tests/transportCalculations.test.js. All inputs are actual recorded values; nothing is invented.
const { round2, sum } = require("./helpers");

const TOL = 0.01; // kg rounding tolerance for equality checks

const pct = (part, whole) => (whole > 0 ? round2((part / whole) * 100) : 0);

// ---------- Damage / missing ----------

// Checks one buyer verification line against the loaded quantity.
// Rule: Loaded = Good + Damaged + Missing, Received = Good + Damaged, Rejected <= Good.
const validateVerificationItem = (item, loadedKg) => {
  const errors = [];
  const { receivedKg, goodKg, damagedKg, missingKg, rejectedKg = 0 } = item;
  const name = item.fishName || "item";
  if (Math.abs(goodKg + damagedKg + missingKg - loadedKg) > TOL) {
    errors.push(
      `${name}: good (${goodKg}) + damaged (${damagedKg}) + missing (${missingKg}) must equal loaded quantity (${loadedKg} kg)`
    );
  }
  if (Math.abs(goodKg + damagedKg - receivedKg) > TOL) {
    errors.push(`${name}: received (${receivedKg}) must equal good (${goodKg}) + damaged (${damagedKg})`);
  }
  if (rejectedKg - goodKg > TOL) {
    errors.push(`${name}: rejected good-quality fish (${rejectedKg}) cannot exceed good quantity (${goodKg})`);
  }
  return errors;
};

// One assessment line. Damaged and missing are kept as separate categories throughout.
const computeAssessmentItem = ({ fishType, fishName, pricePerKg, loadedKg, goodKg, damagedKg, missingKg, rejectedKg = 0 }) => {
  const acceptedKg = round2(goodKg - rejectedKg);
  return {
    fishType,
    fishName,
    pricePerKg: round2(pricePerKg),
    loadedKg: round2(loadedKg),
    goodKg: round2(goodKg),
    damagedKg: round2(damagedKg),
    missingKg: round2(missingKg),
    rejectedKg: round2(rejectedKg),
    acceptedKg,
    damagePercent: pct(damagedKg, loadedKg),
    missingPercent: pct(missingKg, loadedKg),
    damageValue: round2(damagedKg * pricePerKg),
    missingValue: round2(missingKg * pricePerKg),
    acceptedValue: round2(acceptedKg * pricePerKg),
    rejectedValue: round2(rejectedKg * pricePerKg),
  };
};

const computeAssessment = (lines) => {
  const items = lines.map(computeAssessmentItem);
  const loadedKg = sum(items, (i) => i.loadedKg);
  const damagedKg = sum(items, (i) => i.damagedKg);
  const missingKg = sum(items, (i) => i.missingKg);
  const totals = {
    loadedKg,
    goodKg: sum(items, (i) => i.goodKg),
    damagedKg,
    missingKg,
    rejectedKg: sum(items, (i) => i.rejectedKg),
    acceptedKg: sum(items, (i) => i.acceptedKg),
    damagePercent: pct(damagedKg, loadedKg),
    missingPercent: pct(missingKg, loadedKg),
    damageValue: sum(items, (i) => i.damageValue),
    missingValue: sum(items, (i) => i.missingValue),
    acceptedValue: sum(items, (i) => i.acceptedValue),
    rejectedValue: sum(items, (i) => i.rejectedValue),
  };
  return { items, totals };
};

// Compares the three independent sources. Any difference above tolerance flags manager review.
const detectDiscrepancies = ({ loadingItems = [], driverItems = [], buyerItems = [], toleranceKg = 0 }) => {
  const key = (i) => String(i.fishType?._id || i.fishType);
  const loadMap = new Map(loadingItems.map((i) => [key(i), i]));
  const driverMap = new Map(driverItems.map((i) => [key(i), i]));
  const details = [];
  const tol = Math.max(toleranceKg, TOL);

  for (const b of buyerItems) {
    const k = key(b);
    const loaded = loadMap.get(k);
    const drv = driverMap.get(k);
    const loadedKg = loaded ? loaded.loadedKg : null;
    if (!loaded) {
      details.push({ fishName: b.fishName, field: "not_loaded", driverKg: null, buyerKg: b.receivedKg, loadedKg: null, differenceKg: b.receivedKg });
      continue;
    }
    if (drv) {
      const diff = round2(Math.abs(drv.damagedKg - b.damagedKg));
      if (diff > tol) {
        details.push({ fishName: b.fishName, field: "damagedKg", driverKg: drv.damagedKg, buyerKg: b.damagedKg, loadedKg, differenceKg: diff });
      }
      const loadDiff = round2(Math.abs(drv.loadedKg - loaded.loadedKg));
      if (loadDiff > tol) {
        details.push({ fishName: b.fishName, field: "driverLoadedKg", driverKg: drv.loadedKg, buyerKg: null, loadedKg, differenceKg: loadDiff });
      }
    }
    // Missing fish is always worth a manager look when it exceeds tolerance: the driver can't report it.
    if (b.missingKg > tol) {
      details.push({ fishName: b.fishName, field: "missingKg", driverKg: null, buyerKg: b.missingKg, loadedKg, differenceKg: b.missingKg });
    }
  }
  return { flagged: details.length > 0, details };
};

// ---------- Fuel & transport cost ----------

const computeFuel = ({ startL, purchasedL = 0, endL, pricePerLitre }) => {
  const consumedL = round2(startL + purchasedL - endL);
  if (consumedL < 0) {
    throw new Error("Fuel consumed cannot be negative: check the start, purchased and end fuel readings");
  }
  return { consumedL, cost: round2(consumedL * pricePerLitre) };
};

// Expenses: only "approved" ones count. "shared" journey costs count once, inside delivery cost.
const computeCosts = (expenses, { loadedKg = 0, distanceKm = 0 } = {}) => {
  const approved = expenses.filter((e) => e.status === "approved");
  const group = (list) =>
    list.reduce((acc, e) => {
      acc[e.category] = round2((acc[e.category] || 0) + e.amount);
      return acc;
    }, {});
  const deliveryList = approved.filter((e) => e.scope === "delivery" || e.scope === "shared");
  const returnList = approved.filter((e) => e.scope === "return");
  const deliveryCost = sum(deliveryList, (e) => e.amount);
  const returnCost = sum(returnList, (e) => e.amount);
  return {
    delivery: { byCategory: group(deliveryList), total: deliveryCost },
    shared: { total: sum(approved.filter((e) => e.scope === "shared"), (e) => e.amount) },
    return: { byCategory: group(returnList), total: returnCost },
    deliveryCost,
    returnCost,
    totalTransportCost: round2(deliveryCost + returnCost),
    costPerKg: loadedKg > 0 ? round2(deliveryCost / loadedKg) : null,
    costPerKm: distanceKm > 0 ? round2(deliveryCost / distanceKm) : null,
    pendingApprovalTotal: sum(expenses.filter((e) => e.status === "submitted"), (e) => e.amount),
    approvedCount: approved.length,
  };
};

// ---------- Invoice & payment ----------

const computeInvoiceTotals = (lines, adjustments = []) => {
  const ok = adjustments.filter((a) => a.approved !== false);
  const of = (kind) => sum(ok.filter((a) => a.kind === kind), (a) => a.amount);
  const acceptedValue = sum(lines, (l) => l.acceptedValue);
  const additionalCharges = of("charge");
  const discounts = of("discount");
  const refunds = of("refund");
  const finalPayable = round2(acceptedValue + additionalCharges - discounts - refunds);
  if (finalPayable < -TOL) {
    throw new Error("Discounts and refunds cannot exceed the accepted fish value plus approved charges");
  }
  return {
    loadedKg: sum(lines, (l) => l.loadedKg),
    acceptedKg: sum(lines, (l) => l.acceptedKg),
    damagedKg: sum(lines, (l) => l.damagedKg),
    missingKg: sum(lines, (l) => l.missingKg),
    acceptedValue,
    additionalCharges,
    discounts,
    refunds,
    finalPayable: Math.max(0, finalPayable),
  };
};

const computePaymentStatus = ({ finalPayable, amountPaid = 0, amountRefunded = 0, dueDate = null, now = new Date() }) => {
  const net = round2(amountPaid - amountRefunded);
  if (amountRefunded > 0 && net <= 0) return "Refunded";
  if (net >= finalPayable - TOL) return "Paid";
  if (dueDate && new Date(dueDate) < now) return "Overdue";
  if (net > 0) return "Partially Paid";
  return "Pending";
};

// ---------- Financial loss ----------

// Net Delivery Loss = Damaged + Missing + Delivery Cost + Return Cost + Other Approved Losses
//                     - Recoveries - Insurance - Supplier Compensation.
// Buyer refunds are NOT added: the buyer is only invoiced for accepted fish, so the value of damaged /
// missing fish already captures that revenue loss. Adding refunds too would double-count it.
const computeLoss = ({
  damagedValue = 0,
  missingValue = 0,
  deliveryCost = 0,
  returnCost = 0,
  otherApprovedLosses = 0,
  recoveries = 0,
  insuranceCompensation = 0,
  supplierCompensation = 0,
}) => {
  const grossLoss = round2(damagedValue + missingValue + deliveryCost + returnCost + otherApprovedLosses);
  const totalRecovered = round2(recoveries + insuranceCompensation + supplierCompensation);
  const fishLoss = round2(damagedValue + missingValue);
  const warnings = [];
  if (totalRecovered > grossLoss + TOL) {
    warnings.push("Recoveries and compensation exceed the gross loss; please re-check the entered values");
  }
  return {
    damagedValue: round2(damagedValue),
    missingValue: round2(missingValue),
    fishLoss,
    deliveryCost: round2(deliveryCost),
    returnCost: round2(returnCost),
    totalTransportationCost: round2(deliveryCost + returnCost),
    otherApprovedLosses: round2(otherApprovedLosses),
    grossLoss,
    recoveries: round2(recoveries),
    insuranceCompensation: round2(insuranceCompensation),
    supplierCompensation: round2(supplierCompensation),
    totalRecovered,
    netLoss: round2(grossLoss - totalRecovered),
    warnings,
  };
};

// Splits the net loss by the approved responsibility.
const allocateResponsibility = (netLoss, { party, shares = [] }) => {
  if (!party || party === "Undetermined") {
    throw new Error("Responsibility must be determined before the loss can be allocated");
  }
  if (party !== "Shared Responsibility") {
    return [{ party, percent: 100, amount: round2(netLoss) }];
  }
  if (!shares.length) throw new Error("Shared responsibility needs at least two parties with percentages");
  const total = sum(shares, (s) => s.percent);
  if (Math.abs(total - 100) > TOL) throw new Error(`Responsibility percentages must total 100 (got ${total})`);
  if (shares.some((s) => s.party === "Shared Responsibility" || s.party === "Undetermined")) {
    throw new Error("Each share must name a specific party");
  }
  // Give any rounding remainder to the last share so the parts always add up to netLoss.
  let allocated = 0;
  return shares.map((s, idx) => {
    const amount = idx === shares.length - 1 ? round2(netLoss - allocated) : round2((netLoss * s.percent) / 100);
    allocated = round2(allocated + amount);
    return { party: s.party, percent: s.percent, amount };
  });
};

module.exports = {
  validateVerificationItem,
  computeAssessmentItem,
  computeAssessment,
  detectDiscrepancies,
  computeFuel,
  computeCosts,
  computeInvoiceTotals,
  computePaymentStatus,
  computeLoss,
  allocateResponsibility,
};
