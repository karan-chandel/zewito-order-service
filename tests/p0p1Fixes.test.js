const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret";
process.env.INTERNAL_SERVICE_SECRET = process.env.INTERNAL_SERVICE_SECRET || "test-internal-secret";

const Order = require("../src/models/Order");
const Rider = require("../src/models/Rider");
const Restaurant = require("../src/models/Restaurant");
const MenuItem = require("../src/models/MenuItem");
const Coupon = require("../src/models/Coupon");
const riderClient = require("../src/utils/riderClient");
const logisticsClient = require("../src/utils/logisticsClient");
const catalogClient = require("../src/utils/catalogClient");
const orderPricingService = require("../src/services/orderPricingService");
const riderController = require("../src/controllers/riderController");
const { reconcilePendingCodLedgerOrders } = require("../src/services/orderLifecycleJob");
const riderOrdersRouter = require("../src/routes/rider/orders");
const restaurantOrdersRouter = require("../src/routes/restaurant/orders");

function stubMethod(obj, key, impl, cleanups) {
  const original = obj[key];
  obj[key] = impl;
  cleanups.push(() => {
    obj[key] = original;
  });
}

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

function createMockIo() {
  const emitted = [];
  return {
    emitted,
    to(room) {
      return {
        emit(event, payload) {
          emitted.push({ room, event, payload });
        },
      };
    },
  };
}

test("Order schema persists route.distance and route.distanceLabel instead of stripping them", () => {
  const order = new Order({
    customerId: new mongoose.Types.ObjectId(),
    restaurantId: new mongoose.Types.ObjectId(),
    subtotal: 200,
    finalAmount: 220,
    route: {
      restaurantLocation: { lat: 29.515, lng: 75.455, address: "Rest" },
      customerLocation: { lat: 29.52, lng: 75.46, address: "Cust" },
      polyline: "abc",
      distance: 3.45,
      distanceLabel: "3.5 km",
    },
  });

  assert.equal(order.route.distance, 3.45);
  assert.equal(order.route.distanceLabel, "3.5 km");

  const defaultOrder = new Order({
    customerId: new mongoose.Types.ObjectId(),
    restaurantId: new mongoose.Types.ObjectId(),
    subtotal: 100,
    finalAmount: 100,
  });
  assert.equal(defaultOrder.route.distance, null);
  assert.equal(defaultOrder.route.distanceLabel, null);
});

