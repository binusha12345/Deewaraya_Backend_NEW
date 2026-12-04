// Shared enums for the Fish Transportation module.
// Mobile apps and the web dashboard read these via GET /api/transport/meta/enums.

const ROLES = {
  BUYER: "buyer",
  DRIVER: "truck_driver",
  MANAGER: "transport_manager",
  OWNER: "owner",
};

const ORDER_STATUS = {
  PENDING: "Pending",
  APPROVED: "Approved",
  PREPARING: "Preparing",
  WAITING_TRUCK: "Waiting for Truck Assignment",
  TRUCK_ASSIGNED: "Truck Assigned",
  LOADING: "Loading",
  IN_TRANSIT: "In Transit",
  ARRIVED: "Arrived at Destination",
  AWAITING_VERIFICATION: "Awaiting Buyer Verification",
  PARTIALLY_ACCEPTED: "Partially Accepted",
  COMPLETED: "Completed",
  REJECTED: "Rejected",
  CANCELLED: "Cancelled",
};

const DELIVERY_STATUS = {
  NOT_STARTED: "Not Started",
  LOADING: "Loading",
  STARTED: "Started",
  IN_TRANSIT: "In Transit",
  DELAYED: "Delayed",
  ARRIVED: "Arrived",
  COMPLETED: "Completed",
  CANCELLED: "Cancelled",
};

// Deliveries in these states hold the truck & driver (used for overlap checks).
const ACTIVE_DELIVERY_STATUSES = [
  DELIVERY_STATUS.NOT_STARTED,
  DELIVERY_STATUS.LOADING,
  DELIVERY_STATUS.STARTED,
  DELIVERY_STATUS.IN_TRANSIT,
  DELIVERY_STATUS.DELAYED,
  DELIVERY_STATUS.ARRIVED,
];

const TRUCK_CONDITIONS = ["Excellent", "Good", "Needs Maintenance", "Under Repair", "Unavailable"];
const BLOCKED_TRUCK_CONDITIONS = ["Under Repair", "Unavailable"];
const TRUCK_AVAILABILITY = ["available", "in_use", "maintenance", "unavailable"];
const DRIVER_AVAILABILITY = ["available", "on_delivery", "off_duty", "unavailable"];
const FUEL_TYPES = ["auto_diesel", "super_diesel", "petrol_92", "petrol_95", "electric", "other"];

const DAMAGE_REASONS = [
  "Temperature-related spoilage",
  "Improper storage",
  "Physical damage",
  "Poor packaging",
  "Transportation delays",
  "Refrigeration failure",
  "Handling mistakes",
  "Unknown reasons",
];

const DELIVERY_EVENT_TYPES = ["status", "delay", "breakdown", "accident", "incident", "note"];

const ASSESSMENT_STATUS = {
  AWAITING_DRIVER: "awaiting_driver_report",
  AWAITING_BUYER: "awaiting_buyer_verification",
  FLAGGED: "flagged_for_review",
  PENDING_APPROVAL: "pending_approval",
  APPROVED: "approved",
};

const RESPONSIBILITY_PARTIES = [
  "Supplier Responsibility",
  "Driver Responsibility",
  "Transportation Company Responsibility",
  "Buyer Responsibility",
  "Shared Responsibility",
  "Undetermined",
];

const RETURN_DECISIONS = [
  "return_to_harbour",
  "return_to_supplier",
  "dispose",
  "quality_inspection",
  "total_loss",
  "other",
];

const RETURN_STATUS = {
  REQUESTED: "Return Requested",
  AWAITING_APPROVAL: "Awaiting Approval",
  APPROVED: "Approved",
  TRUCK_ASSIGNED: "Truck Assigned",
  IN_PROGRESS: "Return in Progress",
  RETURNED_TO_HARBOUR: "Returned to Harbour",
  QUALITY_INSPECTION: "Quality Inspection",
  DISPOSED: "Disposed",
  COMPLETED: "Completed",
  REJECTED: "Rejected",
};

const EXPENSE_CATEGORIES = [
  "fuel",
  "driver_payment",
  "vehicle_operating",
  "maintenance_allocation",
  "ferry",
  "harbour",
  "toll",
  "loading",
  "unloading",
  "other",
];

// delivery = original journey, return = extra cost caused only by a return,
// shared = journey cost that serves both (counted ONCE, in delivery cost).
const EXPENSE_SCOPES = ["delivery", "return", "shared"];

const PAYMENT_STATUS = ["Pending", "Partially Paid", "Paid", "Refunded", "Overdue"];

module.exports = {
  ROLES,
  ORDER_STATUS,
  DELIVERY_STATUS,
  ACTIVE_DELIVERY_STATUSES,
  TRUCK_CONDITIONS,
  BLOCKED_TRUCK_CONDITIONS,
  TRUCK_AVAILABILITY,
  DRIVER_AVAILABILITY,
  FUEL_TYPES,
  DAMAGE_REASONS,
  DELIVERY_EVENT_TYPES,
  ASSESSMENT_STATUS,
  RESPONSIBILITY_PARTIES,
  RETURN_DECISIONS,
  RETURN_STATUS,
  EXPENSE_CATEGORIES,
  EXPENSE_SCOPES,
  PAYMENT_STATUS,
};
