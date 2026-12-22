const Coupon = require("../models/Coupon");
const { calculateDeliveryEarnings } = require("../utils/deliveryUtils");
const {
  isValidCoord,
  round2: roundCurrency,
  computeCustomerDeliveryFee,
  calculateRoundedBillTotals,
} = require("../utils/deliveryFeePolicy");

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
    polyline: orderObj.route?.polyline || "",
    distance: orderObj.deliveryInfo?.distance ?? null,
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

function calculateOrderTotals({ subtotal, discountApplied, restaurantSnapshot = {}, distanceKm = null }) {
  const effectiveDistance =
    distanceKm !== undefined && distanceKm !== null
      ? Number(distanceKm)
      : restaurantSnapshot.distanceKm !== undefined && restaurantSnapshot.distanceKm !== null
        ? Number(restaurantSnapshot.distanceKm)
        : null;

  const deliveryPricing = computeCustomerDeliveryFee({
    subtotal,
    distanceKm: effectiveDistance,
    restaurant: restaurantSnapshot,
  });

  const taxRate =
    restaurantSnapshot.taxRate !== undefined && restaurantSnapshot.taxRate !== null
      ? Number(restaurantSnapshot.taxRate)
      : 5;

  const billTotals = calculateRoundedBillTotals({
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

module.exports = {
  roundCurrency,
  calculateDeliveryProgress,
  parseDeliveryMinutes,
  enrichOrderTiming,
  buildRoute,
  buildOrderItems,
  calculateOrderTotals,
  claimCouponAndBuildOfferSnapshot,
  releaseClaimedCoupon,
};