test("deliverOrderWithOtp enforces arrival geofence when skipping arrived_at_location and blocks stale (>10m) cached GPS", async (context) => {
  const cleanups = [];
  const prevEnableGeofence = process.env.ENABLE_ARRIVAL_GEOFENCE;
  const prevEnableOtp = process.env.ENABLE_DELIVERY_OTP;
  process.env.ENABLE_ARRIVAL_GEOFENCE = "true";
  process.env.ENABLE_DELIVERY_OTP = "true";
  context.after(() => {
    while (cleanups.length) cleanups.pop()();
    if (prevEnableGeofence === undefined) delete process.env.ENABLE_ARRIVAL_GEOFENCE;
    else process.env.ENABLE_ARRIVAL_GEOFENCE = prevEnableGeofence;
    if (prevEnableOtp === undefined) delete process.env.ENABLE_DELIVERY_OTP;
    else process.env.ENABLE_DELIVERY_OTP = prevEnableOtp;
  });

  const riderId = new mongoose.Types.ObjectId();
  const orderMongoId = new mongoose.Types.ObjectId();
  const customerId = new mongoose.Types.ObjectId();
  const restaurantId = new mongoose.Types.ObjectId();

  let currentCachedRiderLoc = null;
  stubMethod(
    riderClient,
    "getRiderById",
    async () => ({ _id: riderId, name: "Geofence Rider", currentLocation: currentCachedRiderLoc }),
    cleanups
  );

  let orderRiderLocation = null;
  const makeOrder = () => ({
    _id: orderMongoId,
    orderId: "ORD_GEOFENCE_DELIVER_1",
    riderId,
    customerId: { _id: customerId, name: "Cust" },
    restaurantId: { _id: restaurantId, name: "Rest" },
    status: "out_for_delivery", // skipped arrived_at_location
    paymentMethod: "cod",
    paymentStatus: "pending",
    finalAmount: 250,
    deliveryAddress: { coordinates: { lat: 29.519, lng: 75.459 } },
    riderLocation: orderRiderLocation,
    deliveryInfo: {
      pickupOtpVerified: true,
      deliveryOtp: "4321",
      deliveryOtpVerified: false,
    },
    toObject() {
      return { ...this, deliveryInfo: { ...this.deliveryInfo } };
    },
  });

  stubMethod(
    Order,
    "findOne",
    () => ({
      select() { return this; },
      populate() { return this; },
      then(resolve) { resolve(makeOrder()); },
    }),
    cleanups
  );

  // 1. Rider sends coordinates >200m away when skipping arrived_at_location -> 400 ARRIVAL_OUT_OF_GEOFENCE
  const farRes = createMockRes();
  await riderController.deliverOrderWithOtp(
    {
      params: { orderId: "ORD_GEOFENCE_DELIVER_1" },
      body: { otp: "4321", lat: 29.51548, lng: 75.45554 },
      user: { _id: riderId, role: "rider" },
      app: { get: () => createMockIo() },
    },
    farRes,
    (err) => { throw err; }
  );
  assert.equal(farRes.statusCode, 400);
  assert.equal(farRes.body.reason, "ARRIVAL_OUT_OF_GEOFENCE");

  // 2. Rider omits lat/lng and cached location is >10 min old -> 400 GPS_LOCATION_STALE (must NOT silently pass)
  const staleDate = new Date(Date.now() - 15 * 60 * 1000);
  currentCachedRiderLoc = { lat: 29.5189, lng: 75.4589, lastUpdated: staleDate };
  orderRiderLocation = { lat: 29.5189, lng: 75.4589, updatedAt: staleDate };

  const staleRes = createMockRes();
  await riderController.deliverOrderWithOtp(
    {
      params: { orderId: "ORD_GEOFENCE_DELIVER_1" },
      body: { otp: "4321" },
      user: { _id: riderId, role: "rider" },
      app: { get: () => createMockIo() },
    },
    staleRes,
    (err) => { throw err; }
  );
  assert.equal(staleRes.statusCode, 400);
  assert.equal(staleRes.body.reason, "GPS_LOCATION_STALE");

  // 3. Rider omits lat/lng and cached location is <= 10 min old AND within 200m -> passes geofence & completes
  const freshDate = new Date(Date.now() - 2 * 60 * 1000);
  currentCachedRiderLoc = { lat: 29.51895, lng: 75.45895, lastUpdated: freshDate };
  orderRiderLocation = { lat: 29.51895, lng: 75.45895, updatedAt: freshDate };

  stubMethod(riderClient, "syncRiderStats", async () => ({}), cleanups);
  stubMethod(Rider, "findByIdAndUpdate", async () => ({}), cleanups);
  stubMethod(Order, "findByIdAndUpdate", async () => ({}), cleanups);
  stubMethod(
    logisticsClient,
    "processOrderDeliveryPayout",
    async () => ({ totalPayout: 35, source: "zewito-logistics-service", codLedgerSynced: true }),
    cleanups
  );
  stubMethod(
    Order,
    "findOneAndUpdate",
    () => ({
      populate() { return this; },
      then(resolve) {
        resolve({
          ...makeOrder(),
          status: "delivered",
          paymentStatus: "paid",
          deliveryInfo: { ...makeOrder().deliveryInfo, deliveryOtpVerified: true, riderEarnings: 35 },
        });
      },
    }),
    cleanups
  );

  const io = createMockIo();
  const okRes = createMockRes();
  await riderController.deliverOrderWithOtp(
    {
      params: { orderId: "ORD_GEOFENCE_DELIVER_1" },
      body: { otp: "4321" },
      user: { _id: riderId, role: "rider" },
      app: { get: () => io },
    },
    okRes,
    (err) => { throw err; }
  );
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.body.success, true);
  // Emits to both order_<orderId> and order_<_id>
  assert.ok(io.emitted.some((e) => e.room === "order_ORD_GEOFENCE_DELIVER_1" && e.event === "order_status_changed"));
  assert.ok(io.emitted.some((e) => e.room === `order_${orderMongoId}` && e.event === "order_status_changed"));
});

