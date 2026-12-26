const Coupon = require("../models/Coupon");
const { calculateDeliveryEarnings } = require("../utils/deliveryUtils");
const {
  isValidCoord,
  round2: roundCurrency,
  calculateHaversineKm,
  computeCustomerDeliveryFee,
  calculateRoundedBillTotals,
} = require("../utils/deliveryFeePolicy");

/**
 * Encodes a list of [lat, lng] coordinate pairs using Google's Encoded Polyline Algorithm (1e5 precision).
 */
function encodePolyline(points = []) {
  if (!Array.isArray(points) || points.length < 2) return "";
  let prevLat = 0;
  let prevLng = 0;
  let encoded = "";

  const encodeValue = (current, prev) => {
    let diff = Math.round(current * 1e5) - Math.round(prev * 1e5);
    diff = diff < 0 ? ~(diff << 1) : diff << 1;
    let out = "";
    while (diff >= 0x20) {
      out += String.fromCharCode((0x20 | (diff & 0x1f)) + 63);
      diff >>= 5;
    }
    out += String.fromCharCode(diff + 63);
    return out;
  };

  for (const pt of points) {
    if (!Array.isArray(pt) || pt.length < 2 || !isValidCoord(pt[0], pt[1])) continue;
    const lat = Number(pt[0]);
    const lng = Number(pt[1]);
    encoded += encodeValue(lat, prevLat);
    encoded += encodeValue(lng, prevLng);
    prevLat = lat;
    prevLng = lng;
  }
  return encoded;
}

/**
 * Resolves a road-following OSRM route (encoded polyline + roadDistanceKm)
 * with a deterministic 2-point polyline fallback.
 */
async function resolveRouteDetails(restCoords, custCoords) {
  if (!restCoords || !custCoords) return { polyline: "", roadDistanceKm: null, durationMinutes: null };
  if (!isValidCoord(restCoords.lat, restCoords.lng) || !isValidCoord(custCoords.lat, custCoords.lng)) {
    return { polyline: "", roadDistanceKm: null, durationMinutes: null };
  }
  const fallback = encodePolyline([
    [restCoords.lat, restCoords.lng],
    [custCoords.lat, custCoords.lng],
  ]);

  if (process.env.ENABLE_OSRM_POLYLINE === "false" || process.env.NODE_ENV === "test") {
    return { polyline: fallback, roadDistanceKm: null, durationMinutes: null };
  }

  try {
    const osrmBase = (process.env.OSRM_BASE_URL || "https://router.project-osrm.org").replace(/\/+$/, "");
    const url = `${osrmBase}/route/v1/driving/${restCoords.lng},${restCoords.lat};${custCoords.lng},${custCoords.lat}?overview=full&geometries=polyline`;
    const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
    if (res.ok) {
      const json = await res.json();
      const firstRoute = json?.routes?.[0];
      const geom = firstRoute?.geometry;
      const rawMeters = Number(firstRoute?.distance);
      const rawDurationSec = Number(firstRoute?.duration);
      const roadDistanceKm =
        Number.isFinite(rawMeters) && rawMeters > 0
          ? Math.round((rawMeters / 1000) * 1000) / 1000
          : null;
      const durationMinutes =
        Number.isFinite(rawDurationSec) && rawDurationSec > 0
          ? Math.max(1, Math.round(rawDurationSec / 60))
          : null;
      if (typeof geom === "string" && geom.length > 0) {
        return { polyline: geom, roadDistanceKm, durationMinutes };
      }
    }
  } catch {
    // Non-blocking fallback to 2-point encoded polyline
  }
  return { polyline: fallback, roadDistanceKm: null, durationMinutes: null };
}

/**
 * Formats a distance in km into a human-friendly label (e.g. "At your doorstep", "350 m", "1.4 km").
 * Avoids showing confusing "0.0 km" on short deliveries.
 */
