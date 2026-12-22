# 🚀 Zewito Core Order & Realtime Dispatch Service (`zewito-order-service`)
> **Architected by Er. Karan**  
> *Core Mission-Critical Order Lifecycle, Driver Dispatch, Pickup OTP & Realtime WebSocket Tracking Engine for Zewito Food Delivery Platform.*

---

## 📌 Architectural Overview

`zewito-order-service` (`FoodBE`) operates as the central transaction heartbeat of the Zewito Microservices Ecosystem:
- **Order State Machine**: Enforces atomic state transitions: `pending` → `confirmed` → `preparing` → `ready_for_pickup` → `assigned_to_rider` → `picked_up` → `out_for_delivery` → `arrived_at_location` → `delivered` / `cancelled` / `failed`. Automated SLA sweeps (`src/services/orderLifecycleJob.js`) send 5-min pending reminders and auto-cancel unaccepted pending orders after 15 min.
- **Pricing, 6 km Radius & COD-Only Checkout**: Distance-slab customer delivery fee (`₹20`/`₹30`/`₹45`), `6 km` max serviceability radius (`MAX_DELIVERY_RADIUS_KM=6`), `₹199` free delivery threshold (`FREE_DELIVERY_MIN_ORDER=199`), integer-paise whole-rupee rounding (`rawTotal`, `roundOff`, `finalAmount`), COD-only active payment guard (`ENABLE_ONLINE_PAYMENTS=false`), OSRM/encoded `route.polyline` generation, and unified `summary` across checkout/single/track order endpoints.
- **Single Source of Truth Database (`zewito-core-db`)**: Shares catalog entities (`restaurants`, `menuitems`, `categories`, `coupons`) with `zewito-catalog-service` to avoid cross-database join failures.
- **Realtime WebSocket Hub**: Powers bidirectional driver GPS streaming, order status updates, and rider offers over `Socket.IO` with `@socket.io/redis-adapter` and Redis Pub/Sub (`zewito:tracking:events`).
- **Checkout Hardening**: Request idempotency (`src/middlewares/idempotency.js`, `X-Idempotency-Key` / SHA-256 fingerprint), `offer_guard` concurrency locks, atomic coupon claims, and server-side authoritative cart pricing (`src/utils/catalogClient.js`, `src/services/orderPricingService.js`).
- **Inter-Service Mesh**: Syncs rider stats/availability with `zewito-rider-service` (`5054`), calculates delivery payouts via `zewito-logistics-service` (`5051`), and forwards legacy admin/ticket/contact-us paths via HTTP `307` to `zewito-admin-service` (`5053`).

---

## ⚙️ Microservice Architecture & Port Mapping

| Service | Port | Primary Responsibility | Target Database |
| :--- | :---: | :--- | :--- |
| **`zewito-order-service` (`FoodBE`)** | **5050** | **Order Lifecycle, Dispatch, Pickup OTP & WebSockets** | **`zewito-core-db`** |
| `zewito-catalog-service` | 4001 | Restaurant Profiles, Menu Items, Carts, Coupons | `zewito-core-db` |
| `zewito-logistics-service` | 5051 | Rider/Restaurant Payouts, Wallets, Redis GEO Tracking | `zewito-logistics-db` |
| `zewito-auth-service` | 5052 | Customer/Rider/Partner Identity, SMSCloud OTP, Tokens | `zewito-auth-db` |
| `zewito-admin-service` | 5053 | Operations, Super Admin CRM, KYC, Tickets | `zewito-admin-db` |
| `zewito-rider-service` | 5054 | Driver Onboarding, KYC, Availability, Location | `zewito-rider-db` |
| `zewito-api-gateway` | 8000 | Central Ingress, CORS, Tracing & Reverse Proxy | — |

---

## 🛠️ Environment Configuration

Copy `.env.example` to `.env` and configure your credentials:

```bash
cp .env.example .env
```

### Key Environment Variables:
- `PORT`: `5050`
- `NODE_ENV`: `development` | `production`
- `ORDER_DB_URI` (or `MDB_URI`): MongoDB Atlas connection string targeting `zewito-core-db`.
- `JWT_SECRET`: Master cryptographic secret for JWT verification.
- `INTERNAL_SERVICE_SECRET`: HMAC secret for inter-service calls (`X-Internal-Secret` / `X-Internal-Service-Token`).
- `REDIS_URL`: Redis connection URL for Socket.IO adapter and tracking Pub/Sub.
- `CATALOG_SERVICE_URL`, `LOGISTICS_SERVICE_URL`, `RIDER_SERVICE_URL`, `AUTH_SERVICE_URL`, `ADMIN_SERVICE_URL`.

