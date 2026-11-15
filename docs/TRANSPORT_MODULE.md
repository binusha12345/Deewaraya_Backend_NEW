# Fish Transportation & Delivery Module — Backend

Part of the existing Deewaraya Express/MongoDB server. Everything lives under `/api/transport` and
reuses the existing `User` collection, JWT login (`POST /api/auth/login`), Socket.IO server, upload
folder and `tripDistance` utility.

## Roles

| Role | How the account is created | Uses |
|---|---|---|
| `buyer` | Self-registers via `POST /api/auth/register` with `role: "buyer"` | Buyer mobile app |
| `truck_driver` | Manager: `POST /api/transport/drivers` | Driver mobile app |
| `transport_manager` | System admin: `POST /api/transport/admin/managers` (existing admin token) | Web dashboard |
| `owner` (existing) | — | Publishes catch from daily finance records to harbour inventory |

Self-registration as `truck_driver` / `transport_manager` is refused (403).

## Setup

```bash
npm run seed:transport   # settings + fish types from cfhc-fish-data.json + indexes
npm test                 # unit tests (calculations, truck scoring)
TRANSPORT_TEST_MONGO_URI=mongodb://127.0.0.1:27017/transport_test npm run test:transport:e2e   # THROWAWAY DB only
```

Transactions are used automatically when MongoDB is a replica set (Atlas). On a standalone `mongod` the
module still works without them (a warning is logged once).

## Collections

| Collection | Purpose / key links |
|---|---|
| `harbours` | Harbour name, code, island, coordinates |
| `fishtypes` | Fish catalogue; `marketPricePerKg` synced from the CFHC feed |
| `fishinventories` | Stock lots: `fishType`, `harbour`, `availableKg`/`reservedKg`/`soldKg`; optional `sourceFinance`/`sourceOwner`/`sourceBoat` → existing `DailyFinance`, `User`, `Boat` |
| `buyerprofiles`, `driverprofiles`, `managerprofiles` | Role data, 1:1 with `users` |
| `devicetokens` | Expo push tokens |
| `trucks`, `truckmaintenances`, `truckfuelrecords` | Fleet |
| `transportorders` | Order + embedded items (with inventory allocations) + status history |
| `deliveryassignments` | The plan: order, buyer, truck, driver, manager, harbour, time window |
| `deliveryrecords` | Execution: departure/arrival, fuel/odometer, events, last GPS |
| `loadingrecords` | Expected vs actual loaded kg per fish type, photos, manager verification |
| `gpspoints` | Raw GPS trail |
| `driverdamagereports` | **Driver's** figures only |
| `buyerverifications` | **Buyer's** figures only (received/good/damaged/missing/rejected) |
| `damageassessments` | Final approved figures, discrepancy flags, responsibility |
| `returnrequests`, `returnrecords` | Manager decision and actual outcome |
| `expenserecords` | Every cost, `scope` = delivery / return / shared |
| `invoices`, `paymentrecords` | Settlement (payments are *recorded*, never collected) |
| `lossassessments` | Recoveries/compensation, frozen snapshot and allocation on finalization |
| `transportnotifications`, `auditlogs` (append-only), `transportcounters`, `transportsettings` | System |

Human-readable IDs: `ORD-YYYYMMDD-NNNN`, `DEL-…`, `RET-…`, `INV-…`.

## Lifecycle

```
Buyer creates order (Pending) ─► Manager approves (stock reserved FIFO) ─► [Preparing] ─► [Waiting for Truck]
 ─► Manager assigns truck+driver (Truck Assigned; overlap/capacity/condition/licence checked)
 ─► Driver records loading + photos (Loading; reserved → sold, unloaded stock returned)
 ─► Start (In Transit) ─► GPS / delays / incidents ─► Arrive (Arrived at Destination)
 ─► Driver damage report ─► Driver completion report (Awaiting Buyer Verification)
 ─► Buyer verification ─► assessment computed; flagged if driver ≠ buyer or fish missing
 ─► Manager approves figures ─► invoice generated, delivery Completed + locked,
     order Completed / Partially Accepted / Rejected
 ─► Returns (manager decision) ─► expenses approved ─► responsibility approved ─► loss finalized
 ─► Payments recorded against invoice
```

## Calculations (services/transport/calculations.js)

- Loaded = Good + Damaged + Missing (validated); Received = Good + Damaged; Rejected ≤ Good; Accepted = Good − Rejected
- Damage % = Damaged / Loaded × 100; Missing % likewise; values = kg × approved price per kg
- Fuel consumed = start + purchased − end; fuel cost = consumed × entered price per litre
- Delivery cost = approved `delivery` + `shared` expenses; Return cost = approved `return` expenses (shared counted once).
  A return marked `sharedJourney` cannot be charged journey categories (fuel, driver payment, ferry, toll…) again.
- Cost/kg = delivery cost / loaded kg; Cost/km = delivery cost / actual distance
- Invoice: Final = Accepted value + approved charges − discounts − refunds (never below 0)
- Net loss = damaged + missing + delivery + return + other approved − recoveries − insurance − supplier compensation.
  Buyer refunds are not added (the buyer is only invoiced for accepted fish, so that would double-count).
  Finalization requires: approved assessment, approved responsibility, no open returns, no unreviewed expenses.

## Endpoints (all need `Authorization: Bearer <token>`)

Photos: send `multipart/form-data` with files in field `photos` (≤10 × 8 MB, jpeg/png/webp/heic); JSON
sub-objects (`items`, `location`, `fuel`, `destination`) as JSON strings. Optional `Idempotency-Key`
header on create endpoints (orders, deliveries, expenses, returns, payments) makes retries safe.
Lists accept `page`, `limit` (≤100), `sort` (e.g. `-createdAt`) and filters shown.