function formatDistanceLabel(distanceKm, { isArrived = false } = {}) {
  if (isArrived) return "At your doorstep";
  if (distanceKm === null || distanceKm === undefined || distanceKm === "") return null;
  const km = Number(distanceKm);
  if (!Number.isFinite(km) || km < 0) return null;
  if (km <= 0.05) return "At your doorstep";
  if (km < 1) return `${Math.max(1, Math.round(km * 1000))} m`;
  return `${Math.round(km * 10) / 10} km`;
}

/**
 * Builds a Zomato-style stage-aware live tracking snapshot:
 * - Pre-pickup: Restaurant -> Customer (or Rider -> Restaurant when assigned)
 * - In-transit (`picked_up`, `out_for_delivery`, `arrived_at_location`): Rider -> Customer live leg
 */
function computeLiveTrackingSnapshot({
  status,
  route = null,
  restaurantLocation = null,
  customerLocation = null,
  currentRiderLocation = null,
  liveRoadRoute = null,
  estimatedDeliveryMinutes = 30,
} = {}) {
  const normalizedStatus = String(status || "").toLowerCase();
  const isArrived = normalizedStatus === "arrived_at_location";
  const isTerminal = normalizedStatus === "delivered" || normalizedStatus === "cancelled";

  const hasRider = Boolean(
    currentRiderLocation &&
      isValidCoord(Number(currentRiderLocation.lat), Number(currentRiderLocation.lng))
  );
  const restPoint = restaurantLocation || route?.restaurantLocation || null;
  const custPoint = customerLocation || route?.customerLocation || null;
  const hasRest = Boolean(restPoint && isValidCoord(Number(restPoint.lat), Number(restPoint.lng)));
  const hasCust = Boolean(custPoint && isValidCoord(Number(custPoint.lat), Number(custPoint.lng)));

  const isInTransit = ["picked_up", "out_for_delivery", "arrived_at_location"].includes(normalizedStatus);
  const isAssignedToPickup = ["assigned_to_rider", "ready_for_pickup", "preparing", "confirmed"].includes(normalizedStatus);

  let legType = "RESTAURANT_TO_CUSTOMER";
  let origin = hasRest ? { lat: Number(restPoint.lat), lng: Number(restPoint.lng) } : null;
  let destination = hasCust ? { lat: Number(custPoint.lat), lng: Number(custPoint.lng) } : null;

  if (isInTransit && hasRider && hasCust) {
    legType = "RIDER_TO_CUSTOMER";
    origin = { lat: Number(currentRiderLocation.lat), lng: Number(currentRiderLocation.lng) };
  } else if (isAssignedToPickup && hasRider && hasRest) {
    legType = "RIDER_TO_RESTAURANT";
    origin = { lat: Number(currentRiderLocation.lat), lng: Number(currentRiderLocation.lng) };
    destination = { lat: Number(restPoint.lat), lng: Number(restPoint.lng) };
  }

  let remainingDistanceKm = null;
  if (isTerminal) {
    remainingDistanceKm = 0;
  } else if (liveRoadRoute?.roadDistanceKm !== undefined && liveRoadRoute?.roadDistanceKm !== null) {
    remainingDistanceKm = liveRoadRoute.roadDistanceKm;
  } else if (legType === "RESTAURANT_TO_CUSTOMER" && route?.distance !== undefined && route?.distance !== null) {
    remainingDistanceKm = Math.round(Number(route.distance) * 1000) / 1000;
  } else if (origin && destination) {
    remainingDistanceKm = calculateHaversineKm(origin.lat, origin.lng, destination.lat, destination.lng);
  }

  let etaMinutes = null;
  if (!isTerminal) {
    if (isArrived || (remainingDistanceKm !== null && remainingDistanceKm <= 0.05 && isInTransit)) {
      etaMinutes = 0;
    } else if (liveRoadRoute?.durationMinutes !== undefined && liveRoadRoute?.durationMinutes !== null) {
      etaMinutes = liveRoadRoute.durationMinutes;
    } else if (isInTransit && remainingDistanceKm !== null) {
      etaMinutes = Math.max(1, Math.round((remainingDistanceKm / 20) * 60));
    } else {
      etaMinutes = parseDeliveryMinutes(estimatedDeliveryMinutes, 30);
    }
  }

  const fallbackLegPolyline =
    origin && destination
      ? encodePolyline([
          [origin.lat, origin.lng],
          [destination.lat, destination.lng],
        ])
      : "";
  const activePolyline =
    legType === "RESTAURANT_TO_CUSTOMER"
      ? route?.polyline || fallbackLegPolyline
      : liveRoadRoute?.polyline || fallbackLegPolyline;

  const distanceLabel = isTerminal
    ? normalizedStatus === "delivered"
      ? "Delivered"
      : "Cancelled"
    : formatDistanceLabel(remainingDistanceKm, {
        isArrived: isArrived || (isInTransit && remainingDistanceKm !== null && remainingDistanceKm <= 0.05),
      });

  const etaLabel = isTerminal
    ? distanceLabel
    : etaMinutes === 0
      ? "At your doorstep"
      : etaMinutes !== null
        ? `~${etaMinutes} min${etaMinutes === 1 ? "" : "s"} away`
        : null;

  return {
    legType,
    origin,
    destination,
    polyline: activePolyline,
    remainingDistanceKm,
    distanceLabel,
    etaMinutes,
    etaLabel,
    arrivalGeofenceMeters: Number(process.env.ARRIVAL_GEOFENCE_METERS || 200),
    riderAccuracyMeters: currentRiderLocation?.accuracyMeters ?? null,
    riderLocationConfidence: currentRiderLocation?.locationConfidence ?? null,
  };
}

