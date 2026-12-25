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
    currentRiderLocation: riderLocation,
    estimatedDeliveryMinutes: 25,
  });
  assert.equal(prePickup.legType, "RESTAURANT_TO_CUSTOMER");
  assert.equal(prePickup.distanceLabel, "650 m");
  assert.equal(prePickup.polyline, "restPoly");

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