test("pickupOrderWithOtp enforces 5-attempt OTP lockout (429) and failed transition releases coupon", async (context) => {
  const cleanups = [];
  context.after(() => {
    while (cleanups.length) cleanups.pop()();
  });

  const riderId = new mongoose.Types.ObjectId();
  const orderMongoId = new mongoose.Types.ObjectId();
  const couponId = new mongoose.Types.ObjectId();

  stubMethod(riderClient, "getRiderById", async () => ({ _id: riderId, name: "OTP Rider" }), cleanups);
  stubMethod(
    Order,
    "findOne",
    () => ({
      select() { return this; },
      populate() { return this; },
      then(resolve) {
        resolve({
          _id: orderMongoId,
          orderId: "ORD_PICKUP_LOCK_1",
          riderId,
          appliedOfferId: couponId,
          status: "assigned_to_rider",
          deliveryInfo: { pickupOtp: "7391", pickupOtpVerified: false },
          toObject() { return { ...this, deliveryInfo: { ...this.deliveryInfo } }; },
        });
      },
    }),
    cleanups
  );

  for (let i = 0; i < 5; i += 1) {
    const res = createMockRes();
    await riderController.pickupOrderWithOtp(
      {
        params: { orderId: "ORD_PICKUP_LOCK_1" },
        body: { otp: "0000" },
        user: { _id: riderId, role: "rider" },
        app: { get: () => createMockIo() },
      },
      res,
      (err) => { throw err; }
    );
    assert.equal(res.statusCode, 400);
  }

  const lockedRes = createMockRes();
  await riderController.pickupOrderWithOtp(
    {
      params: { orderId: "ORD_PICKUP_LOCK_1" },
      body: { otp: "7391" },
      user: { _id: riderId, role: "rider" },
      app: { get: () => createMockIo() },
    },
    lockedRes,
    (err) => { throw err; }
  );
  assert.equal(lockedRes.statusCode, 429);
  assert.equal(lockedRes.body.reason, "OTP_ATTEMPTS_EXCEEDED");

  // Failed status releases claimed coupon via Coupon.findOneAndUpdate
  let couponReleaseFilter = null;
  stubMethod(
    Coupon,
    "findOneAndUpdate",
    async (filter) => {
      couponReleaseFilter = filter;
      return { _id: couponId };
    },
    cleanups
  );
  stubMethod(Rider, "findByIdAndUpdate", async () => ({}), cleanups);
  stubMethod(riderClient, "syncRiderStats", async () => ({}), cleanups);
  stubMethod(
    Order,
    "findOneAndUpdate",
    () => ({
      populate() { return this; },
      then(resolve) {
        resolve({
          _id: orderMongoId,
          orderId: "ORD_PICKUP_LOCK_1",
          riderId,
          appliedOfferId: couponId,
          status: "failed",
          deliveryInfo: { pickupOtpVerified: false },
          toObject() { return { ...this, deliveryInfo: { ...this.deliveryInfo } }; },
        });
      },
    }),
    cleanups
  );

  const failRes = createMockRes();
  await riderController.updateOrderStatusByRider(
    {
      params: { orderId: "ORD_PICKUP_LOCK_1" },
      body: { status: "failed", note: "Customer unreachable" },
      user: { _id: riderId, role: "rider" },
      app: { get: () => createMockIo() },
    },
    failRes,
    (err) => { throw err; }
  );
  assert.equal(failRes.statusCode, 200);
  assert.equal(String(couponReleaseFilter?._id), String(couponId));
});

