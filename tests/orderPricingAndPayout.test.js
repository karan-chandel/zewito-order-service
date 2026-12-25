const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  calculateOrderTotals,
  buildRoute,
  normalizeOrderBillDetails,
  encodePolyline,
} = require("../src/services/orderPricingService");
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

test("calculateOrderTotals preserves FLAT configuredDeliveryFee subsidy and uses authoritative pricingSummary", () => {
  const flatTotals = calculateOrderTotals({
    subtotal: 250,
    discountApplied: 0,
    distanceKm: 3.0,
    restaurantSnapshot: {
      deliveryPricingMode: "FLAT",
      configuredDeliveryFee: 50,
      deliveryFee: 0, // overwritten customer fee from snapshot must not wipe base fee
      minOrderForFreeDelivery: 199,
      freeDeliveryEnabled: true,
      deliverySubsidyBearer: "PLATFORM",
      taxRate: 5,
    },
  });
  assert.equal(flatTotals.deliveryFee, 0);
  assert.equal(flatTotals.deliveryPricing.baseDeliveryFee, 50);
  assert.equal(flatTotals.deliveryPricing.subsidyAmount, 50);
  assert.equal(flatTotals.deliveryPricing.subsidyBearer, "PLATFORM");
  assert.equal(flatTotals.deliveryPricing.freeDeliveryApplied, true);
  assert.equal(flatTotals.finalAmount, 263);

  const authSummaryTotals = calculateOrderTotals({
    subtotal: 160,
    discountApplied: 20,
    distanceKm: 3.2,
    restaurantSnapshot: { taxRate: 5 },
    pricingSummary: {
      subtotal: 160,
      discount: 20,
      taxableAmount: 140,
      taxRate: 5,
      tax: 7,
      deliveryFee: 30,
      rawTotal: 177,
      roundOff: 0,
      finalAmount: 177,
      deliveryPricing: {
        pricingMode: "DISTANCE_SLAB",
        distanceKm: 3.2,
        baseDeliveryFee: 30,
        customerDeliveryFee: 30,
        subsidyAmount: 0,
        subsidyBearer: "NONE",
        freeDeliveryThreshold: 199,
        freeDeliveryApplied: false,
      },
    },
  });
  assert.equal(authSummaryTotals.tax, 7);
  assert.equal(authSummaryTotals.deliveryFee, 30);
  assert.equal(authSummaryTotals.finalAmount, 177);
});

test("normalizeOrderBillDetails builds consistent summary for trackOrder/getOrderById and legacy orders", () => {
  const legacyOrder = {
    orderId: "ORDLEGACY1",
    subtotal: 160,
    deliveryFee: 30,
    tax: 8,
    finalAmount: 198,
    coupon: { code: "SAVE20", discountAmount: 20 },
    deliveryInfo: { distance: 3.1, riderEarnings: 35 },
    items: [{ name: "Pasta", price: 80, quantity: 2, isFreebie: false }],
  };
  const summary = normalizeOrderBillDetails(legacyOrder);
  assert.equal(legacyOrder.couponDiscount, 20);
  assert.equal(legacyOrder.taxableAmount, 140);
  assert.equal(legacyOrder.rawTotal, 178);
  assert.equal(legacyOrder.roundOff, 20);
  assert.equal(summary.couponDiscount, 20);
  assert.equal(summary.finalAmount, 198);
  assert.equal(summary.deliveryPricing.distanceKm, 3.1);
  assert.equal(summary.deliveryPricing.actualDeliveryCost, 35);
});

test("buildRoute generates non-empty encoded polyline when valid coordinates exist", () => {
  const polyline = encodePolyline([
    [29.51548, 75.45554],
    [29.5152, 75.4521],
  ]);
  assert.equal(typeof polyline, "string");
  assert.ok(polyline.length > 4);

  const route = buildRoute({
    restaurantId: {
      name: "Our Cafe Time",
      address: { geolocation: { latitude: 29.51548, longitude: 75.45554 }, addressLine1: "Nahar Colony", city: "Fatehabad" },
    },
    deliveryAddress: {
      coordinates: { lat: 29.5152, lng: 75.4521 },
      addressLine1: "Shop 4",
      city: "Fatehabad",
    },
    route: { polyline: "" },
    deliveryInfo: { distance: 0.34 },
  });
  assert.equal(route.polyline, polyline);
  assert.equal(route.distance, 0.34);
});

test("buildRoute and Haversine preserve 3-decimal distance (~3.5m = 0.003 km) across route, deliveryInfo, and deliveryPricing", () => {
  const { calculateHaversineKm } = require("../src/utils/deliveryFeePolicy");
  const distKm = calculateHaversineKm(29.5154814, 75.4555417, 29.5155126, 75.4555406);
  assert.equal(distKm, 0.003);

  const legacyZeroOrder = {
    restaurantId: {
      name: "Our Cafe Time",
      address: {
        geolocation: { latitude: 29.5154814, longitude: 75.4555417 },
        addressLine1: "Nahar Colony",
        city: "Fatehabad",
      },
    },
    deliveryAddress: {
      coordinates: { lat: 29.5155126, lng: 75.4555406 },
      addressLine1: "Near Cafe",
      city: "Fatehabad",
    },
    route: { polyline: "" },
    deliveryInfo: { distance: 0 },
    deliveryPricing: { distanceKm: 0 },
  };

  const route = buildRoute(legacyZeroOrder);
  assert.equal(route.distance, 0.003);
  assert.equal(legacyZeroOrder.deliveryInfo.distance, 0.003);
  assert.equal(legacyZeroOrder.deliveryPricing.distanceKm, 0.003);

  const roadRouteOrder = {
    restaurantId: legacyZeroOrder.restaurantId,
    deliveryAddress: legacyZeroOrder.deliveryAddress,
    route: { polyline: "mockPoly", distance: 0.45 },
    deliveryInfo: { distance: 0.003 },
    deliveryPricing: { distanceKm: 0.003 },
  };
  const preservedRoadRoute = buildRoute(roadRouteOrder);
  assert.equal(preservedRoadRoute.distance, 0.45);
  assert.equal(roadRouteOrder.deliveryInfo.distance, 0.003);
});