| Method & path | Role | Notes |
|---|---|---|
| GET `/meta/enums` | any | All statuses/enums for UIs |
| GET/PUT `/me` · GET `/me/summary` | B/D/M · B | Profile (buyer addresses) · home-screen numbers |
| POST/DELETE `/me/device-tokens` | B/D/M | `{token, platform, app}` |
| PATCH `/me/availability` | D | `{online}` |
| GET/POST `/harbours`, PUT `/harbours/:id` | any / M | |
| GET/POST `/fish-types`, PUT `/fish-types/:id`, POST `/fish-types/sync` | any / M | sync = from CFHC feed |
| GET `/inventory/availability?harbour=` | any | Aggregated stock + price range |
| GET/POST `/inventory`, PATCH `/inventory/:id` | M (owner: GET own) | Adjust needs `reason` |
| POST `/inventory/from-finance/:financeId` | owner | `{harbour, entries?:[{fishName,quantityKg}]}` |
| POST `/orders` | B | `{harbour, items:[{fishType,quantityKg,expectedPricePerKg}], destination\|addressId, deliveryDate, instructions}` |
| GET `/orders?status=&search=&from=&to=` · GET `/orders/:id` | B(own)/M | |
| PATCH `/orders/:id` | B (Pending) / M (until assigned, `reason`) | |
| POST `/orders/:id/approve` `{items:[{itemId,approvedPricePerKg}]}` · `/reject {reason}` · `/status {status}` · `/cancel {reason}` | M (cancel: B too) | |
| GET `/orders/:orderId/recommendations?scheduledStart=&durationHours=&distanceKm=` | M | Ranked trucks with reasons/warnings/blockers + drivers |
| GET/POST `/trucks`, GET/PUT `/trucks/:id` | M (D: own truck GET) | |
| POST `/trucks/:id/maintenance` · `/trucks/:id/fuel` | M · M/D | |
| GET/POST `/drivers`, GET/PUT `/drivers/:userId`, GET `/buyers` | M | |
| POST `/deliveries` `{orderId,truckId,driverId,scheduledStart,durationHours\|scheduledEnd,estimatedDistanceKm}` | M | |
| GET `/deliveries?status=&active=true&from=&to=` · GET `/deliveries/:id` · GET `/deliveries/:id/track` | B/D/M (scoped) | |
| PATCH `/deliveries/:id` `{…, reason}` · POST `/deliveries/:id/cancel` | M | Not Started only |
| POST `/deliveries/:id/loading` (multipart: `items`, photos) · `/loading/verify {status,note}` | D · M | |
| POST `/deliveries/:id/start {startFuelL,startOdometerKm}` · `/status {status,note}` · `/arrive` | D | |
| POST `/deliveries/:id/location` `{latitude,longitude,…}` or `{points:[…]}` | D | Also via socket |
| POST `/deliveries/:id/events` (multipart: `type`, `note`, `location`, photos) | D/M | breakdown, accident, delay, incident, note |
| POST `/deliveries/:id/damage-report` (multipart: `items:[{fishType,damagedKg}]`, `reason`, `description`, photos) | D | |
| POST `/deliveries/:id/completion-report {endFuelL,endOdometerKm,actualDistanceKm,receiverName,notes}` | D | |
| POST `/deliveries/:id/verification` (multipart: `decision`, `items:[{fishType,receivedKg,goodKg,damagedKg,missingKg,rejectedKg}]`, `damageReason`, `comments`, photos) | B | |
| GET `/deliveries/:id/assessment` · POST `/assessment/approve {basis: buyer\|driver\|manager, items?, note}` · PUT `/assessment/responsibility {party, shares?, note}` | M (GET: B) | |
| GET `/damage-reports?flagged=true&withDamage=true` | M | |
| POST `/deliveries/:id/expenses` `{scope, category, amount \| fuel:{startL,purchasedL,endL,pricePerLitre}, returnRequest?, description}` | D (submitted) / M (approved) | |
| GET `/losses?from=&to=` | M | Finalized losses for reports |
| GET `/expenses` · POST `/expenses/:expenseId/review {status,note}` | M/D · M | |
| GET `/deliveries/:id/costs` · GET/PUT `/deliveries/:id/loss` · POST `/loss/finalize` | M | |
| POST `/returns` `{deliveryId,fishType,returnKg,decision,reason,destination,approveNow}` | M/D | |
| GET `/returns`, GET `/returns/:id`, POST `/returns/:id/{decide,approve,reject,assign,status,complete}` | M (D: status) | assign `{sharedJourney}` or `{truckId,driverId,plannedDate}` |
| GET `/invoices` · GET `/invoices/:id` | B(own)/M | Overdue status refreshed on read |
| POST `/invoices/:id/adjustments {kind,label,amount,reason}` · `/payments {amount,method,reference,kind}` | M | |
| GET `/payments` | B(own)/M | |
| GET `/dashboard/overview` · `/dashboard/charts?months=6` · `/audit-logs` | M | |
| GET `/notifications?unread=true` · POST `/notifications/:id/read` · `/notifications/read-all` | B/D/M | |
| GET/PUT `/settings` | M (GET: all) | thresholds, payment methods, auto-approve |

## Socket.IO (existing server, same JWT in `auth.token`)

- Every user joins `user:<id>` → event `transport:notification`
- `emit("transport:watch", {deliveryId}, ack)` → events `delivery:status`, `delivery:location`
- Driver: `emit("transport:location", {deliveryId, latitude, longitude, speedKmh, heading, accuracy, recordedAt}, ack)`

## Not yet built (later phases)

PDF/Excel report exports and invoice PDF download (Phase 8), manager dashboard UI (Phase 4), mobile apps (Phases 5–6).