/**
 * Resolves a road-following OSRM encoded polyline with a deterministic 2-point fallback.
 */
async function resolveRoutePolyline(restCoords, custCoords) {
  const { polyline } = await resolveRouteDetails(restCoords, custCoords);
  return polyline;
}

function calculateDeliveryProgress(status) {
  const progressMap = {
    pending: 10,
    confirmed: 20,
    preparing: 40,
    ready_for_pickup: 60,
    assigned_to_rider: 70,
    picked_up: 80,
    out_for_delivery: 90,
    arrived_at_location: 95,
    delivered: 100,
    cancelled: 0,
  };
  return progressMap[status] || 0;
}

function parseDeliveryMinutes(rawValue, fallback = 30) {
  if (rawValue === undefined || rawValue === null || rawValue === "") {
    return fallback;
  }
  const numeric = typeof rawValue === "number" ? rawValue : parseInt(String(rawValue), 10);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return fallback;
  }
  return Math.min(300, Math.round(numeric));
}

function enrichOrderTiming(orderObj, now = new Date()) {
  if (!orderObj) return orderObj;
  const etaMinutes = parseDeliveryMinutes(orderObj.estimatedDeliveryMinutes, 30);
  orderObj.estimatedDeliveryMinutes = etaMinutes;
  orderObj.orderConfirmedAt = orderObj.orderConfirmedAt || null;

  const normalizedStatus = String(orderObj.status || "").toLowerCase();
  const anchorRaw = orderObj.orderConfirmedAt || orderObj.createdAt;
  const anchorDate = anchorRaw ? new Date(anchorRaw) : null;
  const explicitDeadline = orderObj.estimatedDelivery ? new Date(orderObj.estimatedDelivery) : null;

  let prepDeadlineAt = null;
  if (explicitDeadline && !Number.isNaN(explicitDeadline.getTime())) {
    prepDeadlineAt = explicitDeadline;
  } else if (anchorDate && !Number.isNaN(anchorDate.getTime())) {
    prepDeadlineAt = new Date(anchorDate.getTime() + etaMinutes * 60000);
  }

  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const deadlineMs = prepDeadlineAt ? prepDeadlineAt.getTime() : null;
  const isPreparingPhase = normalizedStatus === "confirmed" || normalizedStatus === "preparing";
  const isPrepOverdue = Boolean(isPreparingPhase && deadlineMs !== null && nowMs > deadlineMs);
  const prepOverdueMinutes = isPrepOverdue ? Math.max(1, Math.floor((nowMs - deadlineMs) / 60000)) : 0;

  orderObj.prepDeadlineAt = prepDeadlineAt ? prepDeadlineAt.toISOString() : null;
  orderObj.isPrepOverdue = isPrepOverdue;
  orderObj.prepOverdueMinutes = prepOverdueMinutes;
  return orderObj;
}

