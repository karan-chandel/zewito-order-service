# 🍔 ZEWITO PLATFORM — SYSTEM ARCHITECTURE & SCALING BLUEPRINT

**Location:** `FoodBE/docs/ARCHITECTURE.md`  
**System Version:** 3.1.0 (Enterprise 6-Microservices Architecture)  
**Author:** Principal Engineering Team  

---

## 🏛️ 1. Architecture Overview: Microservices Fleet Topology

The Zewito Backend is structured as an **Enterprise 6-Service Microservices Architecture** orchestrated by a Central API Gateway:

```
                              ┌────────────────────────────────────────┐
                              │            Clients                     │
                              │  - Web Admin / Restaurant / Delivery   │
                              │  - Flutter Web & Mobile (Android/iOS)  │
                              └───────────────────┬────────────────────┘
                                                  │
                                                  ▼ (Port 8000)
                              ┌────────────────────────────────────────┐
                              │           zewito-api-gateway           │
                              │  (Central Routing, CORS, Keep-Alive)   │
                              └───────┬─────┬───────┬─────┬───────┬────┘
                                      │     │       │     │       │
                  ┌───────────────────┘     │       │     │       └───────────────────┐
                  ▼ (Port 4001)             ▼(5052) │     ▼ (5051)                    ▼ (Port 5050)
  ┌───────────────────────────────┐ ┌─────────────┐ │ ┌───────────────────────┐ ┌───────────────────────────────┐
  │    zewito-catalog-service     │ │zewito-auth- │ │ │zewito-logistics-servic│ │     zewito-order-service      │
  │   (`zewito-catalog-service`)  │ │service      │ │ │(Payout/Tracking Engine│ │          (`FoodBE`)           │
  ├───────────────────────────────┤ ├─────────────┤ │ ├───────────────────────┤ ├───────────────────────────────┤
  │ • Restaurant Discovery & Info │ │• Central IAM│ │ │• Realtime Redis GEO   │ │ • Order State Machine         │
  │ • Menus & Categories (Dishes) │ │• Rotatable  │ │ │• High-freq Geopings   │ │ • Socket.io Live GPS Tracking │
  │ • Restaurant Onboarding & KYC │ │  Tokens     │ │ │• Double-Entry Wallet  │ │ • Razorpay Payments & Ledgers │
  │ • Shopping Cart (CRUD)        │ │• SMSCloud   │ │ │• Distance Slabs Payout│ │ • Customer Order History      │
  │ • Restaurant Coupons          │ │  DLT Gateway│ │ └───────────┬───────────┘ └───────────────┬───────────────┘
  └───────────────┬───────────────┘ └─────┬───────┘ │             │                              │
                  │                       │         ▼ (5053)      │                              │
                  │                       │  ┌──────────────┐     │                              │
                  │                       │  │zewito-admin- │     │                              │
                  │                       │  │service       │     │                              │
                  │                       │  ├──────────────┤     │                              │
                  │                       │  │• Audit Logs  │     │                              │
                  │                       │  │• KYC Approval│     │                              │
                  │                       │  │• CRM Tickets │     │                              │
                  │                       │  └──────┬───────┘     │                              │
                  ▼                       ▼         ▼             ▼                              ▼
         [DB: zewito-core-db]      [DB: zewito-auth-db] [DB: zewito-admin-db] [DB: zewito-logistics-db]   [DB: zewito-core-db]
```