test("acceptOrder prevents same-rider double-accept race and returns 409 when lock is active", async (context) => {
  const cleanups = [];
  context.after(() => {
    while (cleanups.length) cleanups.pop()();
  });

  const riderId = new mongoose.Types.ObjectId();
  const orderMongoId = new mongoose.Types.ObjectId();

  stubMethod(
    riderClient,
    "getRiderById",
    async () => ({
      _id: riderId,
      name: "Race Rider",
      phone: "9999999999",
      isVerified: true,
      isOnline: true,
      isAvailable: true,
      currentOrder: null,
    }),
    cleanups
  );
  stubMethod(
    Order,
    "findOne",
    () => ({
      select() { return this; },
      populate() { return this; },
      then(resolve) {
        resolve({
          _id: orderMongoId,
          orderId: "ORD_RACE_1",
          status: "ready_for_pickup",
          riderId: null,
          finalAmount: 200,
          deliveryInfo: { distance: 2.0 },
        });
      },
    }),
    cleanups
  );
  stubMethod(Order, "exists", async () => null, cleanups);
  stubMethod(Rider, "findOneAndUpdate", async () => null, cleanups);
  stubMethod(
    Rider,
    "findById",
    () => ({
      select() { return this; },
      lean: async () => ({
        _id: riderId,
        isAvailable: false,
        currentOrder: null,
        updatedAt: new Date(), // recent lock from concurrent accept request
      }),
    }),
    cleanups
  );

  const res = createMockRes();
  await riderController.acceptOrder(
    {
      params: { orderId: "ORD_RACE_1" },
      user: { _id: riderId, role: "rider", phone: "9999999999" },
      app: { get: () => createMockIo() },
    },
    res,
    (err) => { throw err; }
  );

  assert.equal(res.statusCode, 409);
  assert.equal(res.body.success, false);
});

test("localValidateCart enforces required addons, single-select groups, and deduplicates addonNames", async (context) => {
  const cleanups = [];
  context.after(() => {
    while (cleanups.length) cleanups.pop()();
  });

  const restaurantId = new mongoose.Types.ObjectId();
  const menuItemId = new mongoose.Types.ObjectId();

  stubMethod(
    Restaurant,
    "findById",
    async () => ({
      _id: restaurantId,
      name: "Addon Cafe",
      isActive: true,
      isOpen: true,
      deliveryPricingMode: "FLAT",
      deliveryFee: 0,
      taxRate: 5,
    }),
    cleanups
  );
  stubMethod(
    MenuItem,
    "find",
    async () => [
      {
        _id: menuItemId,
        restaurantId,
        name: "Custom Pizza",
        price: 200,
        isAvailable: true,
        isVeg: true,
        isMRP: false,
        addonGroups: [
          {
            title: "Crust",
            isRequired: true,
            multiple: false,
            items: [
              { name: "Thin Crust", price: 0 },
              { name: "Cheese Burst", price: 60 },
            ],
          },
          {
            title: "Toppings",
            isRequired: false,
            multiple: true,
            items: [{ name: "Extra Cheese", price: 40 }],
          },
        ],
      },
    ],
    cleanups
  );
  stubMethod(
    Coupon,
    "find",
    () => ({
      populate: async () => [],
    }),
    cleanups
  );

  // 1. Missing required addon group
  const missingReq = await catalogClient.localValidateCart({
    restaurantId,
    items: [{ itemId: menuItemId, quantity: 1, addonNames: ["Extra Cheese"] }],
  });
  assert.equal(missingReq.isValid, false);
  assert.equal(missingReq.reason, "REQUIRED_ADDON_MISSING");

  // 2. Multiple selections in single-select group
  const multiSingle = await catalogClient.localValidateCart({
    restaurantId,
    items: [{ itemId: menuItemId, quantity: 1, addonNames: ["Thin Crust", "Cheese Burst"] }],
  });
  assert.equal(multiSingle.isValid, false);
  assert.equal(multiSingle.reason, "ADDON_MULTI_SELECT_NOT_ALLOWED");

  // 3. Duplicate addonNames in single-select group deduplicates cleanly and charges once
  const dedupOk = await catalogClient.localValidateCart({
    restaurantId,
    items: [
      {
        itemId: menuItemId,
        quantity: 1,
        addonNames: ["Cheese Burst", "cheese burst", "Extra Cheese", "EXTRA CHEESE"],
      },
    ],
  });
  assert.equal(dedupOk.isValid, true);
  assert.equal(dedupOk.subtotal, 300); // 200 + 60 + 40
});