function buildRoute(orderObj) {
  if (!orderObj.restaurantId || !orderObj.deliveryAddress) {
    return null;
  }

  let restLat, restLng;
  if (orderObj.restaurantId.address?.geolocation) {
    restLat = orderObj.restaurantId.address.geolocation.latitude;
    restLng = orderObj.restaurantId.address.geolocation.longitude;
  } else if (orderObj.restaurantId.coordinates) {
    restLat = orderObj.restaurantId.coordinates.lat;
    restLng = orderObj.restaurantId.coordinates.lng;
  } else if (orderObj.restaurantId.address?.coordinates) {
    restLat = orderObj.restaurantId.address.coordinates.lat;
    restLng = orderObj.restaurantId.address.coordinates.lng;
  }

  const restAddress =
    orderObj.restaurantId.address?.addressLine1 ||
    `${orderObj.restaurantId.name}, ${orderObj.restaurantId.address?.city || ""}`;

  let custLat, custLng;
  if (orderObj.deliveryAddress?.coordinates) {
    custLat = orderObj.deliveryAddress.coordinates.lat ?? orderObj.deliveryAddress.coordinates.latitude;
    custLng = orderObj.deliveryAddress.coordinates.lng ?? orderObj.deliveryAddress.coordinates.longitude;
  }
  if (custLat === undefined && orderObj.deliveryAddress?.latitude !== undefined) {
    custLat = orderObj.deliveryAddress.latitude;
    custLng = orderObj.deliveryAddress.longitude;
  }
  if (custLat === undefined && orderObj.customerId?.addresses && orderObj.customerId.addresses.length > 0) {
    const primaryAddress =
      orderObj.customerId.addresses.find((a) => a.isDefault) || orderObj.customerId.addresses[0];
    custLat = primaryAddress.latitude;
    custLng = primaryAddress.longitude;
  }

  const addrLine = orderObj.deliveryAddress?.addressLine1 || "";
  const cityStr = orderObj.deliveryAddress?.city || "";
  const custAddress = `${addrLine}${addrLine && cityStr ? ", " : ""}${cityStr}` || "Customer Location";

  const restHasValidCoords = isValidCoord(restLat, restLng);
  const custHasValidCoords = isValidCoord(custLat, custLng);
  const existingPolyline = typeof orderObj.route?.polyline === "string" ? orderObj.route.polyline.trim() : "";
  const resolvedPolyline =
    existingPolyline ||
    (restHasValidCoords && custHasValidCoords
      ? encodePolyline([
          [Number(restLat), Number(restLng)],
          [Number(custLat), Number(custLng)],
        ])
      : "");

  const haversineDistanceKm =
    restHasValidCoords && custHasValidCoords
      ? calculateHaversineKm(Number(restLat), Number(restLng), Number(custLat), Number(custLng))
      : null;

  const rawStoredDistance =
    orderObj.deliveryInfo?.distance ??
    orderObj.deliveryPricing?.distanceKm ??
    orderObj.route?.distance ??
    null;

  const shouldUseHaversine =
    rawStoredDistance === null ||
    rawStoredDistance === undefined ||
    (Number(rawStoredDistance) === 0 && haversineDistanceKm !== null && haversineDistanceKm > 0);

  const resolvedDistance = shouldUseHaversine
    ? haversineDistanceKm
    : Math.round(Number(rawStoredDistance) * 1000) / 1000;

  const rawRouteDistance = Number(orderObj.route?.distance);
  const routeDistance =
    Number.isFinite(rawRouteDistance) && rawRouteDistance > 0
      ? Math.round(rawRouteDistance * 1000) / 1000
      : resolvedDistance;

  if (resolvedDistance !== null && Number.isFinite(resolvedDistance)) {
    if (orderObj.deliveryInfo && typeof orderObj.deliveryInfo === "object") {
      orderObj.deliveryInfo.distance = resolvedDistance;
    }
    if (orderObj.deliveryPricing && typeof orderObj.deliveryPricing === "object") {
      orderObj.deliveryPricing.distanceKm = resolvedDistance;
    }
  }

  return {
    restaurantLocation: {
      lat: restHasValidCoords ? Number(restLat) : null,
      lng: restHasValidCoords ? Number(restLng) : null,
      address: restAddress,
    },
    customerLocation: {
      lat: custHasValidCoords ? Number(custLat) : null,
      lng: custHasValidCoords ? Number(custLng) : null,
      address: custAddress,
    },
    polyline: resolvedPolyline,
    distance: routeDistance,
  };
}