### Active Repositories in Production:
* **API Gateway (`zewito-api-gateway`) (Port 8000)**: Single entry point, CORS, dynamic routing, and keep-alive heartbeats.
* **Catalog Service (`zewito-catalog-service`) (Port 4001)**: Restaurant discovery, KYC submissions, menus, and carts (`karan-chandel/zewito-catalog-service`).
* **Core Order Engine (`FoodBE`) (Port 5050)**: Order state machine, payments, and real-time Socket.io dispatch rooms (`karan-chandel/zewito-order-service`).
* **Auth & IAM (`zewito-auth-service`) (Port 5052)**: User registration, OTP generation/verification (SMSCloud), and JWT lifecycle (`karan-chandel/zewito-auth-service`).
* **Rider Service (`zewito-rider-service`) (Port 5054)**: Rider onboarding, document verification, availability toggle, and telemetry (`karan-chandel/zewito-rider-service`).
* **Logistics & Tracking (`zewito-logistics-service`) (Port 5051)**: Rider GPS tracking, Redis geospatial index, and automated payouts (`karan-chandel/zewito-logistics-service`).
* **Admin Governance (`zewito-admin-service`) (Port 5053)**: Partner verification approvals, customer support tickets, and audit trails (`karan-chandel/zewito-admin-service`).
* **Deprecated**: `FoodBE_Customer` (monolithic prototype; not deployed).

---


## 🔒 2. Security Audit & Vulnerability Hardening (Loophole Assessment)

To ensure bank-grade security, the following security layers are enforced and audited:

### 2.1 Defense-in-Depth Middleware Suite (`src/middlewares/security.js` & `cors.js`)
1. **Security Headers (`securityHeaders`)**:
   - `X-Content-Type-Options: nosniff` (prevents MIME type spoofing).
   - `X-Frame-Options: SAMEORIGIN` (prevents clickjacking attacks).
   - `X-XSS-Protection: 1; mode=block` (legacy XSS filtering).
   - `Referrer-Policy: strict-origin-when-cross-origin`.
   - `X-Download-Options: noopen` and stripping `X-Powered-By: Express`.

2. **NoSQL Injection Sanitizer (`mongoSanitize`)**:
   - Recursively strips malicious operator keys (starting with `$` or containing `.`) from `req.body`, `req.query` (Express-5-safe `Object.defineProperty`), and `req.params`.

3. **Multi-Tier Rate Limiting**:
   - **Global Limiter**: `RATE_LIMIT_MAX || 2500` requests per 15-minute window per IP (skipped in `development`).
   - **OTP Limiter**: Strict 5 attempts per 5 minutes keyed on `IP + Phone Number` to prevent SMS pumping / OTP brute-force.

4. **Robust Cross-Origin Resource Sharing (CORS)**:
   - Dynamic regex matching for local development (`/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/`) when `NODE_ENV !== "production"` plus strict production origin allowlist (`ALLOWED_ORIGINS` / `FRONTEND_URL`).

---

### 2.2 Critical Vulnerabilities & Remediation Status

| # | Vulnerability / Loophole | Risk Level | Threat Scenario | Remediation Status |
|---|--------------------------|------------|-----------------|-----------------------------|
| 1 | **Client-Side WebSocket State Mutation** | 🔴 HIGH | Clients emitting raw status or payment events over WebSocket without DB validation. | ✅ **Implemented**: `src/middlewares/socket.js` validates `socket.userRole` & `canSocketAccessOrder` / `resolveSocketRestaurantIds`; authoritative transitions happen in REST controllers. |
| 2 | **In-Memory Rate Limiter in Multi-Instance** | 🟡 MEDIUM | `hits = new Map()` does not sync across horizontally scaled Node processes. | ⏳ **Pending (Single-Container Safe)**: Single `core-backend` container in `docker-compose.prod.yml`; migrate to Redis store before multi-replica scaling. |
| 3 | **Socket.io Single-Node Memory Map** | 🟡 MEDIUM | Sockets in single-instance memory cannot broadcast across replicas. | ✅ **Implemented**: `@socket.io/redis-adapter` + `ioredis` mounted in `src/middlewares/socket.js` with resilient fallback. |
| 4 | **Inter-Service Timing Attack** | 🟡 MEDIUM | Direct string equality leaks character matching timing. | ✅ **Implemented**: `crypto.timingSafeEqual()` used in `FoodBE/src/routes/internal/index.js` and peer services' `internalAuth.js`. |
| 5 | **Double Order / Race Condition during Checkout** | 🔴 HIGH | Rapid concurrent POST requests to `/api/v1/orders` could place duplicate orders. | ✅ **Implemented**: `src/middlewares/idempotency.js` (`IdempotencyKey` unique `{key, userId}` lock + 120s TTL) + `offer_guard` lock + atomic coupon `$inc`. |

