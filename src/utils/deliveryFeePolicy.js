const toPaise = (value) => Math.round((Number(value) || 0) * 100);
const fromPaise = (paise) => Math.round(Number(paise) || 0) / 100;
const round2 = (value) => fromPaise(toPaise(value));
const roundDistanceKm = (value) => Math.round((Number(value) || 0) * 1000) / 1000;

const DEFAULT_FREE_DELIVERY_MIN_ORDER = (() => {
  const raw = Number(process.env.FREE_DELIVERY_MIN_ORDER);
  return Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : 199;
})();

const MAX_DELIVERY_RADIUS_KM = (() => {
  const raw = Number(process.env.MAX_DELIVERY_RADIUS_KM);
  return Number.isFinite(raw) && raw > 0 ? round2(raw) : 6;
})();

const isValidCoord = (lat, lng) => {
  if (lat === null || lat === undefined || lng === null || lng === undefined || lat === "" || lng === "") {
    return false;
  }
  const nLat = Number(lat);
  const nLng = Number(lng);
  return (
    Number.isFinite(nLat) &&
    Number.isFinite(nLng) &&
    Math.abs(nLat) <= 90 &&
    Math.abs(nLng) <= 180 &&
    !(Math.abs(nLat) <= 0.0001 && Math.abs(nLng) <= 0.0001)
  );
};