function buildOrderItems(verifiedItems = [], freebieItem = null) {
  const orderItems = verifiedItems.map((v) => ({
    menuItemId: v.itemId,
    name: v.nameSnapshot,
    price: v.finalUnitTotal,
    quantity: v.quantity,
    variant: v.variantSnapshot,
    addons: v.modifierSnapshots,
    specialInstructions: v.specialInstructions || "",
    isVeg: v.isVeg,
    isFreebie: false,
    itemTotal: v.itemLineTotal,
  }));

  if (freebieItem && freebieItem.menuItemId) {
    orderItems.push({
      menuItemId: freebieItem.menuItemId,
      name: freebieItem.name,
      price: 0,
      quantity: freebieItem.quantity || 1,
      variant: null,
      addons: [],
      specialInstructions: "Complimentary Freebie Offer",
      isVeg: freebieItem.isVeg !== false,
      isFreebie: true,
      itemTotal: 0,
    });
  }

  return orderItems;
}

function calculateOrderTotals({
  subtotal,
  discountApplied,
  restaurantSnapshot = {},
  distanceKm = null,
  pricingSummary = null,
}) {
  const effectiveDistance =
    distanceKm !== undefined && distanceKm !== null
      ? Number(distanceKm)
      : restaurantSnapshot.distanceKm !== undefined && restaurantSnapshot.distanceKm !== null
        ? Number(restaurantSnapshot.distanceKm)
        : null;

  const hasAuthoritativePricing =
    pricingSummary &&
    typeof pricingSummary === "object" &&
    Number.isFinite(Number(pricingSummary.finalAmount)) &&
    pricingSummary.deliveryPricing &&
    (effectiveDistance === null ||
      pricingSummary.deliveryPricing.distanceKm === null ||
      Math.abs(Number(pricingSummary.deliveryPricing.distanceKm) - Number(effectiveDistance)) <= 0.05);

  const deliveryPricing = hasAuthoritativePricing
    ? { ...pricingSummary.deliveryPricing }
    : computeCustomerDeliveryFee({
        subtotal,
        distanceKm: effectiveDistance,
        restaurant: restaurantSnapshot,
      });

  const taxRate = hasAuthoritativePricing
    ? Number(pricingSummary.taxRate ?? restaurantSnapshot.taxRate ?? 5)
    : restaurantSnapshot.taxRate !== undefined && restaurantSnapshot.taxRate !== null
      ? Number(restaurantSnapshot.taxRate)
      : 5;

  const billTotals = hasAuthoritativePricing
    ? {
        subtotal: roundCurrency(pricingSummary.subtotal ?? subtotal),
        discount: roundCurrency(pricingSummary.discount ?? discountApplied),
        taxableAmount: roundCurrency(pricingSummary.taxableAmount),
        taxRate,
        tax: roundCurrency(pricingSummary.tax),
        deliveryFee: roundCurrency(pricingSummary.deliveryFee ?? deliveryPricing.customerDeliveryFee),
        rawTotal: roundCurrency(pricingSummary.rawTotal),
        roundOff: roundCurrency(pricingSummary.roundOff),
        finalAmount: Number(pricingSummary.finalAmount),
      }
    : calculateRoundedBillTotals({
        subtotal,
        discountApplied,
        customerDeliveryFee: deliveryPricing.customerDeliveryFee,
        taxRate,
      });

  const payoutDistanceKm =
    effectiveDistance !== null && Number.isFinite(effectiveDistance) && effectiveDistance > 0
      ? effectiveDistance
      : 2.0;
  const estimatedRiderEarnings = calculateDeliveryEarnings(payoutDistanceKm, billTotals.finalAmount);

  return {
    deliveryFee: billTotals.deliveryFee,
    discount: billTotals.discount,
    taxableAmount: billTotals.taxableAmount,
    taxRate: billTotals.taxRate,
    tax: billTotals.tax,
    rawTotal: billTotals.rawTotal,
    roundOff: billTotals.roundOff,
    finalAmount: billTotals.finalAmount,
    estimatedRiderEarnings,
    deliveryPricing: {
      ...deliveryPricing,
      actualDeliveryCost: estimatedRiderEarnings,
    },
  };
}