test("rider/orders router lets admin/super_admin fall through /api/v1/orders/:orderId/status to restaurant/orders", async () => {
  const statusLayer = riderOrdersRouter.stack.find(
    (l) => l.route && l.route.path === "/:orderId/status"
  );
  assert.ok(statusLayer, "rider/orders should define /:orderId/status route");

  const patchHandles = statusLayer.route.stack.filter((s) => s.method === "patch");
  const fallthroughMw = patchHandles[0].handle;

  // Admin on /api/v1/orders/:orderId/status must call next('router')
  let nextArg = null;
  await fallthroughMw(
    { baseUrl: "/api/v1/orders", user: { role: "admin" }, body: { status: "delivered" } },
    {},
    (arg) => { nextArg = arg; }
  );
  assert.equal(nextArg, "router");

  // Super admin on /api/v1/orders/:orderId/status must call next('router')
  nextArg = null;
  await fallthroughMw(
    { baseUrl: "/api/v1/orders", admin: { role: "super_admin" }, user: { role: "super_admin" }, body: { status: "confirmed" } },
    {},
    (arg) => { nextArg = arg; }
  );
  assert.equal(nextArg, "router");

  // Rider on /api/v1/orders/:orderId/status must proceed (next() with no arg)
  nextArg = "unset";
  await fallthroughMw(
    { baseUrl: "/api/v1/orders", user: { role: "rider" }, body: { status: "picked_up" } },
    {},
    (arg) => { nextArg = arg; }
  );
  assert.equal(nextArg, undefined);

  // Admin on dedicated /api/v1/rider/orders/:orderId/status stays in rider/orders
  nextArg = "unset";
  await fallthroughMw(
    { baseUrl: "/api/v1/rider/orders", user: { role: "admin" }, body: { status: "delivered" } },
    {},
    (arg) => { nextArg = arg; }
  );
  assert.equal(nextArg, undefined);

  // Verify restaurant/orders /:orderId/status accepts admin & super_admin via requireRole
  const restStatusLayer = restaurantOrdersRouter.stack.find(
    (l) => l.route && l.route.path === "/:orderId/status"
  );
  assert.ok(restStatusLayer);
  const restRoleMw = restStatusLayer.route.stack.filter((s) => s.method === "patch")[0].handle;
  let passedAdmin = false;
  restRoleMw({ admin: { role: "admin" }, user: { role: "admin" } }, createMockRes(), () => {
    passedAdmin = true;
  });
  assert.equal(passedAdmin, true);
});

test("reconcilePendingCodLedgerOrders skips cleanly when DB disconnected and reconciles pending COD/fallback orders", async () => {
  const skipped = await reconcilePendingCodLedgerOrders();
  assert.deepEqual(skipped, { skipped: true, reconciledCount: 0 });

  const updates = [];
  const mockOrderModel = {
    find() {
      return {
        select() { return this; },
        populate() { return this; },
        sort() { return this; },
        limit: async () => [
          {
            _id: "ord_mongo_1",
            orderId: "ORD_COD_1",
            riderId: { _id: "r1" },
            paymentMethod: "cod",
            finalAmount: 250,
            deliveryInfo: { payoutSource: "local-fallback", codLedgerSynced: false },
          },
        ],
      };
    },
    async updateOne(filter, update) {
      updates.push({ filter, update });
      return { modifiedCount: 1 };
    },
  };

  const res = await reconcilePendingCodLedgerOrders({
    deps: {
      Order: mockOrderModel,
      logisticsClient: {
        async processOrderDeliveryPayout() {
          return {
            success: true,
            totalPayout: 42,
            source: "zewito-logistics-service",
            codLedgerSynced: true,
          };
        },
      },
    },
  });

  assert.deepEqual(res, { skipped: false, reconciledCount: 1 });
  assert.equal(updates.length, 1);
  assert.equal(updates[0].update.$set["deliveryInfo.payoutSource"], "zewito-logistics-service");
  assert.equal(updates[0].update.$set["deliveryInfo.riderEarnings"], 42);
  assert.equal(updates[0].update.$set["deliveryInfo.codLedgerSynced"], true);
});

