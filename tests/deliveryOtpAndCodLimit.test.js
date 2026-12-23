const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const {
  generatePickupOtp,
  ensureOrderDeliveryOtp,
  stripDeliveryOtp,
  verifyOtpConstantTime,
} = require("../src/utils/pickupOtp");
const { validateCodOrderLimit } = require("../src/services/orderPricingService");

const Order = require("../src/models/Order");
const Rider = require("../src/models/Rider");
const riderClient = require("../src/utils/riderClient");
const logisticsClient = require("../src/utils/logisticsClient");
const riderController = require("../src/controllers/riderController");

function createMockRes() {
  const res = {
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
  return res;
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

function stubMethod(obj, key, impl, cleanups) {
  const original = obj[key];
  obj[key] = impl;
  cleanups.push(() => {
    obj[key] = original;
  });
}

test("ensureOrderDeliveryOtp generates 4-digit OTP and respects forceRegenerate", () => {
  const order = { deliveryInfo: {} };
  const otp1 = ensureOrderDeliveryOtp(order);

  assert.match(otp1, /^\d{4}$/);
  assert.equal(order.deliveryInfo.deliveryOtp, otp1);
  assert.ok(order.deliveryInfo.deliveryOtpGeneratedAt instanceof Date);
  assert.equal(order.deliveryInfo.deliveryOtpVerified, false);
  assert.equal(order.deliveryInfo.deliveryOtpVerifiedAt, null);

  // Calling again without forceRegenerate keeps the same OTP
  const otp2 = ensureOrderDeliveryOtp(order, false);
  assert.equal(otp2, otp1);

  // Mark verified, then force regenerate resets verification metadata
  order.deliveryInfo.deliveryOtpVerified = true;
  order.deliveryInfo.deliveryOtpVerifiedAt = new Date();
  const otp3 = ensureOrderDeliveryOtp(order, true);
  assert.match(otp3, /^\d{4}$/);
  assert.equal(order.deliveryInfo.deliveryOtp, otp3);
  assert.equal(order.deliveryInfo.deliveryOtpVerified, false);
  assert.equal(order.deliveryInfo.deliveryOtpVerifiedAt, null);
});

test("stripDeliveryOtp removes both top-level and nested deliveryOtp safely", () => {
  const orderObj = {
    orderId: "ORD100",
    deliveryOtp: "4321",
    deliveryInfo: {
      pickupOtp: "1111",
      deliveryOtp: "4321",
      deliveryOtpVerified: false,
    },
  };

  const result = stripDeliveryOtp(orderObj);
  assert.equal("deliveryOtp" in result, false);
  assert.equal("deliveryOtp" in result.deliveryInfo, false);
  assert.equal(result.deliveryInfo.pickupOtp, "1111");
  assert.equal(result.deliveryInfo.deliveryOtpVerified, false);
  assert.equal(stripDeliveryOtp(null), null);
});

test("verifyOtpConstantTime validates matching OTPs and rejects mismatches", () => {
  const otp = generatePickupOtp();
  assert.equal(verifyOtpConstantTime(otp, otp), true);
  assert.equal(verifyOtpConstantTime(otp, ` ${otp} `), true);
  assert.equal(verifyOtpConstantTime(otp, "0000") && otp !== "0000", false);
  assert.equal(verifyOtpConstantTime("1234", "123"), false);
  assert.equal(verifyOtpConstantTime("1234", ""), false);
  assert.equal(verifyOtpConstantTime("", "1234"), false);
});

test("validateCodOrderLimit enforces positive finite MAX_COD_ORDER_AMOUNT only for COD orders", () => {
  const prevLimit = process.env.MAX_COD_ORDER_AMOUNT;
  try {
    delete process.env.MAX_COD_ORDER_AMOUNT;
    assert.equal(
      validateCodOrderLimit({ paymentMethod: "cod", finalAmount: 99999 }).allowed,
      true
    );

    process.env.MAX_COD_ORDER_AMOUNT = "";
    assert.equal(
      validateCodOrderLimit({ paymentMethod: "cod", finalAmount: 5000 }).allowed,
      true
    );

    process.env.MAX_COD_ORDER_AMOUNT = "0";
    assert.equal(
      validateCodOrderLimit({ paymentMethod: "cod", finalAmount: 5000 }).allowed,
      true
    );

    process.env.MAX_COD_ORDER_AMOUNT = "2000";
    const okAtLimit = validateCodOrderLimit({ paymentMethod: "cod", finalAmount: 2000 });
    assert.equal(okAtLimit.allowed, true);
    assert.equal(okAtLimit.maxCodAmount, 2000);

    const exceeded = validateCodOrderLimit({ paymentMethod: "cash_on_delivery", finalAmount: 2001 });
    assert.equal(exceeded.allowed, false);
    assert.equal(exceeded.reason, "COD_LIMIT_EXCEEDED");
    assert.equal(exceeded.maxCodAmount, 2000);
    assert.equal(exceeded.finalAmount, 2001);

    // Non-COD method is unaffected
    const onlineOk = validateCodOrderLimit({ paymentMethod: "online", finalAmount: 10000 });
    assert.equal(onlineOk.allowed, true);
  } finally {
    if (prevLimit === undefined) {
      delete process.env.MAX_COD_ORDER_AMOUNT;
    } else {
      process.env.MAX_COD_ORDER_AMOUNT = prevLimit;
    }
  }
});

test("deliverOrderWithOtp rejects missing/invalid delivery OTP and accepts valid OTP", async (context) => {
  const cleanups = [];
  const prevEnableOtp = process.env.ENABLE_DELIVERY_OTP;
  process.env.ENABLE_DELIVERY_OTP = "true";
  context.after(() => {
    while (cleanups.length) cleanups.pop()();
    if (prevEnableOtp === undefined) delete process.env.ENABLE_DELIVERY_OTP;
    else process.env.ENABLE_DELIVERY_OTP = prevEnableOtp;
  });

  const riderId = new mongoose.Types.ObjectId();
  const orderMongoId = new mongoose.Types.ObjectId();
  const customerId = new mongoose.Types.ObjectId();
  const restaurantId = new mongoose.Types.ObjectId();

  const makeExistingOrderDoc = () => {
    const doc = {
      _id: orderMongoId,
      orderId: "ORD_DELIV_1",
      riderId,
      customerId: { _id: customerId, name: "Asha" },
      restaurantId: { _id: restaurantId, name: "Bistro" },
      status: "arrived_at_location",
      paymentMethod: "cod",
      paymentStatus: "pending",
      finalAmount: 350,
      deliveryInfo: {
        pickupOtp: "1122",
        pickupOtpVerified: true,
        deliveryOtp: "6789",
        deliveryOtpVerified: false,
      },
      toObject() {
        return {
          ...this,
          deliveryInfo: { ...this.deliveryInfo },
        };
      },
    };
    return doc;
  };

  let capturedUpdate = null;
  stubMethod(riderClient, "getRiderById", async () => ({ _id: riderId, name: "Ravi" }), cleanups);
  stubMethod(riderClient, "syncRiderStats", async () => ({}), cleanups);
  stubMethod(Rider, "findByIdAndUpdate", async () => ({}), cleanups);
  stubMethod(Order, "findByIdAndUpdate", async () => ({}), cleanups);
  stubMethod(
    logisticsClient,
    "processOrderDeliveryPayout",
    async () => ({ totalPayout: 45, source: "local-fallback", codCollectedAmount: 350, codLedgerSynced: false }),
    cleanups
  );
  stubMethod(
    Order,
    "findOne",
    () => ({
      select() { return this; },
      populate() { return this; },
      then(resolve) { resolve(makeExistingOrderDoc()); },
    }),
    cleanups
  );
  stubMethod(
    Order,
    "findOneAndUpdate",
    (_filter, update) => {
      capturedUpdate = update;
      const updatedDoc = {
        ...makeExistingOrderDoc(),
        status: "delivered",
        paymentStatus: "paid",
        deliveryInfo: {
          ...makeExistingOrderDoc().deliveryInfo,
          deliveryOtpVerified: Boolean(update.$set["deliveryInfo.deliveryOtpVerified"]),
          deliveryOtpVerifiedAt: update.$set["deliveryInfo.deliveryOtpVerifiedAt"] || null,
          riderEarnings: 45,
        },
      };
      return {
        populate() { return this; },
        then(resolve) { resolve(updatedDoc); },
      };
    },
    cleanups
  );

  const io = createMockIo();

  // 1. Missing OTP -> 400 DELIVERY_OTP_REQUIRED
  const resMissing = createMockRes();
  await riderController.deliverOrderWithOtp(
    {
      params: { orderId: "ORD_DELIV_1" },
      body: {},
      user: { _id: riderId, role: "rider", phone: "9999999999" },
      app: { get: () => io },
    },
    resMissing,
    (err) => { throw err; }
  );
  assert.equal(resMissing.statusCode, 400);
  assert.equal(resMissing.body.reason, "DELIVERY_OTP_REQUIRED");

  // 2. Wrong OTP -> 400 INVALID_DELIVERY_OTP
  const resWrong = createMockRes();
  await riderController.deliverOrderWithOtp(
    {
      params: { orderId: "ORD_DELIV_1" },
      body: { deliveryOtp: "0000" },
      user: { _id: riderId, role: "rider", phone: "9999999999" },
      app: { get: () => io },
    },
    resWrong,
    (err) => { throw err; }
  );
  assert.equal(resWrong.statusCode, 400);
  assert.equal(resWrong.body.reason, "INVALID_DELIVERY_OTP");

  // 3. Valid OTP -> 200, sets verified timestamps, strips OTPs from response
  const resOk = createMockRes();
  await riderController.deliverOrderWithOtp(
    {
      params: { orderId: "ORD_DELIV_1" },
      body: { otp: "6789" },
      user: { _id: riderId, role: "rider", phone: "9999999999" },
      app: { get: () => io },
    },
    resOk,
    (err) => { throw err; }
  );
  assert.equal(resOk.statusCode, 200);
  assert.equal(resOk.body.success, true);
  assert.equal(capturedUpdate.$set["deliveryInfo.deliveryOtpVerified"], true);
  assert.ok(capturedUpdate.$set["deliveryInfo.deliveryOtpVerifiedAt"] instanceof Date);
  assert.equal("deliveryOtp" in resOk.body.data.order, false);
  assert.equal("deliveryOtp" in resOk.body.data.order.deliveryInfo, false);
  assert.equal("pickupOtp" in resOk.body.data.order.deliveryInfo, false);
});

test("deliverOrderWithOtp supports admin override without riderClient lookup or customer OTP", async (context) => {
  const cleanups = [];
  const prevEnableOtp = process.env.ENABLE_DELIVERY_OTP;
  process.env.ENABLE_DELIVERY_OTP = "true";
  context.after(() => {
    while (cleanups.length) cleanups.pop()();
    if (prevEnableOtp === undefined) delete process.env.ENABLE_DELIVERY_OTP;
    else process.env.ENABLE_DELIVERY_OTP = prevEnableOtp;
  });

  const adminId = new mongoose.Types.ObjectId();
  const assignedRiderId = new mongoose.Types.ObjectId();
  const orderMongoId = new mongoose.Types.ObjectId();
  const customerId = new mongoose.Types.ObjectId();
  const restaurantId = new mongoose.Types.ObjectId();

  let riderLookupCalled = false;
  let syncedRiderId = null;
  let payoutRiderArg = null;
  let capturedQuery = null;
  let capturedUpdate = null;

  stubMethod(riderClient, "getRiderById", async () => {
    riderLookupCalled = true;
    return null;
  }, cleanups);
  stubMethod(riderClient, "syncRiderStats", async (id) => {
    syncedRiderId = id;
    return {};
  }, cleanups);
  stubMethod(Rider, "findByIdAndUpdate", async () => ({}), cleanups);
  stubMethod(Order, "findByIdAndUpdate", async () => ({}), cleanups);
  stubMethod(
    logisticsClient,
    "processOrderDeliveryPayout",
    async (_order, riderObj) => {
      payoutRiderArg = riderObj;
      return { totalPayout: 50, source: "local-fallback", codCollectedAmount: 420, codLedgerSynced: false };
    },
    cleanups
  );

  const makeExistingOrderDoc = () => ({
    _id: orderMongoId,
    orderId: "ORD_ADMIN_1",
    riderId: assignedRiderId,
    customerId: { _id: customerId, name: "Customer" },
    restaurantId: { _id: restaurantId, name: "Kitchen" },
    status: "out_for_delivery",
    paymentMethod: "cod",
    paymentStatus: "pending",
    finalAmount: 420,
    deliveryInfo: {
      pickupOtp: "2233",
      pickupOtpVerified: true,
      deliveryOtp: "9876",
      deliveryOtpVerified: false,
    },
    toObject() {
      return { ...this, deliveryInfo: { ...this.deliveryInfo } };
    },
  });

  stubMethod(
    Order,
    "findOne",
    (query) => {
      capturedQuery = query;
      return {
        select() { return this; },
        populate() { return this; },
        then(resolve) { resolve(makeExistingOrderDoc()); },
      };
    },
    cleanups
  );
  stubMethod(
    Order,
    "findOneAndUpdate",
    (_filter, update) => {
      capturedUpdate = update;
      const updated = {
        ...makeExistingOrderDoc(),
        status: "delivered",
        paymentStatus: "paid",
        riderId: { _id: assignedRiderId, name: "Partner" },
      };
      return {
        populate() { return this; },
        then(resolve) { resolve(updated); },
      };
    },
    cleanups
  );

  const io = createMockIo();
  const res = createMockRes();

  await riderController.deliverOrderWithOtp(
    {
      params: { orderId: "ORD_ADMIN_1" },
      body: {},
      admin: { _id: adminId },
      user: { _id: adminId, role: "admin" },
      app: { get: () => io },
    },
    res,
    (err) => { throw err; }
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(riderLookupCalled, false);
  assert.equal("riderId" in capturedQuery, false);
  assert.equal(String(syncedRiderId), String(assignedRiderId));
  assert.equal(String(payoutRiderArg._id), String(assignedRiderId));
  assert.equal(capturedUpdate.$push.statusHistory.note, "Admin delivery override");
  assert.equal("deliveryOtp" in res.body.data.order, false);
  assert.equal("deliveryOtp" in res.body.data.order.deliveryInfo, false);
});

test("pickupOrderWithOtp generates deliveryOtp and emits order_delivery_otp_ready ONLY to user room", async (context) => {
  const cleanups = [];
  context.after(() => {
    while (cleanups.length) cleanups.pop()();
  });

  const riderId = new mongoose.Types.ObjectId();
  const orderMongoId = new mongoose.Types.ObjectId();
  const customerId = new mongoose.Types.ObjectId();
  const restaurantId = new mongoose.Types.ObjectId();

  stubMethod(riderClient, "getRiderById", async () => ({ _id: riderId, name: "Rider One" }), cleanups);

  const makeExistingOrderDoc = () => ({
    _id: orderMongoId,
    orderId: "ORD_PICK_1",
    riderId,
    customerId: { _id: customerId, name: "Customer" },
    restaurantId: { _id: restaurantId, name: "Cafe" },
    status: "assigned_to_rider",
    paymentMethod: "cod",
    paymentStatus: "pending",
    finalAmount: 220,
    deliveryInfo: {
      pickupOtp: "4567",
      pickupOtpVerified: false,
    },
    toObject() {
      return { ...this, deliveryInfo: { ...this.deliveryInfo } };
    },
  });

  let capturedUpdate = null;
  stubMethod(
    Order,
    "findOne",
    () => ({
      select() { return this; },
      populate() { return this; },
      then(resolve) { resolve(makeExistingOrderDoc()); },
    }),
    cleanups
  );
  stubMethod(
    Order,
    "findOneAndUpdate",
    (_filter, update) => {
      capturedUpdate = update;
      const updated = {
        ...makeExistingOrderDoc(),
        status: "picked_up",
        deliveryInfo: {
          ...makeExistingOrderDoc().deliveryInfo,
          pickupOtpVerified: true,
          deliveryOtp: update.$set["deliveryInfo.deliveryOtp"],
          deliveryOtpGeneratedAt: update.$set["deliveryInfo.deliveryOtpGeneratedAt"],
          deliveryOtpVerified: false,
          deliveryOtpVerifiedAt: null,
        },
      };
      return {
        populate() { return this; },
        then(resolve) { resolve(updated); },
      };
    },
    cleanups
  );

  const io = createMockIo();
  const res = createMockRes();

  await riderController.pickupOrderWithOtp(
    {
      params: { orderId: "ORD_PICK_1" },
      body: { otp: "4567" },
      user: { _id: riderId, role: "rider", phone: "8888888888" },
      app: { get: () => io },
    },
    res,
    (err) => { throw err; }
  );

  assert.equal(res.statusCode, 200);
  assert.match(capturedUpdate.$set["deliveryInfo.deliveryOtp"], /^\d{4}$/);
  assert.equal(capturedUpdate.$set["deliveryInfo.deliveryOtpVerified"], false);
  assert.equal(capturedUpdate.$set["deliveryInfo.deliveryOtpVerifiedAt"], null);

  // Delivery OTP must NOT appear in HTTP response to rider
  assert.equal("deliveryOtp" in res.body.data.order, false);
  assert.equal("deliveryOtp" in res.body.data.order.deliveryInfo, false);
  assert.equal("pickupOtp" in res.body.data.order.deliveryInfo, false);

  // Dedicated socket event sent ONLY to user_<customerId>
  const otpReadyEvents = io.emitted.filter((e) => e.event === "order_delivery_otp_ready");
  assert.equal(otpReadyEvents.length, 1);
  assert.equal(otpReadyEvents[0].room, `user_${customerId}`);
  assert.equal(otpReadyEvents[0].payload.deliveryOtp, capturedUpdate.$set["deliveryInfo.deliveryOtp"]);

  // Shared rooms must never contain deliveryOtp
  const sharedEvents = io.emitted.filter((e) => e.room === "order_ORD_PICK_1");
  assert.ok(sharedEvents.length > 0);
  for (const evt of sharedEvents) {
    assert.equal("deliveryOtp" in evt.payload, false);
  }
});