function calculateHaversineKm(lat1, lng1, lat2, lng2) {
  if (!isValidCoord(lat1, lng1) || !isValidCoord(lat2, lng2)) return null;
  const R = 6371;
  const dLat = ((Number(lat2) - Number(lat1)) * Math.PI) / 180;
  const dLng = ((Number(lng2) - Number(lng1)) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((Number(lat1) * Math.PI) / 180) *
      Math.cos((Number(lat2) * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const rawKm = R * c;
  if (rawKm <= 0) return 0;
  const roundedKm = roundDistanceKm(rawKm);
  return roundedKm > 0 ? roundedKm : 0.001;
}

/**
 * Customer delivery fee slab (completely decoupled from Rider payout slabs).
 */
function getCustomerDistanceSlabFee(distanceKm) {
  const km = Number(distanceKm);
  if (!Number.isFinite(km) || km <= 0) return 20;
  if (km <= 2) return 20;
  if (km <= 4) return 30;
  if (km <= 7) return 45;
  return 45 + Math.ceil(km - 7) * 8;
}

function resolveMaxDeliveryRadiusKm(restaurant = {}) {
  if (process.env.ALLOW_CUSTOM_RESTAURANT_RADIUS === "true") {
    const custom = Number(restaurant?.deliveryRadius);
    if (Number.isFinite(custom) && custom > 0) return round2(custom);
  }
  return MAX_DELIVERY_RADIUS_KM;
}

function validateDeliveryServiceability({ distanceKm = null, restaurant = {}, requireDistance = false } = {}) {
  const maxRadiusKm = resolveMaxDeliveryRadiusKm(restaurant);
  if (process.env.ENABLE_DELIVERY_RADIUS_CHECK === "false") {
    return { isServiceable: true, distanceKm, maxRadiusKm };
  }
  const hasDistance =
    distanceKm !== null &&
    distanceKm !== undefined &&
    distanceKm !== "" &&
    Number.isFinite(Number(distanceKm)) &&
    Number(distanceKm) >= 0;
  if (!hasDistance) {
    if (requireDistance) {
      return {
        isServiceable: false,
        reason: "DELIVERY_COORDINATES_REQUIRED",
        distanceKm: null,
        maxRadiusKm,
        message: "Valid delivery address coordinates (latitude, longitude) are required to check delivery range.",
      };
    }
    return { isServiceable: true, distanceKm: null, maxRadiusKm };
  }
  const dist = roundDistanceKm(Number(distanceKm));
  if (dist > maxRadiusKm) {
    const restName = restaurant?.nameSnapshot || restaurant?.name || "this restaurant";
    return {
      isServiceable: false,
      reason: "OUT_OF_DELIVERY_RANGE",
      distanceKm: dist,
      maxRadiusKm,
      message: `Delivery is only available within ${maxRadiusKm} km of ${restName} (selected address is ${dist} km away).`,
    };
  }
  return { isServiceable: true, distanceKm: dist, maxRadiusKm };
}

function resolveRestaurantCoordinates(restaurant) {
  if (!restaurant) return null;
  const lat =
    restaurant.address?.geolocation?.latitude ??
    restaurant.coordinates?.lat ??
    restaurant.address?.coordinates?.lat;
  const lng =
    restaurant.address?.geolocation?.longitude ??
    restaurant.coordinates?.lng ??
    restaurant.address?.coordinates?.lng;
  return isValidCoord(lat, lng) ? { lat: Number(lat), lng: Number(lng) } : null;
}

function computeCustomerDeliveryFee({ subtotal = 0, distanceKm = null, restaurant = {} } = {}) {
  const useDistanceModel = process.env.ENABLE_DISTANCE_DELIVERY_FEE !== "false";
  const pricingMode =
    !useDistanceModel || restaurant?.deliveryPricingMode === "FLAT"
      ? "FLAT"
      : "DISTANCE_SLAB";

  const hasValidDistance =
    distanceKm !== null &&
    distanceKm !== undefined &&
    distanceKm !== "" &&
    Number.isFinite(Number(distanceKm)) &&
    Number(distanceKm) >= 0;
  const effectiveDistance = hasValidDistance ? roundDistanceKm(Number(distanceKm)) : null;

  const configuredFlatFee = Math.max(
    0,
    Math.round(Number(restaurant?.configuredDeliveryFee ?? restaurant?.deliveryFee ?? 0))
  );

  let baseDeliveryFee = 0;
  if (pricingMode === "FLAT") {
    baseDeliveryFee = configuredFlatFee;
  } else if (hasValidDistance) {
    baseDeliveryFee = getCustomerDistanceSlabFee(effectiveDistance);
  } else {
    baseDeliveryFee = configuredFlatFee > 0 ? configuredFlatFee : 20;
  }

  const configuredThreshold =
    restaurant?.minOrderForFreeDelivery !== undefined &&
    restaurant?.minOrderForFreeDelivery !== null
      ? Number(restaurant.minOrderForFreeDelivery)
      : DEFAULT_FREE_DELIVERY_MIN_ORDER;
  const freeDeliveryThreshold =
    restaurant?.freeDeliveryEnabled !== false &&
    Number.isFinite(configuredThreshold) &&
    configuredThreshold > 0
      ? configuredThreshold
      : null;

  const freeDeliveryApplied = Boolean(
    freeDeliveryThreshold !== null &&
      Number(subtotal || 0) >= freeDeliveryThreshold &&
      baseDeliveryFee > 0
  );

  const customerDeliveryFee = freeDeliveryApplied ? 0 : baseDeliveryFee;
  const subsidyAmount = freeDeliveryApplied ? baseDeliveryFee : 0;
  const subsidyBearer = freeDeliveryApplied
    ? restaurant?.deliverySubsidyBearer === "RESTAURANT"
      ? "RESTAURANT"
      : "PLATFORM"
    : "NONE";

  return {
    pricingMode,
    distanceKm: effectiveDistance,
    baseDeliveryFee,
    customerDeliveryFee,
    subsidyAmount,
    subsidyBearer,
    freeDeliveryThreshold,
    freeDeliveryApplied,
  };
}

/**
 * Integer-paise precision billing with whole-rupee finalAmount and explicit roundOff.
 */
function calculateRoundedBillTotals({
  subtotal = 0,
  discountApplied = 0,
  customerDeliveryFee = 0,
  taxRate = 5,
} = {}) {
  const subtotalPaise = Math.max(0, toPaise(subtotal));
  const rawDiscountPaise = Math.max(0, toPaise(discountApplied));
  const discountPaise = Math.min(subtotalPaise, rawDiscountPaise);
  const taxablePaise = Math.max(0, subtotalPaise - discountPaise);

  const normalizedTaxRate =
    taxRate !== undefined && taxRate !== null && Number.isFinite(Number(taxRate))
      ? Number(taxRate)
      : 5;
  const taxPaise = Math.round((taxablePaise * normalizedTaxRate) / 100);
  const deliveryFeePaise = Math.max(0, toPaise(customerDeliveryFee));
  const rawTotalPaise = taxablePaise + deliveryFeePaise + taxPaise;

  const rawTotal = fromPaise(rawTotalPaise);
  const finalAmount =
    process.env.ENABLE_RUPEE_ROUNDING === "false"
      ? rawTotal
      : Math.round(rawTotalPaise / 100);
  const roundOff = fromPaise(toPaise(finalAmount) - rawTotalPaise);

  return {
    subtotal: fromPaise(subtotalPaise),
    discount: fromPaise(discountPaise),
    taxableAmount: fromPaise(taxablePaise),
    taxRate: normalizedTaxRate,
    tax: fromPaise(taxPaise),
    deliveryFee: fromPaise(deliveryFeePaise),
    rawTotal,
    roundOff,
    finalAmount,
  };
}

module.exports = {
  toPaise,
  fromPaise,
  round2,
  DEFAULT_FREE_DELIVERY_MIN_ORDER,
  MAX_DELIVERY_RADIUS_KM,
  isValidCoord,
  calculateHaversineKm,
  getCustomerDistanceSlabFee,
  resolveMaxDeliveryRadiusKm,
  validateDeliveryServiceability,
  resolveRestaurantCoordinates,
  computeCustomerDeliveryFee,
  calculateRoundedBillTotals,
};