test("Zomato early dispatch allows accepting preparing orders while blocking pickup until ready_for_pickup", async (context) => {
  const cleanups = [];
  context.after(() => {
    while (cleanups.length) cleanups.pop()();
  });

  const riderId = new mongoose.Types.ObjectId();
  const orderMongoId = new mongoose.Types.ObjectId();
  const restId = new mongoose.Types.ObjectId();
  const custId = new mongoose.Types.ObjectId();

  stubMethod(
    riderClient,
    "getRiderById",
    async () => ({
      _id: riderId,
      name: "Early Rider",
      phone: "9999999999",
      isVerified: true,
      isOnline: true,
      isAvailable: true,
      currentOrder: null,
    }),
    cleanups
  );

  // 1. getAvailableOrders includes preparing order with canPickupNow: false
  let availableQueryFilter = null;
  stubMethod(
    Order,
    "find",
    (filter) => {
      availableQueryFilter = filter;
      return {
        populate() { return this; },
        sort() { return this; },
        limit() { return this; },
        lean: async () => [
          {
            _id: orderMongoId,
            orderId: "ORD_EARLY_1",
            status: "preparing",
            restaurantId: { _id: restId, name: "Cafe", address: { geolocation: { latitude: 29.515, longitude: 75.455 } } },
            deliveryAddress: { coordinates: { lat: 29.52, lng: 75.46 } },
            finalAmount: 200,
          },
        ],
      };
    },
    cleanups
  );

  const availRes = createMockRes();
  await riderController.getAvailableOrders(
    { user: { _id: riderId, role: "rider" } },
    availRes,
    (err) => { throw err; }
  );
  assert.equal(availRes.statusCode, 200);
  assert.deepEqual(availableQueryFilter.status.$in, ["confirmed", "preparing", "ready_for_pickup"]);
  assert.equal(availRes.body.data[0].kitchenStatus, "preparing");
  assert.equal(availRes.body.data[0].canPickupNow, false);

  // 2. acceptOrder assigns rider while preserving 'preparing' kitchen status
  const earlyOrderDoc = {
    _id: orderMongoId,
    orderId: "ORD_EARLY_1",
    status: "preparing",
    riderId: null,
    restaurantId: { _id: restId, name: "Cafe", address: { geolocation: { latitude: 29.515, longitude: 75.455 } } },
    customerId: { _id: custId, name: "Customer", phone: "8888888888" },
    deliveryAddress: { coordinates: { lat: 29.52, lng: 75.46 } },
    finalAmount: 200,
    deliveryInfo: {},
    toObject() { return { ...this, deliveryInfo: { ...this.deliveryInfo } }; },
  };
  stubMethod(
    Order,
    "findOne",
    () => ({
      select() { return this; },
      populate() { return this; },
      then(resolve) { resolve(earlyOrderDoc); },
    }),
    cleanups
  );
  let claimedUpdate = null;
  stubMethod(
    Order,
    "findOneAndUpdate",
    (filter, update) => {
      claimedUpdate = { filter, update };
      return {
        populate() { return this; },
        then(resolve) {
          resolve({
            ...earlyOrderDoc,
            riderId,
            status: "preparing",
            deliveryInfo: { ...update.$set, pickupOtp: "4821" },
            toObject() { return { ...this, deliveryInfo: { ...this.deliveryInfo } }; },
          });
        },
      };
    },
    cleanups
  );
  stubMethod(
    Rider,
    "findOneAndUpdate",
    async () => ({ _id: riderId, isAvailable: false }),
    cleanups
  );
  stubMethod(Rider, "findByIdAndUpdate", async () => ({}), cleanups);
  stubMethod(riderClient, "syncRiderStats", async () => ({}), cleanups);

  const acceptRes = createMockRes();
  await riderController.acceptOrder(
    {
      params: { orderId: "ORD_EARLY_1" },
      user: { _id: riderId, role: "rider" },
      app: { get: () => createMockIo() },
    },
    acceptRes,
    (err) => { throw err; }
  );
  assert.equal(acceptRes.statusCode, 200);
  assert.equal(claimedUpdate.update.$set.status, "preparing");
  assert.equal(String(claimedUpdate.update.$set.riderId), String(riderId));

  // 3. Pickup while still 'preparing' rejects cleanly with 409 ORDER_STILL_PREPARING
  earlyOrderDoc.riderId = riderId;
  earlyOrderDoc.deliveryInfo = { pickupOtp: "4821", pickupOtpVerified: false };
  const earlyPickupRes = createMockRes();
  await riderController.pickupOrderWithOtp(
    {
      params: { orderId: "ORD_EARLY_1" },
      body: { otp: "4821" },
      user: { _id: riderId, role: "rider" },
      app: { get: () => createMockIo() },
    },
    earlyPickupRes,
    (err) => { throw err; }
  );
  assert.equal(earlyPickupRes.statusCode, 409);
  assert.equal(earlyPickupRes.body.reason, "ORDER_STILL_PREPARING");
});