---

## 📈 3. Scalability Roadmap: Zero-Loophole Production Architecture

To scale the platform to 100,000+ daily active users with 99.99% uptime:

```
[ DNS / Cloudflare WAF ]
          │
          ▼
[ Cloud Load Balancer (Nginx / AWS ALB) ] (SSL Termination)
          │
   ┌──────┴──────────────────────────┐
   ▼ /api/v1/customer/(menu|cart...) ▼ /api/v1/(orders|rider|auth...)
[ Catalog Service Cluster ]        [ Core Platform Cluster ]
(Node.js + PM2 on Port 4001)       (Node.js + PM2 on Port 5050)
   │                                 │
   ├──────────────────┬──────────────┤
   │                  │              │
   ▼                  ▼              ▼
[ Redis Cluster ]  [ MongoDB Atlas ] [ Cloudinary CDN ]
- Socket.io Adapter (Replica Set +   (Images & Documents)
- Shared Cache      Read Preference:
- Distributed Locks  secondaryPreferred)
```

### Key Scaling Pillars:
1. **Stateless API Processes**:
   - Zero file storage on local server disk (`/uploads`). All user uploads (menu items, rider documents, GST certificates) stream directly to Cloudinary or S3.
2. **Database Connection Pooling**:
   - Configure Mongoose connection pools: `maxPoolSize: 50, minPoolSize: 10, serverSelectionTimeoutMS: 5000`.
   - Add compound indexes for high-frequency queries:
     * `Order`: `{ customerId: 1, createdAt: -1 }`, `{ status: 1, restaurantId: 1 }`
     * `MenuItem`: `{ restaurantId: 1, isAvailable: 1 }`
3. **Socket.io Horizontal Scaling**:
   - Mount `@socket.io/redis-adapter`.
   - Enable sticky sessions on the load balancer for WebSocket handshakes.
4. **Environment Integrity**:
   - Production deployments MUST strictly enforce `NODE_ENV=production` and fail immediately if `JWT_SECRET`, `MDB_URI`, or `INTERNAL_SERVICE_SECRET` are missing or default fallback values.

---

## 🚀 4. Deployment & Ports Reference

| Service | Directory | Default Port | Primary Responsibilities |
|---------|-----------|--------------|--------------------------|
| **API Gateway** | `/zewito-api-gateway` | `8000` | Reverse proxy, CORS, correlation IDs, `/internal` shield |
| **Core Order Platform** | `/FoodBE` | `5050` | Orders, Payments, Pickup OTP, GPS Sockets, Dispatch (307 forwards Admin/Support) |
| **Catalog Service** | `/zewito-catalog-service` | `4001` | Restaurants, Menus, Categories, Pincodes, Cart, Coupons |
| **Logistics Service** | `/zewito-logistics-service` | `5051` | Rider/Restaurant Payouts, Wallets, Redis GEO Tracking |
| **Auth & IAM Service** | `/zewito-auth-service` | `5052` | OTP (SMSCloud), JWT/Refresh Rotation, Profiles, Addresses |
| **Admin Service** | `/zewito-admin-service` | `5053` | SuperAdmin, KYC Approvals, Tickets, Contact Us, Audit Logs |
| **Rider Service** | `/zewito-rider-service` | `5054` | Rider Onboarding, KYC, Availability, Location |
| **Delivery Hub** | `/FoodFE/delivery-hub` | `3000` | Customer Web Portal (Next.js 16) |
| **Restaurant Portal**| `/FoodFE/restaurent-portal`| `3001` | Merchant Menu, KDS & Payout UI (Next.js 16) |
| **Admin Portal** | `/FoodFE/admin-portal-food` | `3003` | SuperAdmin, KYC & Helpdesk Dashboard (Next.js 16) |
| **Rider Portal** | `/FoodFE/delivery-partner/rider-portal` | `4200` | Courier Dispatch & Navigation PWA (Angular 22) |