/**
 * Normalizes bill fields on an Order JSON object and builds a canonical `summary`
 * matching `POST /orders` across `my-orders`, `/:orderId`, and `/track/:orderId`.
 */
function normalizeOrderBillDetails(orderObj) {
  if (!orderObj || typeof orderObj !== "object") return null;

  const subtotal = roundCurrency(orderObj.subtotal ?? 0);
  const couponDiscount = roundCurrency(
    orderObj.couponDiscount ??
      orderObj.discount ??
      orderObj.coupon?.discountAmount ??
      orderObj.offerSnapshot?.discountAmount ??
      0
  );
  const deliveryFee = roundCurrency(
    orderObj.deliveryFee ?? orderObj.deliveryInfo?.deliveryFee ?? 0
  );
  const taxableAmount =
    orderObj.taxableAmount !== undefined && orderObj.taxableAmount !== null
      ? roundCurrency(orderObj.taxableAmount)
      : roundCurrency(Math.max(0, subtotal - couponDiscount));
  const taxRate =
    orderObj.taxRate !== undefined && orderObj.taxRate !== null
      ? Number(orderObj.taxRate)
      : 5;
  const tax = roundCurrency(orderObj.tax ?? 0);
  const computedRaw = roundCurrency(taxableAmount + deliveryFee + tax);
  const rawTotal =
    orderObj.rawTotal !== undefined && orderObj.rawTotal !== null && Number(orderObj.rawTotal) > 0
      ? roundCurrency(orderObj.rawTotal)
      : computedRaw;
  const finalAmount =
    orderObj.finalAmount !== undefined && orderObj.finalAmount !== null
      ? roundCurrency(orderObj.finalAmount)
      : Math.round(rawTotal);
  const roundOff =
    orderObj.roundOff !== undefined && orderObj.roundOff !== null && (Number(orderObj.rawTotal) > 0 || Number(orderObj.roundOff) !== 0)
      ? roundCurrency(orderObj.roundOff)
      : roundCurrency(finalAmount - rawTotal);

  const freebieItem =
    Array.isArray(orderObj.items)
      ? orderObj.items.find((item) => item && item.isFreebie === true) || null
      : null;

  const normalizedDeliveryPricing = {
    pricingMode: orderObj.deliveryPricing?.pricingMode || "DISTANCE_SLAB",
    distanceKm: orderObj.deliveryPricing?.distanceKm ?? orderObj.deliveryInfo?.distance ?? null,
    baseDeliveryFee: roundCurrency(orderObj.deliveryPricing?.baseDeliveryFee ?? deliveryFee),
    customerDeliveryFee: roundCurrency(orderObj.deliveryPricing?.customerDeliveryFee ?? deliveryFee),
    actualDeliveryCost: roundCurrency(
      orderObj.deliveryPricing?.actualDeliveryCost ?? orderObj.deliveryInfo?.riderEarnings ?? 0
    ),
    subsidyAmount: roundCurrency(orderObj.deliveryPricing?.subsidyAmount ?? 0),
    subsidyBearer: orderObj.deliveryPricing?.subsidyBearer || "NONE",
    freeDeliveryThreshold: orderObj.deliveryPricing?.freeDeliveryThreshold ?? null,
    freeDeliveryApplied: Boolean(orderObj.deliveryPricing?.freeDeliveryApplied),
  };

  orderObj.subtotal = subtotal;
  orderObj.deliveryFee = deliveryFee;
  orderObj.couponDiscount = couponDiscount;
  orderObj.discount = couponDiscount;
  orderObj.taxableAmount = taxableAmount;
  orderObj.taxRate = taxRate;
  orderObj.tax = tax;
  orderObj.rawTotal = rawTotal;
  orderObj.roundOff = roundOff;
  orderObj.finalAmount = finalAmount;
  orderObj.deliveryPricing = normalizedDeliveryPricing;

  return {
    subtotal,
    deliveryFee,
    taxableAmount,
    taxRate,
    tax,
    rawTotal,
    roundOff,
    couponDiscount,
    discount: couponDiscount,
    freebieItem: freebieItem || null,
    offerSnapshot: orderObj.offerSnapshot || null,
    finalAmount,
    deliveryPricing: normalizedDeliveryPricing,
    estimatedDelivery: orderObj.estimatedDelivery || null,
    estimatedDeliveryMinutes: orderObj.estimatedDeliveryMinutes ?? 30,
    orderConfirmedAt: orderObj.orderConfirmedAt || null,
    orderId: orderObj.orderId,
  };
}

