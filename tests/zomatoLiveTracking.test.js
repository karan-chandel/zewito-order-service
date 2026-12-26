const test = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret";
process.env.INTERNAL_SERVICE_SECRET = process.env.INTERNAL_SERVICE_SECRET || "test-internal-secret";

const {
  formatDistanceLabel,
  computeLiveTrackingSnapshot,
} = require("../src/services/orderPricingService");
const { evaluateArrivalGeofence } = require("../src/controllers/riderController");

test("formatDistanceLabel prevents '0.0 km' on short deliveries and uses metres/doorstep copy", () => {
  assert.equal(formatDistanceLabel(0.03), "At your doorstep");
  assert.equal(formatDistanceLabel(0.35), "350 m");
  assert.equal(formatDistanceLabel(1.42), "1.4 km");
  assert.equal(formatDistanceLabel(0.4, { isArrived: true }), "At your doorstep");
});

test("computeLiveTrackingSnapshot switches from restaurant leg to rider->customer leg when picked up", () => {
  const restaurantLocation = { lat: 29.51548, lng: 75.45554 };
  const customerLocation = { lat: 29.519, lng: 75.459 };
  const riderLocation = { lat: 29.5182, lng: 75.4582, accuracyMeters: 12, locationConfidence: "high" };

  const prePickup = computeLiveTrackingSnapshot({
    status: "preparing",
    route: { distance: 0.65, polyline: "restPoly", restaurantLocation, customerLocation },
    restaurantLocation,
    customerLocation,
    currentRiderLocation: null,
    estimatedDeliveryMinutes: 25,
  });
  assert.equal(prePickup.legType, "RESTAURANT_TO_CUSTOMER");
  assert.equal(prePickup.distanceLabel, "650 m");
  assert.equal(prePickup.polyline, "restPoly");

  const earlyAssigned = computeLiveTrackingSnapshot({
    status: "preparing",
    route: { distance: 0.65, polyline: "restPoly", restaurantLocation, customerLocation },
    restaurantLocation,
    customerLocation,
    currentRiderLocation: riderLocation,
    liveRoadRoute: { polyline: "riderToRestPoly", roadDistanceKm: 0.32, durationMinutes: 2 },
  });
  assert.equal(earlyAssigned.legType, "RIDER_TO_RESTAURANT");
  assert.equal(earlyAssigned.polyline, "riderToRestPoly");
  assert.equal(earlyAssigned.distanceLabel, "320 m");

  const inTransit = computeLiveTrackingSnapshot({
    status: "out_for_delivery",
    route: { distance: 0.65, polyline: "restPoly", restaurantLocation, customerLocation },
    restaurantLocation,
    customerLocation,
    currentRiderLocation: riderLocation,
    liveRoadRoute: { polyline: "riderToCustPoly", roadDistanceKm: 0.14, durationMinutes: 1 },
  });
  assert.equal(inTransit.legType, "RIDER_TO_CUSTOMER");
  assert.equal(inTransit.polyline, "riderToCustPoly");
  assert.equal(inTransit.distanceLabel, "140 m");
  assert.equal(inTransit.etaLabel, "~1 min away");
  assert.equal(inTransit.riderAccuracyMeters, 12);
});

test("evaluateArrivalGeofence blocks arrived_at_location outside 200m and allows within 200m", () => {
  const far = evaluateArrivalGeofence({
    riderLat: 29.51548,
    riderLng: 75.45554,
    customerLat: 29.519,
    customerLng: 75.459,
    accuracyMeters: 220,
    maxDistanceMeters: 200,
  });
  assert.equal(far.allowed, false);
  assert.equal(far.reason, "ARRIVAL_OUT_OF_GEOFENCE");
  assert.ok(far.distanceMeters > 200);
  assert.match(far.message, /Move outdoors/i);

  const near = evaluateArrivalGeofence({
    riderLat: 29.5188,
    riderLng: 75.4588,
    customerLat: 29.519,
    customerLng: 75.459,
    accuracyMeters: 15,
    maxDistanceMeters: 200,
  });
  assert.equal(near.allowed, true);
  assert.ok(near.distanceMeters <= 200);
});

test("deliverOrderWithOtp enforces 5-attempt OTP brute-force lockout with HTTP 429", async () => {
  const mongoose = require("mongoose");
  const Order = require("../src/models/Order");
  const riderClient = require("../src/utils/riderClient");
  const riderController = require("../src/controllers/riderController");

  const mockOrderId = new mongoose.Types.ObjectId();
  const mockRiderId = new mongoose.Types.ObjectId();
  const originalGetRider = riderClient.getRiderById;
  const originalFindOne = Order.findOne;

  const makeChain = (doc) => ({
    select() { return this; },
    populate() { return this; },
    then(resolve, reject) { return Promise.resolve(doc).then(resolve, reject); },
  });

  riderClient.getRiderById = async () => ({ _id: mockRiderId, name: "Test Rider" });
  Order.findOne = () =>
    makeChain({
      _id: mockOrderId,
      orderId: "ORD_LOCK_TEST_1",
      riderId: mockRiderId,
      status: "arrived_at_location",
      paymentMethod: "cod",
      paymentStatus: "pending",
      deliveryInfo: { pickupOtpVerified: true, deliveryOtp: "4821" },
    });

  try {
    const runDeliver = async (otp) => {
      const res = {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; },
      };
      await riderController.deliverOrderWithOtp(
        {
          params: { orderId: "ORD_LOCK_TEST_1" },
          user: { _id: mockRiderId, role: "rider" },
          body: { otp },
        },
        res,
        () => {}
      );
      return res;
    };

    for (let i = 0; i < 5; i += 1) {
      const failRes = await runDeliver("9999");
      assert.equal(failRes.statusCode, 400);
      assert.equal(failRes.body.reason, "INVALID_DELIVERY_OTP");
    }

    const lockedRes = await runDeliver("4821");
    assert.equal(lockedRes.statusCode, 429);
    assert.equal(lockedRes.body.reason, "OTP_ATTEMPTS_EXCEEDED");
  } finally {
    riderClient.getRiderById = originalGetRider;
    Order.findOne = originalFindOne;
  }
});