---

## 🚦 Core API Endpoints

### 1. Health & Diagnostics
- `GET /health` — Microservice uptime, port, and MongoDB connection status (`200 UP` / `503 DOWN`).
- `GET /` — Service registry metadata and mounted routes.
- `GET /test-socket` — Socket.IO test page.

### 2. Customer Order Routes (`/api/v1/orders`)
- `POST /api/v1/orders` — Create new order (`idempotencyMiddleware` protected).
- `GET /api/v1/orders/my-orders` — Fetch active and past orders for authenticated user (polymorphic across customer/restaurant/rider).
- `GET /api/v1/orders/:orderId` — Detailed order status, itemized bill, and rider tracking.
- `GET /api/v1/orders/track/:orderId` — Live order tracking snapshot.
- `PATCH /api/v1/orders/:orderId/cancel` — Customer order cancellation with atomic state guard & coupon/rider release.
- `PATCH /api/v1/orders/:orderId/review` — Submit customer rating/review (replicated to Catalog Service).

### 3. Restaurant Order Management (`/api/v1/orders` & `/api/v1/restaurant/orders`)
- `GET /api/v1/restaurant/orders` & `/my-orders` — Stream incoming & historical restaurant orders (includes `pickupOtp`).
- `GET /api/v1/orders/:orderId/pickup-otp` & `POST /:orderId/pickup-otp/regenerate` — Retrieve/regenerate 4-digit rider handover OTP.
- `PATCH` / `PUT /api/v1/orders/:orderId/status` — Advance order state (`confirmed`, `preparing`, `ready_for_pickup`, `cancelled`).
- `PATCH` / `PUT /api/v1/orders/:orderId/assign-rider` — Assign rider to order.

### 4. Rider Dispatch, Pickup & Tracking (`/api/v1/rider/orders/*` & `/api/v1/orders/*`)
- `GET /api/v1/rider/orders/available` — Nearby orders awaiting driver assignment.
- `GET /api/v1/rider/orders/accepted` & `/current` — Rider's active/accepted orders.
- `PUT` / `POST /api/v1/rider/orders/:orderId/accept` — Atomic race-protected driver order assignment.
- `POST /api/v1/rider/orders/:orderId/reject` — Reject an offered order.
- `POST /api/v1/rider/orders/:orderId/pickup` — Verify 4-digit pickup OTP (constant-time) & mark picked up.
- `PUT` / `PATCH /api/v1/rider/orders/:orderId/status` — Advance delivery status (`picked_up`, `out_for_delivery`, `arrived_at_location`, `delivered`, `failed`; `delivered` triggers `zewito-logistics-service` payout calculation).
- `PUT /api/v1/rider/location` & `PATCH /api/v1/rider/location/order/:orderId` — Rider location updates.

### 5. Notifications & Inter-Service Sync (`/api/v1/internal/*`)
- `GET /api/v1/notifications/my-notifications`, `/unread-count`, `PATCH /:notificationId/read`, `PATCH /mark-all-read`.
- `POST /api/v1/internal/rider-sync`, `POST /api/v1/internal/verify-user`, `POST /api/v1/internal/restaurant-sync`, `POST /api/v1/internal/sync-customer`.
- `GET /api/v1/internal/restaurants/:restaurantId/analytics`, `GET /api/v1/internal/restaurants/:restaurantId/offer-analytics`, `GET /api/v1/internal/platform-stats`.
- `GET /api/v1/internal/customers/:customerId/restaurants/:restaurantId/order-count`, `POST /api/v1/internal/customers/:customerId/coupon-usage`.

---

## 🧪 Testing & Verification

```bash
# Verify JavaScript syntax across entrypoint & core config:
node -c server.js
node -c app.js
node -c src/config/config.js

# Run unit tests (pricing/payout, lifecycle job, and veg snapshot integrity):
node --test tests/vegOrderIntegrity.test.js tests/orderLifecycleJob.test.js tests/orderPricingAndPayout.test.js

# Start in development or production mode:
npm run dev
npm start
```