async function claimCouponAndBuildOfferSnapshot({ couponSnapshot, discount }) {
  if (!couponSnapshot || (discount <= 0 && (couponSnapshot.freebieValue || 0) <= 0)) {
    return {
      ok: true,
      appliedCoupon: null,
      appliedOfferId: null,
      offerSnapshot: null,
      claimedCouponId: null,
    };
  }

  let claimedCouponId = null;
  if (couponSnapshot.couponId) {
    const claimed = await Coupon.findOneAndUpdate(
      {
        _id: couponSnapshot.couponId,
        status: { $in: ["ACTIVE", "SCHEDULED"] },
        isActive: { $ne: false },
        $or: [
          { usageLimit: null },
          { usageLimit: 0 },
          { $expr: { $lt: ["$usedCount", "$usageLimit"] } },
        ],
      },
      { $inc: { usedCount: 1 } },
      { new: true }
    );
    if (!claimed) {
      return {
        ok: false,
        status: 400,
        error: "Offer usage limit exceeded or offer is no longer active",
        reason: "USAGE_LIMIT_EXCEEDED",
      };
    }
    claimedCouponId = claimed._id;
  }

  const appliedOfferId = couponSnapshot.couponId || null;
  const appliedCoupon = {
    couponId: couponSnapshot.couponId || undefined,
    code: couponSnapshot.code,
    discountAmount: discount,
  };

  const freebieValue = roundCurrency(couponSnapshot.freebieValue || 0);
  const totalBenefit = roundCurrency(discount + freebieValue);
  const rShare = Number(couponSnapshot.restaurantSharePercent ?? 100);
  const pShare = Number(couponSnapshot.platformSharePercent ?? 0);
  const restaurantCostShare = roundCurrency((totalBenefit * rShare) / 100);
  const platformCostShare = roundCurrency(totalBenefit - restaurantCostShare);

  const offerSnapshot = {
    couponId: couponSnapshot.couponId || undefined,
    code: couponSnapshot.code,
    offerType: couponSnapshot.offerType || "PROMO_CODE",
    discountType: couponSnapshot.discountType,
    discountValue: couponSnapshot.discountValue || 0,
    discountAmount: discount,
    freebieItemId: couponSnapshot.freebieItemId || undefined,
    freebieName: couponSnapshot.freebieName || undefined,
    freebieQuantity: couponSnapshot.freebieQuantity || 0,
    freebieValue,
    restaurantSharePercent: rShare,
    platformSharePercent: pShare,
    restaurantCostShare,
    platformCostShare,
    title: couponSnapshot.title || couponSnapshot.code,
  };

  return {
    ok: true,
    appliedCoupon,
    appliedOfferId,
    offerSnapshot,
    claimedCouponId,
  };
}