---

## 🔄 5. Inter-Service Communication & Data Sync Contracts

| Calling Service | Target Service | Route | Protocol / Auth | Purpose |
|---|---|---|---|---|
| **Catalog Service** | `FoodBE` (Core) | `GET /api/v1/internal/restaurants/:restaurantId/analytics` | HTTP (`X-Internal-Secret`) | Aggregates live orders, status counts, and today's/weekly/monthly revenue for restaurant dashboard. |
| **Catalog Service** | `FoodBE` (Core) | `POST /api/v1/internal/restaurant-sync` | HTTP (`X-Internal-Secret`) | Syncs partner `restaurantId` & business metadata to Core DB on onboarding/resubmission. |
| **Catalog Service** | `zewito-auth-service` | `POST /api/v1/auth/internal/sync-restaurant` | HTTP (`X-Internal-Secret`) | Links `restaurantId` to `RestaurantUser` in Auth DB. |
| **FoodBE** (Core) | `zewito-catalog-service` | `POST /internal/v1/restaurant/:restaurantId/review` | HTTP (`X-Internal-Secret`) | Replicates customer order ratings & reviews from Core DB to Catalog DB. |
| **FoodBE** (Core) | `zewito-catalog-service` | `GET /internal/v1/restaurant/owner/:ownerId` | HTTP (`X-Internal-Secret`) | Resolves outlet metadata & ID by partner owner ID when resolving order permissions. |
| **Logistics Service** | `zewito-catalog-service` | `GET /internal/v1/restaurant/:restaurantId` | HTTP (`X-Internal-Secret`) | Verifies restaurant ownership, bank account details, and active status for payout settlements. |
| **Logistics Service** | `FoodBE` (Core) | `GET /api/v1/internal/restaurants/:restaurantId/analytics` | HTTP (`X-Internal-Secret`) | Fetches verified gross sales to compute 15% platform commission and wallet balance. |
| **Admin Service** | `zewito-auth-service` | `GET /api/v1/auth/internal/users` & `/:userId` | HTTP (`X-Internal-Secret`) | Powers paginated Users Directory (`customer`/`rider`/`restaurant`) and account status moderation. |
| **Admin Service** | `zewito-catalog-service` | `PATCH /internal/v1/restaurants/:restaurantId/tax-rate` | HTTP (`X-Internal-Secret`) | Allows Super Admin to configure `0%` (Non-GST) or `5%`+ tax rates per restaurant. |

---

## 🔄 6. November–December 2026 Architecture Updates (Tax, KYC, Sockets & Azure VM)

1. **Authoritative Billing & GST Pipeline**:
   - Cart (`zewito-catalog-service`), Checkout (`FoodFE/delivery-hub`), and Order creation (`FoodBE/src/controllers/orderController.js` + `src/services/orderPricingService.js`) enforce `tax = round2((Math.max(0, subtotal - discount) * taxRate) / 100)` with 2-decimal precision and nullish `taxRate ?? 5` handling for `0%` non-GST outlets.
2. **Multi-Client Socket.io Topology & Pickup OTP (`src/middlewares/socket.js`, `src/utils/pickupOtp.js`)**:
   - `src/middlewares/socket.js` accepts `rider_app_location_update`, `rider_location_update`, `join:rider`, and `rider:duty`, rejecting invalid `(0, 0)` coordinates.
   - `updateOrderStatus` emits `order_status_changed` and `order_status_update`, plus `order:offer:rider` on `ready_for_pickup`.
   - Added 4-digit pickup OTP handover verification (`POST /api/v1/rider/orders/:orderId/pickup`) and `tests/vegOrderIntegrity.test.js`.
3. **Production Deployment (Azure Ubuntu VM)**:
   - Production runs via root `docker-compose.prod.yml` behind Nginx SSL (`https://api.zewito.com`) on an Azure Ubuntu 24.04 VM (`AZURE_SETUP_GUIDE.md`); legacy `.github/workflows/deploy.yml` has been removed from `FoodBE`.

