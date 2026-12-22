const { test } = require("node:test");
const assert = require("node:assert/strict");
const { calculateOrderTotals, buildRoute } = require("../src/services/orderPricingService");
const { getPeakHourBonus, calculateDeliveryEarnings } = require("../src/utils/deliveryUtils");
const { isValidCoord, validateDeliveryServiceability } = require("../src/utils/deliveryFeePolicy");

test("validateDeliveryServiceability blocks distances beyond 6 km and requires coords when enforced", () => {
  const sameSpot = validateDeliveryServiceability({ distanceKm: 0, restaurant: { name: "kk bakery" }, requireDistance: true });
  assert.equal(sameSpot.isServiceable, true);
  assert.equal(sameSpot.distanceKm, 0);

  const ok = validateDeliveryServiceability({ distanceKm: 6, restaurant: { name: "kk bakery" } });
  assert.equal(ok.isServiceable, true);
  const blocked = validateDeliveryServiceability({ distanceKm: 43.06, restaurant: { name: "kk bakery" } });
  assert.equal(blocked.isServiceable, false);
  assert.equal(blocked.reason, "OUT_OF_DELIVERY_RANGE");

  const missingCoords = validateDeliveryServiceability({ distanceKm: null, restaurant: { name: "kk bakery" }, requireDistance: true });
  assert.equal(missingCoords.isServiceable, false);
  assert.equal(missingCoords.reason, "DELIVERY_COORDINATES_REQUIRED");
});

test("isValidCoord and buildRoute reject (0,0) and out-of-range coordinates", () => {
  assert.equal(isValidCoord(0, 0), false);
  assert.equal(isValidCoord(95, 75), false);
  assert.equal(isValidCoord(29.515, 75.455), true);

  const route = buildRoute({
    restaurantId: { name: "Our Cafe Time", address: { geolocation: { latitude: 0, longitude: 0 }, addressLine1: "Main Road", city: "Fatehabad" } },
    deliveryAddress: { coordinates: { lat: 0, lng: 0 }, addressLine1: "Shop 4", city: "Fatehabad" },
    deliveryInfo: { distance: 0 },
  });
  assert.equal(route.restaurantLocation.lat, null);
  assert.equal(route.restaurantLocation.lng, null);
  assert.equal(route.customerLocation.lat, null);
  assert.equal(route.customerLocation.lng, null);
  assert.equal(route.distance, 0);
});

test("calculateOrderTotals decouples rider payout from customer free delivery and rounds payable to whole rupee", () => {
  // Subtotal ₹250 >= ₹199 -> Customer gets FREE delivery (₹0), Rider still gets distance-based earning!
  const totals = calculateOrderTotals({
    subtotal: 250,
    discountApplied: 0,
    distanceKm: 3.5,
    restaurantSnapshot: {
      deliveryPricingMode: "DISTANCE_SLAB",
      deliveryFee: 0,
      minOrderForFreeDelivery: 199,
      freeDeliveryEnabled: true,
      deliverySubsidyBearer: "PLATFORM",
      taxRate: 5,
    },
  });

  assert.equal(totals.deliveryFee, 0);
  assert.equal(totals.deliveryPricing.baseDeliveryFee, 30);
  assert.equal(totals.deliveryPricing.subsidyAmount, 30);
  assert.equal(totals.deliveryPricing.subsidyBearer, "PLATFORM");
  assert.equal(totals.tax, 12.5);
  assert.equal(totals.rawTotal, 262.5);
  assert.equal(totals.finalAmount, 263);
  assert.equal(totals.roundOff, 0.5);
  // Rider payout for 3.5km is at least ₹35 base fare (completely independent of customer's ₹0 fee)
  assert.ok(totals.estimatedRiderEarnings >= 35);
  assert.equal(totals.deliveryPricing.actualDeliveryCost, totals.estimatedRiderEarnings);
});

test("calculateOrderTotals handles COD order ₹130 + ₹0 flat free restaurant with 5% tax -> ₹137", () => {
  const totals = calculateOrderTotals({
    subtotal: 130,
    discountApplied: 0,
    distanceKm: 1.5,
    restaurantSnapshot: {
      deliveryPricingMode: "FLAT",
      deliveryFee: 0,
      taxRate: 5,
    },
  });

  assert.equal(totals.deliveryFee, 0);
  assert.equal(totals.tax, 6.5);
  assert.equal(totals.rawTotal, 136.5);
  assert.equal(totals.finalAmount, 137);
  assert.equal(totals.roundOff, 0.5);
  assert.ok(totals.estimatedRiderEarnings >= 25);
});

test("getPeakHourBonus uses Asia/Kolkata IST consistently regardless of server timezone", () => {
  // 13:00 IST is 07:30 UTC -> should trigger +5 lunch peak bonus
  const lunchUtc = new Date("2026-12-21T07:30:00.000Z");
  assert.equal(getPeakHourBonus(lunchUtc), 5);

  // 20:00 IST is 14:30 UTC -> should trigger +10 dinner peak bonus
  const dinnerUtc = new Date("2026-12-21T14:30:00.000Z");
  assert.equal(getPeakHourBonus(dinnerUtc), 10);

  // 16:00 IST is 10:30 UTC -> off-peak = 0
  const offPeakUtc = new Date("2026-12-21T10:30:00.000Z");
  assert.equal(getPeakHourBonus(offPeakUtc), 0);
});

test("calculateDeliveryEarnings never shrinks below base ₹25 for valid distances", () => {
  assert.ok(calculateDeliveryEarnings(1.2, 0) >= 25);
  assert.ok(calculateDeliveryEarnings(6.0, 0) >= 50);
  assert.ok(calculateDeliveryEarnings(12.0, 0) >= 123); // 103 distance + 20 long distance bonus
});