async function releaseClaimedCoupon(couponId) {
  if (!couponId) return;
  try {
    await Coupon.findOneAndUpdate(
      { _id: couponId, usedCount: { $gt: 0 } },
      { $inc: { usedCount: -1 } }
    );
  } catch (err) {
    console.warn("Coupon usage rollback warning:", err.message);
  }
}

/**
 * Validates configurable COD maximum order limit when `MAX_COD_ORDER_AMOUNT`
 * (or explicit `maxCodAmount`) is set to a finite positive number > 0.
 */
function validateCodOrderLimit({ paymentMethod, finalAmount, maxCodAmount } = {}) {
  const normalizedMethod = String(paymentMethod || "").trim().toLowerCase();
  const isCod = ["cod", "cash_on_delivery", "cash"].includes(normalizedMethod);
  const numericFinal = Number(finalAmount);

  if (!isCod) {
    return {
      allowed: true,
      maxCodAmount: null,
      finalAmount: Number.isFinite(numericFinal) ? numericFinal : 0,
    };
  }

  const rawLimit = maxCodAmount !== undefined ? maxCodAmount : process.env.MAX_COD_ORDER_AMOUNT;
  if (rawLimit === undefined || rawLimit === null || String(rawLimit).trim() === "") {
    return {
      allowed: true,
      maxCodAmount: null,
      finalAmount: Number.isFinite(numericFinal) ? numericFinal : 0,
    };
  }

  const numericLimit = Number(rawLimit);
  if (!Number.isFinite(numericLimit) || numericLimit <= 0) {
    return {
      allowed: true,
      maxCodAmount: null,
      finalAmount: Number.isFinite(numericFinal) ? numericFinal : 0,
    };
  }

  if (Number.isFinite(numericFinal) && numericFinal > numericLimit) {
    return {
      allowed: false,
      reason: "COD_LIMIT_EXCEEDED",
      maxCodAmount: numericLimit,
      finalAmount: numericFinal,
      message: `Cash on Delivery is available up to ₹${numericLimit} per order. Your order total is ₹${numericFinal}.`,
    };
  }

  return {
    allowed: true,
    maxCodAmount: numericLimit,
    finalAmount: Number.isFinite(numericFinal) ? numericFinal : 0,
  };
}

module.exports = {
  roundCurrency,
  encodePolyline,
  formatDistanceLabel,
  computeLiveTrackingSnapshot,
  resolveRouteDetails,
  resolveRoutePolyline,
  calculateDeliveryProgress,
  parseDeliveryMinutes,
  enrichOrderTiming,
  buildRoute,
  buildOrderItems,
  calculateOrderTotals,
  normalizeOrderBillDetails,
  claimCouponAndBuildOfferSnapshot,
  releaseClaimedCoupon,
  validateCodOrderLimit,
};
