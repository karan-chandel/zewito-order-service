const mongoose = require("mongoose");
const Order = require("../models/Order");
const Cart = require("../models/Cart");

// Helper to query order by either custom orderId string or Mongo _id
const getOrderQuery = (id) => ({
  $or: [
    { orderId: id },
    ...(mongoose.Types.ObjectId.isValid(id) ? [{ _id: id }] : [])
  ]
});
const Restaurant = require("../models/Restaurant");
const MenuItem = require("../models/MenuItem");
const Customer = require("../models/Customer");
const RestaurantUser = require("../models/RestaurantUser");
const Admin = require("../models/Admin");
const Coupon = require("../models/Coupon");
const Rider = require("../models/Rider");
const IdempotencyKey = require("../models/IdempotencyKey");
const catalogClient = require("../utils/catalogClient");
const riderClient = require("../utils/riderClient");
const logisticsClient = require("../utils/logisticsClient");
const { getCachedOrderTracking, getCachedRiderPosition } = require("../utils/redisTracking");
const {
  getCustomerRestaurantOrderCount,
  getCustomerCouponUsageCounts,
} = require("../services/orderAnalyticsService");
const { createNotification, createRestaurantNotifications } = require('../utils/notificationHelper');
const { calculateDistance, calculateDeliveryEarnings } = require('../utils/deliveryUtils');
const {
  ensureOrderPickupOtp,
  stripPickupOtp,
  ensureOrderDeliveryOtp,
  stripDeliveryOtp,
} = require('../utils/pickupOtp');
const { AUTH_SERVICE_URL, INTERNAL_SERVICE_SECRET } = require('../config/config');
const {
  isValidCoord,
  calculateHaversineKm,
  resolveRestaurantCoordinates,
  validateDeliveryServiceability,
} = require('../utils/deliveryFeePolicy');
const {
  calculateDeliveryProgress,
  parseDeliveryMinutes,
  enrichOrderTiming,
  buildRoute,
  buildOrderItems,
  calculateOrderTotals,
  normalizeOrderBillDetails,
  formatDistanceLabel,
  computeLiveTrackingSnapshot,
  resolveRouteDetails,
  resolveRoutePolyline,
  claimCouponAndBuildOfferSnapshot,
  releaseClaimedCoupon,
  validateCodOrderLimit,
} = require('../services/orderPricingService');

const DELIVERY_OTP_ACTIVE_STATUSES = ['picked_up', 'out_for_delivery', 'arrived_at_location'];

function isDeliveryOtpViewer(req) {
  return Boolean(req?.admin || ['customer', 'admin', 'super_admin'].includes(req?.user?.role));
}

function applyOrderOtpVisibility(orderObj, req) {
  if (req?.user?.role === 'restaurant') {
    orderObj.pickupOtp = orderObj.deliveryInfo?.pickupOtp || null;
  } else {
    stripPickupOtp(orderObj);
  }

  const deliveryOtpValue = orderObj.deliveryInfo?.deliveryOtp || null;
  stripDeliveryOtp(orderObj);
  if (isDeliveryOtpViewer(req) && DELIVERY_OTP_ACTIVE_STATUSES.includes(orderObj.status)) {
    orderObj.deliveryOtp = deliveryOtpValue;
  }
  return orderObj;
}

// Helper to emit socket events safely
function emitSocket(io, rooms = [], event, data) {
  try {
    if (!io) return;
    rooms.forEach(room => {
      if (room) io.to(room).emit(event, data);
    });
  } catch (err) {
    console.warn(`Socket emit error [${event}]:`, err.message);
  }
}

// ✅ Create Order (Decoupled via Catalog Microservice - TSK-104)
exports.createOrder = async (req, res, next) => {
  try {
    let {
      restaurantId,
      items,
      deliveryAddress,
      paymentMethod,
      specialInstructions,
      addressId,
      deliveryAddressId,
      transactionId,
      paymentId,
      paymentDetails,
    } = req.body;

    // 🛡️ Resolve deliveryAddress if passed as an ID (common in mobile/Flutter apps)
    if (!deliveryAddress && (addressId || deliveryAddressId)) {
      deliveryAddress = addressId || deliveryAddressId;
    }
    if (typeof deliveryAddress === "string" && mongoose.Types.ObjectId.isValid(deliveryAddress)) {
      let customerDoc = await Customer.findById(req.user._id);
      let matchedAddr = customerDoc?.addresses?.id(deliveryAddress);

      // 🛡️ Cross-DB Fallback: If address not yet in core food-delivery DB, fetch from Auth Service
      if (!matchedAddr) {
        try {
          const authUrl = `${String(process.env.AUTH_SERVICE_URL || AUTH_SERVICE_URL).replace(/\/+$/, "")}/api/v1/auth/address`;
          const authRes = await fetch(authUrl, {
            headers: {
              Authorization: req.headers.authorization,
              "X-Internal-Secret": process.env.INTERNAL_SERVICE_SECRET || INTERNAL_SERVICE_SECRET,
            },
            signal: AbortSignal.timeout(4000),
          });
          if (authRes.ok) {
            const authData = await authRes.json();
            if (Array.isArray(authData?.addresses)) {
              matchedAddr = authData.addresses.find((a) => String(a._id) === String(deliveryAddress));
              if (matchedAddr && customerDoc) {
                Customer.findByIdAndUpdate(req.user._id, { $addToSet: { addresses: matchedAddr } }).catch(() => {});
              }
            }
          }
        } catch (e) {
          console.warn("[OrderController] Cross-service address resolution notice:", e.message);
        }
      }

      if (matchedAddr) {
        deliveryAddress = matchedAddr.toObject ? matchedAddr.toObject() : matchedAddr;
      }
    }

    if (!restaurantId || !deliveryAddress || !paymentMethod || typeof deliveryAddress !== "object" || Array.isArray(deliveryAddress)) {
      return res.status(400).json({
        success: false,
        error: "Missing or invalid required fields: restaurantId, valid deliveryAddress object, paymentMethod",
      });
    }

    if (!mongoose.Types.ObjectId.isValid(restaurantId)) {
      return res.status(400).json({
        success: false,
        error: "Invalid restaurantId format",
      });
    }

    // 🛡️ Normalise paymentMethod (case-insensitivity e.g. COD, Online, Razorpay)
    paymentMethod = String(paymentMethod).trim().toLowerCase();
    if (paymentMethod === "cash_on_delivery" || paymentMethod === "cash") {
      paymentMethod = "cod";
    } else if (paymentMethod === "razorpay") {
      paymentMethod = "online";
    }

    if (!["cod", "online"].includes(paymentMethod)) {
      return res.status(400).json({
        success: false,
        error: "Unsupported paymentMethod. Currently only Cash on Delivery (cod) is supported.",
        reason: "PAYMENT_METHOD_UNSUPPORTED",
      });
    }

    if (paymentMethod !== "cod" && process.env.ENABLE_ONLINE_PAYMENTS !== "true") {
      return res.status(400).json({
        success: false,
        error: "Only Cash on Delivery (COD) is currently supported. Online payments are not active yet.",
        reason: "PAYMENT_METHOD_UNSUPPORTED",
      });
    }

    let cartUserId = req.user._id;
    let cart = await Cart.findOne({ userId: cartUserId });
    let isRemoteCart = false;
    if ((!cart || !cart.items || cart.items.length === 0) && catalogClient.getUserCart) {
      let remoteCart = await catalogClient.getUserCart(cartUserId).catch(() => null);
      if ((!remoteCart || !remoteCart.items || remoteCart.items.length === 0) && req.tokenUserId && String(req.tokenUserId) !== String(cartUserId)) {
        const tokenLocalCart = await Cart.findOne({ userId: req.tokenUserId });
        if (tokenLocalCart && tokenLocalCart.items && tokenLocalCart.items.length > 0) {
          cart = tokenLocalCart;
          cartUserId = req.tokenUserId;
        } else {
          remoteCart = await catalogClient.getUserCart(req.tokenUserId).catch(() => null);
          if (remoteCart && Array.isArray(remoteCart.items) && remoteCart.items.length > 0) {
            cartUserId = req.tokenUserId;
          }
        }
      }
      if ((!cart || !cart.items || cart.items.length === 0) && remoteCart && Array.isArray(remoteCart.items) && remoteCart.items.length > 0) {
        cart = remoteCart;
        isRemoteCart = true;
      }
    }

    const sameRestaurantCart =
      cart && cart.restaurantId && String(cart.restaurantId) === String(restaurantId)
        ? cart
        : null;

    if (!items || items.length === 0) {
      if (!sameRestaurantCart || !sameRestaurantCart.items || sameRestaurantCart.items.length === 0) {
        return res.status(400).json({
          success: false,
          error: "Cart is empty for this restaurant. Please add items to cart or provide items array.",
        });
      }

      items = sameRestaurantCart.items.map((item) => ({
        menuItemId: item.menuItemId?._id || item.menuItemId || item.itemId || item._id,
        quantity: item.quantity,
        price: item.price,
        variant: item.variant,
        addons: item.addons,
        specialInstructions: item.specialInstructions,
      }));
    }

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, error: "Items array cannot be empty" });
    }

    if (req.body.couponCode !== undefined && req.body.couponCode !== null && typeof req.body.couponCode !== "string") {
      return res.status(400).json({ success: false, error: "couponCode must be a string" });
    }

    // ── 1. Authoritative Validation via Catalog Microservice ───────────────────
    const rawCustLatPre =
      deliveryAddress.coordinates?.lat ??
      deliveryAddress.coordinates?.latitude ??
      deliveryAddress.latitude;
    const rawCustLngPre =
      deliveryAddress.coordinates?.lng ??
      deliveryAddress.coordinates?.longitude ??
      deliveryAddress.longitude;
    const deliveryLocationPre = isValidCoord(rawCustLatPre, rawCustLngPre)
      ? { lat: Number(rawCustLatPre), lng: Number(rawCustLngPre) }
      : null;

    const isManualCartCoupon = Boolean(
      sameRestaurantCart?.coupon?.code && sameRestaurantCart?.coupon?.isAutoApplied === false
    );
    const couponCode =
      (typeof req.body.couponCode === "string" && req.body.couponCode.trim()
        ? req.body.couponCode.trim()
        : null) || (isManualCartCoupon ? sameRestaurantCart.coupon.code : null);
    const validationResult = await catalogClient.validateCart({
      restaurantId,
      items,
      couponCode,
      userId: req.user._id,
      couponOptOut: Boolean(
        (req.body.couponOptOut ?? sameRestaurantCart?.couponOptOut) && !req.body.couponCode
      ),
      deliveryLocation: deliveryLocationPre,
    });

    if (!validationResult || !validationResult.isValid) {
      return res.status(400).json({
        success: false,
        error: validationResult?.message || "Cart validation failed",
        reason: validationResult?.reason,
        isRemote: validationResult?.isRemote ?? false,
      });
    }

    const {
      subtotal,
      discountApplied,
      verifiedItems,
      freebieItem,
      couponSnapshot,
      restaurantSnapshot,
    } = validationResult;

    const restCoordsForOrder = resolveRestaurantCoordinates(restaurantSnapshot);
    const initialDistanceKm =
      restCoordsForOrder && deliveryLocationPre
        ? calculateHaversineKm(
            restCoordsForOrder.lat,
            restCoordsForOrder.lng,
            deliveryLocationPre.lat,
            deliveryLocationPre.lng
          )
        : restaurantSnapshot.distanceKm ?? null;

    const serviceabilityCheck = validateDeliveryServiceability({
      distanceKm: initialDistanceKm,
      restaurant: restaurantSnapshot,
      requireDistance:
        Boolean(restCoordsForOrder) &&
        process.env.ALLOW_MISSING_DELIVERY_COORDS !== "true",
    });
    if (!serviceabilityCheck.isServiceable) {
      return res.status(400).json({
        success: false,
        error: serviceabilityCheck.message,
        reason: serviceabilityCheck.reason,
        distanceKm: serviceabilityCheck.distanceKm,
        maxDeliveryRadiusKm: serviceabilityCheck.maxRadiusKm,
      });
    }

    // ── 2. Build Order Items & Totals via OrderPricingService ────────────────
    const orderItems = buildOrderItems(verifiedItems, freebieItem);
    const {
      deliveryFee,
      discount,
      taxableAmount,
      taxRate,
      tax,
      rawTotal,
      roundOff,
      finalAmount,
      estimatedRiderEarnings,
      deliveryPricing,
    } = calculateOrderTotals({
      subtotal,
      discountApplied,
      restaurantSnapshot,
      distanceKm: initialDistanceKm,
      pricingSummary: validationResult.pricingSummary || null,
    });

    const codLimitCheck = validateCodOrderLimit({
      paymentMethod,
      finalAmount,
    });
    if (!codLimitCheck.allowed) {
      return res.status(400).json({
        success: false,
        error: codLimitCheck.message,
        reason: "COD_LIMIT_EXCEEDED",
        maxCodAmount: codLimitCheck.maxCodAmount,
        finalAmount: codLimitCheck.finalAmount,
      });
    }

    // ── 3. Atomic Offer-Guard Lock + Coupon Claim + Immutable Order Persistence ─
    const needsPerUserOfferLock = Boolean(
      couponSnapshot?.couponId &&
        (couponSnapshot.targetAudience === "NEW_USERS" || Number(couponSnapshot.perUserLimit || 0) > 0)
    );
    const offerGuardKey = `offer_guard_${req.user._id}_${restaurantId}`;
    let acquiredOfferGuard = false;

    if (needsPerUserOfferLock) {
      try {
        await IdempotencyKey.create({
          key: offerGuardKey,
          userId: req.user._id,
          endpoint: "offer_guard",
          status: "processing",
          expiresAt: new Date(Date.now() + 10000),
        });
        acquiredOfferGuard = true;
      } catch (lockErr) {
        if (lockErr.code === 11000) {
          return res.status(409).json({
            success: false,
            error: "A checkout with this limited offer is already in progress. Please wait.",
            reason: "CONCURRENT_OFFER_CHECKOUT",
          });
        }
        throw lockErr;
      }
    }

    let order;
    let appliedCoupon = null;
    let appliedOfferId = null;
    let offerSnapshot = null;
    let claimedCouponId = null;

    try {
      if (needsPerUserOfferLock) {
        if (couponSnapshot.targetAudience === "NEW_USERS") {
          const existingOrders = await getCustomerRestaurantOrderCount(req.user._id, restaurantId);
          if (existingOrders > 0) {
            return res.status(400).json({
              success: false,
              error: "This offer is valid for first-time restaurant orders only",
              reason: "NEW_USERS_ONLY",
            });
          }
        }
        if (Number(couponSnapshot.perUserLimit || 0) > 0) {
          const usageByCoupon = await getCustomerCouponUsageCounts(req.user._id, [couponSnapshot.couponId]);
          if ((usageByCoupon[String(couponSnapshot.couponId)] || 0) >= Number(couponSnapshot.perUserLimit)) {
            return res.status(400).json({
              success: false,
              error: "You have already reached the usage limit for this coupon",
              reason: "USER_LIMIT_EXCEEDED",
            });
          }
        }
      }

      const claimResult = await claimCouponAndBuildOfferSnapshot({ couponSnapshot, discount });
      if (!claimResult.ok) {
        return res.status(claimResult.status).json({
          success: false,
          error: claimResult.error,
          reason: claimResult.reason,
        });
      }
      appliedCoupon = claimResult.appliedCoupon;
      appliedOfferId = claimResult.appliedOfferId;
      offerSnapshot = claimResult.offerSnapshot;
      claimedCouponId = claimResult.claimedCouponId;

      // ── 5. Delivery Route & Estimated Time ───────────────────────────────────
      const restAddress = restaurantSnapshot.address || {};
      const deliveryTime = parseDeliveryMinutes(
        restaurantSnapshot.avgPrepTime ?? restaurantSnapshot.deliveryTime,
        30
      );
      const estimatedDelivery = new Date(Date.now() + deliveryTime * 60000);

      // 🛡️ Robust coordinate resolution for client payload (supports lat/lng, latitude/longitude, or top-level)
      const rawCustLat =
        deliveryAddress.coordinates?.lat ??
        deliveryAddress.coordinates?.latitude ??
        deliveryAddress.latitude;
      const rawCustLng =
        deliveryAddress.coordinates?.lng ??
        deliveryAddress.coordinates?.longitude ??
        deliveryAddress.longitude;

      const hasValidCustCoords = isValidCoord(rawCustLat, rawCustLng);
      const parsedCustLat = hasValidCustCoords ? Number(rawCustLat) : null;
      const parsedCustLng = hasValidCustCoords ? Number(rawCustLng) : null;

      const normalizedDeliveryAddress = {
        ...deliveryAddress,
        coordinates: hasValidCustCoords
          ? { lat: parsedCustLat, lng: parsedCustLng }
          : undefined,
      };

      const rawRestLat = restAddress.geolocation?.latitude ?? restAddress.coordinates?.lat;
      const rawRestLng = restAddress.geolocation?.longitude ?? restAddress.coordinates?.lng;
      const hasValidRestCoords = isValidCoord(rawRestLat, rawRestLng);
      const routeDetails =
        hasValidRestCoords && hasValidCustCoords
          ? await resolveRouteDetails(
              { lat: Number(rawRestLat), lng: Number(rawRestLng) },
              { lat: parsedCustLat, lng: parsedCustLng }
            )
          : { polyline: "", roadDistanceKm: null };
      const polyline = routeDetails.polyline;

      const resolvedDistanceKm =
        deliveryPricing?.distanceKm !== undefined && deliveryPricing?.distanceKm !== null
          ? deliveryPricing.distanceKm
          : initialDistanceKm;
      const routeDistanceKm = routeDetails.roadDistanceKm ?? resolvedDistanceKm;

      const route = {
        restaurantLocation: {
          lat: hasValidRestCoords ? Number(rawRestLat) : null,
          lng: hasValidRestCoords ? Number(rawRestLng) : null,
          address: restAddress.addressLine1 || `${restaurantSnapshot.nameSnapshot || ""}, ${restAddress.city || ""}`,
        },
        customerLocation: {
          lat: parsedCustLat,
          lng: parsedCustLng,
          address: `${deliveryAddress.addressLine1}, ${deliveryAddress.city || ""}`,
        },
        polyline,
        distance: routeDistanceKm,
      };

      // ── 6. Create Order in DB ────────────────────────────────────────────────
      const idempotencyKey =
        req.headers["x-idempotency-key"] ||
        req.headers["idempotency-key"] ||
        req.body?.idempotencyKey ||
        undefined;

      // 🛡️ Resolve Customer Real Name & Auto-Heal food-delivery.customers
      const resolvedCustName =
        (req.body.customerName && !req.body.customerName.startsWith("User_") ? req.body.customerName.trim() : null) ||
        (deliveryAddress.receiverName && !deliveryAddress.receiverName.startsWith("User_") ? deliveryAddress.receiverName.trim() : null) ||
        (deliveryAddress.name && !deliveryAddress.name.startsWith("User_") ? deliveryAddress.name.trim() : null) ||
        (req.user.name && !req.user.name.startsWith("User_") ? req.user.name.trim() : null);

      if (resolvedCustName) {
        Customer.findByIdAndUpdate(req.user._id, {
          $set: { name: resolvedCustName },
        }).catch(() => {});
      }

      // 🛡️ Block Payment Spoofing: Client-sent 'paid' is strictly rejected for online orders without verified gateway transaction
      let resolvedPaymentStatus = "pending";
      if (paymentMethod === "cod" || paymentMethod === "cash_on_delivery") {
        resolvedPaymentStatus = "pending";
      } else {
        // Online payment remains pending until webhook / gateway capture
        resolvedPaymentStatus = (transactionId || paymentId) ? "pending" : "pending";
      }

      try {
        order = await Order.create({
          customerId: req.user._id,
          restaurantId,
          items: orderItems,
          subtotal,
          deliveryFee,
          taxableAmount,
          taxRate,
          tax,
          rawTotal,
          roundOff,
          finalAmount,
          deliveryPricing,
          deliveryInfo: {
            deliveryFee,
            riderEarnings: estimatedRiderEarnings,
            distance: resolvedDistanceKm,
            pickupOtpVerified: false,
          },
          coupon: appliedCoupon,
          appliedOfferId,
          offerSnapshot,
          idempotencyKey,
          deliveryAddress: normalizedDeliveryAddress,
          route,
          paymentMethod,
          paymentStatus: resolvedPaymentStatus,
          transactionId: transactionId || paymentId || undefined,
          paymentDetails: paymentDetails || undefined,
          specialInstructions,
          status: "pending",
          estimatedDelivery,
          estimatedDeliveryMinutes: deliveryTime,
          orderConfirmedAt: null,
          statusHistory: [{ status: "pending", timestamp: new Date(), updatedBy: req.user._id }],
        });
      } catch (createErr) {
        await releaseClaimedCoupon(claimedCouponId);
        throw createErr;
      }

      // Attach computed vars to outer scope cleanly
      req._resolvedOrderPayload = { normalizedDeliveryAddress, deliveryTime, estimatedDelivery, resolvedCustName };
    } finally {
      if (acquiredOfferGuard) {
        await IdempotencyKey.deleteOne({ key: offerGuardKey, userId: req.user._id }).catch(() => {});
      }
    }

    const { normalizedDeliveryAddress, deliveryTime, estimatedDelivery, resolvedCustName } = req._resolvedOrderPayload;

    // ── 7. Update Customer Schema with Order Reference & Spending Metrics ────
    await Customer.findByIdAndUpdate(req.user._id, {
      $push: { orders: order._id },
      $inc: {
        totalOrders: 1,
        totalSpent: finalAmount,
        loyaltyPoints: Math.floor(finalAmount / 100) * 10,
      },
    }).catch((err) => console.warn("Customer schema order update warning:", err.message));

    // ── 8. Clear only the cart snapshot used for checkout ───────────────────
    // A cart changed on another device while checkout was in progress must survive.
    const expectedCartUpdatedAt = cart?.updatedAt
      ? new Date(cart.updatedAt)
      : null;
    const validExpectedUpdatedAt =
      expectedCartUpdatedAt && Number.isFinite(expectedCartUpdatedAt.getTime())
        ? expectedCartUpdatedAt
        : null;
    if (
      cart &&
      (!cart.restaurantId || String(cart.restaurantId) === String(restaurantId))
    ) {
      let shouldClearRemote = isRemoteCart;
      if (!isRemoteCart && validExpectedUpdatedAt) {
        const clearResult = await Cart.updateOne(
          { userId: cartUserId, updatedAt: validExpectedUpdatedAt },
          {
            $set: {
              items: [],
              totalAmount: 0,
              eligibleSubtotal: 0,
              deliveryFee: 0,
              baseDeliveryFee: 0,
              deliverySubsidyAmount: 0,
              deliverySubsidyBearer: "NONE",
              rawTotal: 0,
              roundOff: 0,
              finalAmount: 0,
              restaurantId: null,
              coupon: null,
              freebieItem: null,
              couponOptOut: false,
              offerEvaluation: { appliedOffer: null, nudge: null, upsellNudge: null },
            },
          }
        );
        if (clearResult.modifiedCount === 0) {
          console.info("[OrderController] Cart changed during checkout; preserving newer cart.");
        } else {
          shouldClearRemote = true;
        }
      }
      if (shouldClearRemote && catalogClient.clearUserCart) {
        catalogClient.clearUserCart(cartUserId, validExpectedUpdatedAt).catch((err) =>
          console.warn("[OrderController] Distributed Catalog clearCart notice:", err.message)
        );
      }
    }

    const populatedOrder = await Order.findById(order._id)
      .populate("customerId", "name phone")
      .populate("restaurantId", "name address contact images coordinates");

    const restaurantDisplayName = restaurantSnapshot.nameSnapshot || populatedOrder?.restaurantId?.name || "Restaurant";

    // ── 8. Real-time Socket Dispatch ────────────────────────────────────────
    const io = req.app.get("io");
    if (io) {
      const customerDisplayName =
        resolvedCustName ||
        populatedOrder?.customerId?.name ||
        deliveryAddress.receiverName ||
        deliveryAddress.name ||
        "Customer";

      const socketPayload = {
        orderId: order.orderId,
        _id: order._id,
        status: order.status,
        restaurantId: order.restaurantId,
        customerId: {
          _id: req.user._id,
          name: customerDisplayName,
          phone: req.user.phone || populatedOrder?.customerId?.phone || deliveryAddress.receiverPhone || "",
        },
        customerName: customerDisplayName,
        customerPhone: req.user.phone || populatedOrder?.customerId?.phone || deliveryAddress.receiverPhone || "",
        deliveryAddress: normalizedDeliveryAddress,
        items: orderItems,
        finalAmount: order.finalAmount,
        paymentStatus: order.paymentStatus,
        paymentMethod: order.paymentMethod,
        estimatedDelivery: order.estimatedDelivery,
        estimatedDeliveryMinutes: order.estimatedDeliveryMinutes,
        orderConfirmedAt: order.orderConfirmedAt,
        timestamp: new Date(),
      };

      // Emit BOTH order:new and new_order_received (for Restaurant Portal & KDS live alert)
      io.to(`restaurant_${restaurantId}`).emit("order:new", socketPayload);
      io.to(`restaurant_${restaurantId}`).emit("new_order_received", socketPayload);
      io.to("admins_room").emit("order:new", socketPayload);
      io.to("admins_room").emit("new_order_received", socketPayload);
    }

    // ── 9. Notifications ────────────────────────────────────────────────────
    await createRestaurantNotifications(restaurantId, {
      title: "New Order Received 📦",
      message: `You have received a new order #${order.orderId} - ₹${finalAmount}`,
      type: "order",
      data: {
        orderId: order.orderId,
        status: "pending",
        type: "new_order",
      },
      priority: "high",
    });

    await createNotification({
      userId: req.user._id,
      title: "Order Placed Successfully 🎉",
      message: `Your order #${order.orderId} has been placed at ${restaurantDisplayName}`,
      type: "order",
      data: {
        orderId: order.orderId,
        status: "pending",
        type: "order_placed",
      },
      priority: "medium",
    });

    const admins = await Admin.find({ isActive: true });
    for (const admin of admins) {
      await createNotification({
        userId: admin._id,
        title: "📦 New Order Placed",
        message: `New order #${order.orderId} from ${req.user.name} - ₹${finalAmount}`,
        type: "order",
        data: {
          orderId: order.orderId,
          customerId: req.user._id,
          restaurantId: restaurantId,
          type: "new_order_admin",
        },
        priority: "medium",
      });
    }

    const orderData = populatedOrder ? populatedOrder.toObject() : order.toObject();
    orderData.deliveryProgress = 10;
    enrichOrderTiming(orderData);
    const builtRoute = buildRoute(orderData);
    if (builtRoute) {
      orderData.route = builtRoute;
    }
    const orderSummary = normalizeOrderBillDetails(orderData);
    if (freebieItem) {
      orderSummary.freebieItem = freebieItem;
    }

    res.status(201).json({
      success: true,
      message: `Order placed successfully at ${restaurantDisplayName}`,
      data: orderData,
      summary: orderSummary,
    });
  } catch (err) {
    console.error("❌ Order error:", err);
    next(err);
  }
};

// Helper to robustly resolve restaurantId for restaurant role across schemas, JWT, and Catalog Service
async function resolveRestaurantIdForUser(user) {
  if (user.restaurantId) return user.restaurantId.toString();
  const restUser = await RestaurantUser.findById(user._id);
  if (restUser?.restaurantId) return restUser.restaurantId.toString();
  
  const restDoc = await Restaurant.findOne({
    $or: [{ ownerId: user._id }, { createdBy: user._id }],
  });
  if (restDoc?._id) return restDoc._id.toString();

  // Local phone matching fallback
  if (user.phone) {
    const rawPhone = String(user.phone).trim();
    const cleanPhone = rawPhone.replace(/^\+91/, '').trim();
    const phoneRest = await Restaurant.findOne({
      $or: [
        { "contact.phone": rawPhone },
        { "contact.phone": cleanPhone },
        { "contact.phone": `+91${cleanPhone}` },
      ],
    });
    if (phoneRest?._id) {
      RestaurantUser.findByIdAndUpdate(user._id, { $set: { restaurantId: phoneRest._id } }).catch(() => {});
      return phoneRest._id.toString();
    }
  }

  // Cross-service fallback: resolve from zewito-catalog-service (by ownerId, phone, or name) and cache locally
  const remoteRest = await catalogClient.getRestaurantByOwnerId(user._id, user.phone, user.businessName || user.name).catch(() => null);
  if (remoteRest?._id) {
    RestaurantUser.findByIdAndUpdate(
      user._id,
      { $set: { restaurantId: remoteRest._id, ...(remoteRest.name ? { businessName: remoteRest.name } : {}) } }
    ).catch(() => {});

    // Self-healing JIT projection: cache Restaurant stub locally so future .populate() works
    Restaurant.findByIdAndUpdate(
      remoteRest._id,
      {
        $set: {
          name: remoteRest.name || "Restaurant",
          ...(remoteRest.contact ? { contact: remoteRest.contact } : {}),
          ...(remoteRest.address ? { address: remoteRest.address } : {}),
          ...(remoteRest.images ? { images: remoteRest.images } : {}),
          ...(remoteRest.cuisine ? { cuisine: remoteRest.cuisine } : {}),
          isOpen: typeof remoteRest.isOpen === "boolean" ? remoteRest.isOpen : true,
          isActive: typeof remoteRest.isActive === "boolean" ? remoteRest.isActive : true,
        },
        $setOnInsert: {
          ownerId: user._id,
          createdBy: user._id,
        },
      },
      { upsert: true, runValidators: false }
    ).catch(() => {});

    return remoteRest._id.toString();
  }
  return null;
}

// ✅ Get My Orders
exports.getMyOrders = async (req, res, next) => {
  try {
    const pageNum = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 10));
    const status = req.query.status;
    const skip = (pageNum - 1) * limitNum;
    let filter = {};

    if (req.user.role === 'customer') filter.customerId = req.user._id;
    else if (req.user.role === 'restaurant') {
      const resolvedResId = await resolveRestaurantIdForUser(req.user);
      if (!resolvedResId) return res.status(404).json({ success: false, error: "Restaurant not found for this partner account" });
      filter.restaurantId = resolvedResId;
    } else if (req.user.role === 'rider') filter.riderId = req.user._id;

    if (status) filter.status = status;

    let ordersQuery = Order.find(filter)
      .populate('customerId', 'name phone')
      .populate('restaurantId', 'name images address contact coordinates')
      .populate('riderId', 'name phone vehicleNo currentLocation')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limitNum);

    if (req.user.role === 'restaurant') {
      ordersQuery = ordersQuery.select('+deliveryInfo.pickupOtp');
    } else if (isDeliveryOtpViewer(req)) {
      ordersQuery = ordersQuery.select('+deliveryInfo.deliveryOtp');
    }

    const orders = await ordersQuery;

    const total = await Order.countDocuments(filter);

    const ordersWithRoute = orders.map(order => {
      const orderObj = order.toObject();

      // Defensive fallbacks for cross-database populated fields
      if (!orderObj.restaurantId) {
        const rawResId = order.get ? order.get("restaurantId") : order.restaurantId;
        orderObj.restaurantId = {
          _id: rawResId,
          name: orderObj.route?.restaurantLocation?.address || "Restaurant",
          address: { addressLine1: orderObj.route?.restaurantLocation?.address || "" },
          images: [],
          contact: {},
        };
      }

      const deliveryReceiver =
        orderObj.deliveryAddress?.receiverName ||
        orderObj.deliveryAddress?.name;

      if (!orderObj.customerId) {
        const rawCustId = order.get ? order.get("customerId") : order.customerId;
        orderObj.customerId = {
          _id: rawCustId,
          name: (deliveryReceiver && !deliveryReceiver.startsWith("User_")) ? deliveryReceiver : "Customer",
          phone: orderObj.deliveryAddress?.receiverPhone || "",
        };
      } else if (!orderObj.customerId.name || orderObj.customerId.name.startsWith("User_")) {
        // 🛡️ Auto-Heal: Replace placeholder User_xxxx with customer's real name from deliveryAddress
        if (deliveryReceiver && !deliveryReceiver.startsWith("User_")) {
          orderObj.customerId.name = deliveryReceiver;
        }
      }

      const route = buildRoute(orderObj);
      if (route) {
        orderObj.route = route;
      }

      if (orderObj.riderLocation) {
        orderObj.currentRiderLocation = {
          lat: orderObj.riderLocation.lat,
          lng: orderObj.riderLocation.lng,
          address: orderObj.riderLocation.address,
          updatedAt: orderObj.riderLocation.updatedAt
        };
      }

      orderObj.deliveryProgress = calculateDeliveryProgress(orderObj.status);
      enrichOrderTiming(orderObj);
      normalizeOrderBillDetails(orderObj);
      applyOrderOtpVisibility(orderObj, req);
      return orderObj;
    });

    const totalPages = Math.ceil(total / limitNum) || 1;
    res.json({
      success: true,
      data: ordersWithRoute,
      pagination: {
        currentPage: pageNum,
        totalPages,
        totalOrders: total,
        hasNext: pageNum < totalPages,
        hasPrev: pageNum > 1
      }
    });
  } catch (err) {
    next(err);
  }
};

function pickValidRiderLocation(...candidates) {
  let best = null;
  let bestTs = -1;
  for (const candidate of candidates) {
    if (!candidate) continue;
    const lat = Number(candidate.lat);
    const lng = Number(candidate.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (Math.abs(lat) <= 0.0001 && Math.abs(lng) <= 0.0001) continue;
    const rawTs = candidate.updatedAt || candidate.lastUpdated;
    const ts = rawTs ? new Date(rawTs).getTime() : 0;
    const parsedTs = Number.isFinite(ts) ? ts : 0;
    if (!best || parsedTs > bestTs) {
      best = {
        lat,
        lng,
        address: candidate.address || "",
        accuracyMeters: candidate.accuracyMeters ?? null,
        locationConfidence: candidate.locationConfidence ?? null,
        updatedAt: rawTs || null,
      };
      bestTs = parsedTs;
    }
  }
  return best;
}

async function resolveLiveRiderLocation(orderObj, rawRiderId) {
  const isTerminal = ["pending", "delivered", "cancelled"].includes(orderObj.status);
  const dbOrderLoc = orderObj.riderLocation || null;
  const dbRiderLoc = orderObj.riderId?.currentLocation || null;

  if (isTerminal || (!rawRiderId && !orderObj.orderId)) {
    return pickValidRiderLocation(dbOrderLoc, dbRiderLoc);
  }

  const [cachedByOrderId, cachedByMongoId, cachedByRider] = await Promise.all([
    getCachedOrderTracking(orderObj.orderId).catch(() => null),
    orderObj._id && String(orderObj._id) !== String(orderObj.orderId)
      ? getCachedOrderTracking(String(orderObj._id)).catch(() => null)
      : Promise.resolve(null),
    rawRiderId ? getCachedRiderPosition(String(rawRiderId)).catch(() => null) : Promise.resolve(null),
  ]);

  let logisticsLoc = null;
  if (!cachedByOrderId && !cachedByMongoId && !cachedByRider) {
    logisticsLoc = await logisticsClient
      .getOrderLiveTracking({
        orderId: orderObj.orderId,
        orderMongoId: String(orderObj._id),
        riderId: rawRiderId,
      })
      .catch(() => null);
  }

  return pickValidRiderLocation(
    cachedByOrderId,
    cachedByMongoId,
    cachedByRider,
    logisticsLoc,
    dbOrderLoc,
    dbRiderLoc
  );
}

async function fetchAndFormatAuthorizedOrder(req, res, { includeOpeningHours = false, message = null } = {}) {
  const { orderId } = req.params;
  const restaurantPopulateFields = includeOpeningHours
    ? "name address contact images coordinates openingHours"
    : "name address contact images coordinates";

  let orderQuery = Order.findOne(getOrderQuery(orderId))
    .populate("customerId", "name phone")
    .populate("restaurantId", restaurantPopulateFields)
    .populate("riderId", "name phone vehicleNo vehicleType currentLocation")
    .populate("items.menuItemId", "name images category isVeg");

  if (req.user.role === "restaurant") {
    orderQuery = orderQuery.select("+deliveryInfo.pickupOtp");
  } else if (isDeliveryOtpViewer(req)) {
    orderQuery = orderQuery.select("+deliveryInfo.deliveryOtp");
  }

  const order = await orderQuery;
  if (!order) {
    res.status(404).json({ success: false, error: "Order not found" });
    return null;
  }

  let rawCustomerId = (order.customerId?._id || order.customerId)?.toString() || null;
  let rawRiderId = (order.riderId?._id || order.riderId)?.toString() || null;
  if (!rawCustomerId || (!rawRiderId && order.status !== "pending")) {
    const rawRefs = await Order.findOne(getOrderQuery(orderId))
      .select("customerId riderId")
      .lean();
    if (!rawCustomerId && rawRefs?.customerId) rawCustomerId = String(rawRefs.customerId);
    if (!rawRiderId && rawRefs?.riderId) rawRiderId = String(rawRefs.riderId);
  }

  if (req.user.role === "customer") {
    const callerIds = [String(req.user._id), req.tokenUserId ? String(req.tokenUserId) : null].filter(Boolean);
    if (!rawCustomerId || !callerIds.includes(rawCustomerId)) {
      res.status(403).json({ success: false, error: "Not authorized" });
      return null;
    }
  }

  if (req.user.role === "restaurant") {
    const resolvedResId = await resolveRestaurantIdForUser(req.user);
    if (!resolvedResId) {
      res.status(403).json({ success: false, error: "Restaurant profile not linked to this partner account" });
      return null;
    }
    const orderResId = (order.restaurantId?._id || order.restaurantId)?.toString();
    if (!orderResId || orderResId !== resolvedResId) {
      res.status(403).json({ success: false, error: "Not authorized: This order belongs to another restaurant" });
      return null;
    }
  }

  if (req.user.role === "rider") {
    const riderIds = [String(req.user._id), req.tokenUserId ? String(req.tokenUserId) : null].filter(Boolean);
    if (!rawRiderId || !riderIds.includes(rawRiderId)) {
      res.status(403).json({ success: false, error: "Not authorized" });
      return null;
    }
  }

  const orderObj = order.toObject();
  const route = buildRoute(orderObj);
  if (route) {
    route.distanceLabel = formatDistanceLabel(route.distance, {
      isArrived: String(orderObj.status || "").toLowerCase() === "arrived_at_location",
    });
    orderObj.route = route;
  }

  orderObj.currentRiderLocation = await resolveLiveRiderLocation(orderObj, rawRiderId);

  const trackingStatus = String(orderObj.status || "").toLowerCase();
  const hasRiderLoc = Boolean(
    orderObj.currentRiderLocation &&
      isValidCoord(Number(orderObj.currentRiderLocation.lat), Number(orderObj.currentRiderLocation.lng))
  );
  let liveRoadRoute = null;
  if (
    hasRiderLoc &&
    ["assigned_to_rider", "picked_up", "out_for_delivery", "arrived_at_location"].includes(trackingStatus)
  ) {
    const legTarget =
      trackingStatus === "assigned_to_rider"
        ? route?.restaurantLocation
        : route?.customerLocation;
    if (legTarget && isValidCoord(Number(legTarget.lat), Number(legTarget.lng))) {
      liveRoadRoute = await resolveRouteDetails(
        {
          lat: Number(orderObj.currentRiderLocation.lat),
          lng: Number(orderObj.currentRiderLocation.lng),
        },
        { lat: Number(legTarget.lat), lng: Number(legTarget.lng) }
      ).catch(() => null);
    }
  }

  orderObj.liveTracking = computeLiveTrackingSnapshot({
    status: orderObj.status,
    route: orderObj.route || route,
    restaurantLocation: route?.restaurantLocation || null,
    customerLocation: route?.customerLocation || null,
    currentRiderLocation: orderObj.currentRiderLocation,
    liveRoadRoute,
    estimatedDeliveryMinutes: orderObj.estimatedDeliveryMinutes,
  });

  const singleDeliveryReceiver =
    orderObj.deliveryAddress?.receiverName ||
    orderObj.deliveryAddress?.name;

  if (!orderObj.customerId) {
    orderObj.customerId = {
      _id: rawCustomerId,
      name: singleDeliveryReceiver && !singleDeliveryReceiver.startsWith("User_") ? singleDeliveryReceiver : "Customer",
      phone: orderObj.deliveryAddress?.receiverPhone || "",
    };
  } else if (!orderObj.customerId.name || orderObj.customerId.name.startsWith("User_")) {
    if (singleDeliveryReceiver && !singleDeliveryReceiver.startsWith("User_")) {
      orderObj.customerId.name = singleDeliveryReceiver;
    }
  }

  orderObj.deliveryProgress = calculateDeliveryProgress(orderObj.status);
  enrichOrderTiming(orderObj);
  const billSummary = normalizeOrderBillDetails(orderObj);
  applyOrderOtpVisibility(orderObj, req);

  return res.json({
    success: true,
    ...(message ? { message } : {}),
    data: orderObj,
    summary: billSummary,
  });
}

// ✅ Get Single Order
exports.getOrderById = async (req, res, next) => {
  try {
    await fetchAndFormatAuthorizedOrder(req, res, { includeOpeningHours: true });
  } catch (err) {
    next(err);
  }
};

// ✅ Update Order Status
exports.updateOrderStatus = async (req, res, next) => {
  try {
    const { orderId } = req.params;
    const { location, note, estimatedDeliveryMinutes: rawEtaMinutes } = req.body;
    const hasStatusInput = req.body.status !== undefined && req.body.status !== null && String(req.body.status).trim() !== "";
    const hasEtaInput = rawEtaMinutes !== undefined && rawEtaMinutes !== null && String(rawEtaMinutes).trim() !== "";

    let status = typeof req.body.status === 'string' ? req.body.status.toLowerCase().trim() : req.body.status;

    const validStatuses = [
      'confirmed', 'preparing', 'ready_for_pickup', 'out_for_delivery',
      'arrived_at_location', 'delivered', 'cancelled', 'picked_up', 'assigned_to_rider'
    ];

    if (hasStatusInput && !validStatuses.includes(status)) {
      return res.status(400).json({ success: false, error: "Invalid status" });
    }

    if (!hasStatusInput && !hasEtaInput) {
      return res.status(400).json({ success: false, error: "Status or estimatedDeliveryMinutes is required" });
    }

    let parsedEtaMinutes = null;
    if (hasEtaInput) {
      const numericEta = Number(rawEtaMinutes);
      if (!Number.isFinite(numericEta) || numericEta < 1 || numericEta > 300) {
        return res.status(400).json({
          success: false,
          error: "estimatedDeliveryMinutes must be a valid number between 1 and 300"
        });
      }
      parsedEtaMinutes = Math.round(numericEta);
    }

    const order = await Order.findOne(getOrderQuery(orderId))
      .select('+deliveryInfo.pickupOtp')
      .populate('customerId', 'name phone addresses')
      .populate('restaurantId', 'name address contact images coordinates')
      .populate('riderId', 'name phone vehicleNo vehicleType currentLocation');

    if (!order) {
      return res.status(404).json({ success: false, error: "Order not found" });
    }

    if (req.user.role === 'restaurant') {
      const resolvedResId = await resolveRestaurantIdForUser(req.user);
      if (!resolvedResId) {
        return res.status(403).json({
          success: false,
          error: "Restaurant profile not linked to this partner account. Please create or complete your restaurant profile first."
        });
      }
      const orderResId = (order.restaurantId?._id || order.restaurantId)?.toString();
      if (!orderResId || orderResId !== resolvedResId) {
        return res.status(403).json({
          success: false,
          error: "Not allowed: This order belongs to another restaurant"
        });
      }
      if (hasStatusInput && ['picked_up', 'out_for_delivery', 'arrived_at_location', 'delivered'].includes(status)) {
        return res.status(403).json({
          success: false,
          error: "Restaurants cannot mark orders as picked up or delivered. Delivery partner must verify pickup OTP and complete delivery."
        });
      }
      if (hasStatusInput && status === 'cancelled' && ['picked_up', 'out_for_delivery', 'arrived_at_location'].includes(order.status)) {
        return res.status(409).json({
          success: false,
          error: `Cannot cancel order after it is already '${order.status}'`
        });
      }
    }

    if (req.user.role === 'rider') {
      if (hasEtaInput) {
        return res.status(403).json({
          success: false,
          error: "Only restaurant or admin can update estimatedDeliveryMinutes"
        });
      }
      const orderRiderId = (order.riderId?._id || order.riderId)?.toString();
      if (!orderRiderId || orderRiderId !== req.user._id.toString()) {
        return res.status(403).json({ success: false, error: "Not allowed" });
      }
    }

    if (!hasStatusInput) {
      status = order.status;
    }

    const previousStatus = order.status;
    const statusChanged = status !== previousStatus;
    if (statusChanged && ['delivered', 'cancelled'].includes(previousStatus)) {
      return res.status(409).json({
        success: false,
        error: `Order is already '${previousStatus}' and cannot transition to '${status}'`
      });
    }
    order.status = status;

    if (statusChanged || note || location) {
      const statusUpdate = {
        status,
        timestamp: new Date(),
        updatedBy: req.user._id,
        ...(location && { location }),
        ...(note && { note })
      };
      order.statusHistory.push(statusUpdate);
    }

    order.deliveryInfo = order.deliveryInfo || {};

    // Start live countdown timer when restaurant confirms/prepares the order (preserve original timestamp)
    let confirmedJustSet = false;
    if ((status === 'confirmed' || status === 'preparing') && !order.orderConfirmedAt) {
      order.orderConfirmedAt = new Date();
      confirmedJustSet = true;
    }

    if (parsedEtaMinutes !== null && ['restaurant', 'admin', 'super_admin'].includes(req.user.role)) {
      order.estimatedDeliveryMinutes = parsedEtaMinutes;
    } else if (order.estimatedDeliveryMinutes === undefined || order.estimatedDeliveryMinutes === null) {
      order.estimatedDeliveryMinutes = 30;
    }

    if (parsedEtaMinutes !== null || confirmedJustSet) {
      const countdownAnchor = order.orderConfirmedAt || order.createdAt || new Date();
      const etaMins = parseDeliveryMinutes(order.estimatedDeliveryMinutes, 30);
      order.estimatedDelivery = new Date(countdownAnchor.getTime() + etaMins * 60000);
      if (parsedEtaMinutes !== null) {
        order.prepOverdueNotifiedAt = null;
      }
    }

    if (status === 'ready_for_pickup') {
      order.deliveryInfo.readyAt = new Date();
      ensureOrderPickupOtp(order);
    }

    if (status === 'picked_up') {
      order.deliveryInfo.pickedUpAt = new Date();
      ensureOrderDeliveryOtp(order);
    }

    if (status === 'assigned_to_rider')
      order.deliveryInfo.assignedAt = new Date();

    if (status === 'cancelled')
      order.cancelledAt = new Date();

    if (status === 'delivered') {
      const isCodOrder = ['cod', 'cash_on_delivery'].includes(String(order.paymentMethod || '').toLowerCase());
      if (isCodOrder && order.paymentStatus !== 'paid') {
        order.paymentStatus = 'paid';
      }

      if (!isCodOrder && order.paymentStatus !== 'paid') {
        return res.status(400).json({
          success: false,
          error: "Cannot mark as delivered. Payment not completed yet."
        });
      }

      order.deliveryInfo.deliveredAt = new Date();
      order.deliveryInfo.actualDeliveryTime = new Date();
      order.deliveredAt = new Date();
    }

    const commitFilter = statusChanged
      ? { _id: order._id, status: previousStatus }
      : { _id: order._id };
    const committedOrder = await Order.findOneAndUpdate(
      commitFilter,
      {
        $set: {
          status: order.status,
          statusHistory: order.statusHistory,
          orderConfirmedAt: order.orderConfirmedAt,
          estimatedDeliveryMinutes: order.estimatedDeliveryMinutes,
          estimatedDelivery: order.estimatedDelivery,
          prepOverdueNotifiedAt: order.prepOverdueNotifiedAt,
          deliveryInfo: order.deliveryInfo,
          cancelledAt: order.cancelledAt,
          paymentStatus: order.paymentStatus,
          deliveredAt: order.deliveredAt,
        },
      },
      { new: true }
    );
    if (!committedOrder) {
      return res.status(409).json({
        success: false,
        error: "Order status was modified concurrently by another request. Please refresh and try again."
      });
    }

    // Release claimed coupon/offer usage count when transitioning into cancelled
    if (statusChanged && status === 'cancelled') {
      await releaseClaimedCoupon(order.appliedOfferId || order.coupon?.couponId);
    }

    // 🛵 Sync rider status & payout when order reaches terminal state (delivered or cancelled)
    if (order.riderId && (status === 'delivered' || status === 'cancelled')) {
      const riderMongoId = (order.riderId?._id || order.riderId);
      let creditedEarnings = 0;

      if (statusChanged && status === 'delivered') {
        const payoutResult = await logisticsClient.processOrderDeliveryPayout(order, { _id: riderMongoId });
        creditedEarnings = Number(payoutResult?.totalPayout || 0);
        const isCodOrder = ['cod', 'cash_on_delivery'].includes(String(order.paymentMethod || '').toLowerCase());
        await Order.findByIdAndUpdate(order._id, {
          $set: {
            'deliveryInfo.riderEarnings': creditedEarnings,
            'deliveryInfo.payoutSource': payoutResult?.source || 'zewito-logistics-service',
            ...(isCodOrder
              ? {
                  'deliveryInfo.codCollectedAmount': payoutResult?.codCollectedAmount || Number(order.finalAmount || 0),
                  'deliveryInfo.codCollectedAt': new Date(),
                  'deliveryInfo.codLedgerSynced': Boolean(payoutResult?.codLedgerSynced),
                }
              : {}),
          },
        }).catch(() => {});
      }

      await Promise.all([
        Rider.findByIdAndUpdate(riderMongoId, {
          $set: { isAvailable: true, currentOrder: null },
          ...(statusChanged
            ? {
                $inc: {
                  totalDeliveries: 1,
                  completedDeliveries: status === 'delivered' ? 1 : 0,
                  cancelledDeliveries: status === 'cancelled' ? 1 : 0,
                  ...(status === 'delivered' && creditedEarnings > 0
                    ? {
                        'earnings.total': creditedEarnings,
                        'earnings.weekly': creditedEarnings,
                        'earnings.monthly': creditedEarnings,
                      }
                    : {}),
                }
              }
            : {})
        }).catch(err => console.error("Error updating rider status on order complete/cancel:", err)),
        riderClient.syncRiderStats(riderMongoId, {
          isAvailable: true,
          currentOrder: null,
          ...(statusChanged
            ? {
                incrementTotalDeliveries: 1,
                incrementCompletedDeliveries: status === 'delivered' ? 1 : 0,
                incrementCancelledDeliveries: status === 'cancelled' ? 1 : 0,
                ...(status === 'delivered' && creditedEarnings > 0 ? { addEarnings: creditedEarnings } : {}),
              }
            : {}),
        }).catch(() => {}),
      ]);
    }

    const updatedOrder = await Order.findById(order._id)
      .select('+deliveryInfo.pickupOtp')
      .populate('customerId', 'name phone addresses')
      .populate('restaurantId', 'name address contact images coordinates')
      .populate('riderId', 'name phone vehicleNo vehicleType currentLocation')
      .populate('items.menuItemId', 'name images category');

    const orderObj = updatedOrder.toObject();
    // 🛡️ Auto-Heal: Replace placeholder User_xxxx with customer's real name from deliveryAddress
    const singleDeliveryReceiver =
      orderObj.deliveryAddress?.receiverName ||
      orderObj.deliveryAddress?.name;

    if (!orderObj.customerId) {
      orderObj.customerId = {
        _id: order.customerId,
        name: (singleDeliveryReceiver && !singleDeliveryReceiver.startsWith("User_")) ? singleDeliveryReceiver : "Customer",
        phone: orderObj.deliveryAddress?.receiverPhone || "",
      };
    } else if (!orderObj.customerId.name || orderObj.customerId.name.startsWith("User_")) {
      if (singleDeliveryReceiver && !singleDeliveryReceiver.startsWith("User_")) {
        orderObj.customerId.name = singleDeliveryReceiver;
      }
    }

    orderObj.deliveryProgress = calculateDeliveryProgress(orderObj.status);
    enrichOrderTiming(orderObj);
    if (req.user.role === 'restaurant') {
      orderObj.pickupOtp = orderObj.deliveryInfo?.pickupOtp || null;
    } else {
      stripPickupOtp(orderObj);
    }
    stripDeliveryOtp(orderObj);

    const io = req.app.get('io');
    if (io) {
      const payload = {
        _id: updatedOrder._id,
        orderId: updatedOrder.orderId,
        status: updatedOrder.status,
        deliveryProgress: orderObj.deliveryProgress,
        estimatedDeliveryMinutes: orderObj.estimatedDeliveryMinutes,
        orderConfirmedAt: orderObj.orderConfirmedAt,
        estimatedDelivery: updatedOrder.estimatedDelivery || null,
        customerId: updatedOrder.customerId?._id,
        restaurantId: updatedOrder.restaurantId?._id,
        riderId: updatedOrder.riderId?._id,
        paymentStatus: updatedOrder.paymentStatus,
        paymentMethod: updatedOrder.paymentMethod,
        timestamp: new Date()
      };

      console.log("📡 EMITTING GLOBAL STATUS EVENT:", payload);

      const custRoomId = (updatedOrder.customerId?._id || updatedOrder.customerId)?.toString();
      const restRoomId = (updatedOrder.restaurantId?._id || updatedOrder.restaurantId)?.toString();
      const riderRoomId = updatedOrder.riderId ? (updatedOrder.riderId?._id || updatedOrder.riderId)?.toString() : null;

      const statusRooms = [
        `order_${updatedOrder.orderId}`,
        `order_${updatedOrder._id}`,
        custRoomId ? `user_${custRoomId}` : null,
        restRoomId ? `restaurant_${restRoomId}` : null,
        riderRoomId ? `rider_${riderRoomId}` : null,
      ].filter(Boolean);

      emitSocket(io, statusRooms, "order_status_changed", payload);
      emitSocket(io, statusRooms, "order_status_update", payload);

      if (
        statusChanged &&
        ['confirmed', 'preparing'].includes(status) &&
        !updatedOrder.riderId &&
        process.env.ENABLE_EARLY_RIDER_DISPATCH !== 'false'
      ) {
        try {
          const routeSnapshot = buildRoute(orderObj);
          const rLat = routeSnapshot?.restaurantLocation?.lat;
          const rLng = routeSnapshot?.restaurantLocation?.lng;
          const cLat = routeSnapshot?.customerLocation?.lat;
          const cLng = routeSnapshot?.customerLocation?.lng;
          const tripDistanceKm =
            rLat && rLng && cLat && cLng ? calculateDistance(rLat, rLng, cLat, cLng) : 2.0;
          const estimatedEarning = calculateDeliveryEarnings(tripDistanceKm, updatedOrder.finalAmount);

          let matchedRiders = [];
          const distanceByRiderId = new Map();
          if (isValidCoord(rLat, rLng)) {
            const nearbyRiders = await logisticsClient
              .getNearbyRiders({ lat: rLat, lng: rLng, radiusKm: 5 })
              .catch(() => []);
            const rejectedSet = new Set(
              (updatedOrder.rejectedByRiders || []).map((id) => String(id))
            );
            const candidateRiderIds = [];
            for (const entry of nearbyRiders) {
              const rawId = entry?.riderId || entry?._id || entry?.id;
              if (!rawId) continue;
              const idStr = String(rawId);
              if (!mongoose.Types.ObjectId.isValid(idStr) || rejectedSet.has(idStr)) continue;
              if (!distanceByRiderId.has(idStr)) {
                candidateRiderIds.push(new mongoose.Types.ObjectId(idStr));
                const distNum = Number(entry?.distanceKm);
                distanceByRiderId.set(idStr, Number.isFinite(distNum) ? distNum : 0);
              }
            }

            if (candidateRiderIds.length > 0) {
              matchedRiders = await Rider.find({
                _id: { $in: candidateRiderIds },
                isOnline: true,
                isAvailable: true,
                isActive: { $ne: false },
                $or: [{ isVerified: true }, { verificationStatus: 'approved' }],
              })
                .select('_id')
                .lean();
            }
          }

          const baseEarlyOffer = {
            _id: updatedOrder._id,
            resourceId: updatedOrder._id,
            orderId: updatedOrder.orderId,
            restaurantName: updatedOrder.restaurantId?.name || "Restaurant",
            restaurantAddress: routeSnapshot?.restaurantLocation?.address || "",
            customerAddress: routeSnapshot?.customerLocation?.address || "",
            tripDistanceKm,
            estimatedEarning,
            estimatedDeliveryMinutes: updatedOrder.estimatedDeliveryMinutes ?? 30,
            canAccept: true,
            kitchenStatus: status,
            stage: status,
            expiresAt: new Date(Date.now() + 90000).toISOString(),
            timestamp: new Date(),
          };

          if (matchedRiders.length > 0) {
            for (const matchedRider of matchedRiders) {
              const idStr = String(matchedRider._id);
              const pickupDistanceKm = distanceByRiderId.get(idStr) ?? 0;
              const riderOffer = { ...baseEarlyOffer, pickupDistanceKm };
              io.to(`rider_${idStr}`).emit("order:preparing_alert", riderOffer);
              io.to(`rider_${idStr}`).emit("order:offer:rider", riderOffer);
            }
          } else {
            io.to("riders_room").emit("order:offer:rider", {
              ...baseEarlyOffer,
              pickupDistanceKm: 0,
            });
          }
        } catch (preAlertErr) {
          console.warn("⚠️ [EarlyDispatch] Non-blocking alert failed:", preAlertErr.message);
        }
      }

      if (status === 'ready_for_pickup') {
        const assignedRiderRoom = riderRoomId ? `rider_${riderRoomId}` : null;
        if (assignedRiderRoom) {
          io.to(assignedRiderRoom).emit("ready_for_pickup", payload);
          io.to(assignedRiderRoom).emit("order_status_changed", payload);
          io.to(assignedRiderRoom).emit("order_status_update", payload);
          if (restRoomId && orderObj.pickupOtp) {
            io.to(`restaurant_${restRoomId}`).emit("order_pickup_otp_ready", {
              orderId: updatedOrder.orderId,
              orderMongoId: updatedOrder._id,
              pickupOtp: orderObj.pickupOtp,
              riderName: updatedOrder.riderId?.name || "Rider",
              timestamp: new Date(),
            });
          }
        } else {
          io.to("riders_room").emit("ready_for_pickup", payload);
          io.to("riders_room").emit("order_status_changed", payload);
          io.to("riders_room").emit("order_status_update", payload);

          const routeSnapshot = buildRoute(orderObj);
          const rLat = routeSnapshot?.restaurantLocation?.lat;
          const rLng = routeSnapshot?.restaurantLocation?.lng;
          const cLat = routeSnapshot?.customerLocation?.lat;
          const cLng = routeSnapshot?.customerLocation?.lng;
          const tripDistanceKm =
            rLat && rLng && cLat && cLng ? calculateDistance(rLat, rLng, cLat, cLng) : 2.0;

          io.to("riders_room").emit("order:offer:rider", {
            _id: updatedOrder._id,
            resourceId: updatedOrder._id,
            orderId: updatedOrder.orderId,
            restaurantName: updatedOrder.restaurantId?.name || "Restaurant",
            restaurantAddress: routeSnapshot?.restaurantLocation?.address || "",
            customerAddress: routeSnapshot?.customerLocation?.address || "",
            pickupDistanceKm: 0,
            tripDistanceKm,
            estimatedEarning: calculateDeliveryEarnings(tripDistanceKm, updatedOrder.finalAmount),
            kitchenStatus: "ready_for_pickup",
            canAccept: true,
            expiresAt: new Date(Date.now() + 60000).toISOString(),
          });
        }
      }

      if (status === 'delivered' && custRoomId && updatedOrder.paymentMethod === 'cod') {
        io.to(`user_${custRoomId}`).emit("ui_payment_update", {
          orderId: updatedOrder.orderId,
          paymentStatus: "paid"
        });
      }
    }

    const notifyCustomerId = updatedOrder.customerId?._id || updatedOrder.customerId || order.customerId;
    if (status === 'ready_for_pickup') {
      if (notifyCustomerId) {
        await createNotification({
          userId: notifyCustomerId,
          title: 'Order Ready for Pickup',
          message: `Order #${updatedOrder.orderId} is ready for pickup`,
          type: 'order',
          data: { orderId: updatedOrder.orderId, event: 'ready_for_pickup' },
          priority: 'high'
        });
      }

      const rejectedIds = Array.isArray(updatedOrder.rejectedByRiders)
        ? updatedOrder.rejectedByRiders
        : [];
      const riders = await Rider.find({
        isAvailable: true,
        isOnline: true,
        isVerified: true,
        ...(rejectedIds.length > 0 ? { _id: { $nin: rejectedIds } } : {}),
      }).select('_id').lean();
      if (riders.length > 0) {
        await Promise.all(
          riders.map((rider) =>
            createNotification({
              userId: rider._id,
              title: 'New Pickup Available',
              message: `Order #${updatedOrder.orderId} is ready for pickup`,
              type: 'order',
              data: { orderId: updatedOrder.orderId },
              priority: 'high'
            }).catch(() => null)
          )
        );
      }
    }

    if (status === 'delivered' && notifyCustomerId) {
      await createNotification({
        userId: notifyCustomerId,
        title: 'Order Delivered 🎉',
        message: `Order #${updatedOrder.orderId} delivered successfully`,
        type: 'order',
        data: { orderId: updatedOrder.orderId, event: 'delivered' },
        priority: 'high'
      });
    }

    res.json({
      success: true,
      message: `Order status updated to ${status}`,
      data: orderObj,
      socketEmitted: true
    });
  } catch (err) {
    console.error("❌ ORDER STATUS ERROR:", err);
    next(err);
  }
};

// ✅ Cancel Order
exports.cancelOrder = async (req, res, next) => {
  try {
    const { orderId } = req.params;
    const existingOrder = await Order.findOne(getOrderQuery(orderId)).populate('customerId');

    if (!existingOrder) return res.status(404).json({ success: false, error: "Order not found" });

    const custId = (existingOrder.customerId?._id || existingOrder.customerId)?.toString();
    if (!custId || custId !== req.user._id.toString())
      return res.status(403).json({ success: false, error: "Not allowed" });

    const nonCancellable = ['picked_up', 'out_for_delivery', 'arrived_at_location', 'delivered', 'cancelled'];
    if (nonCancellable.includes(existingOrder.status)) {
      return res.status(400).json({ success: false, error: "Order cannot be cancelled after pickup or completion" });
    }

    const cancelledAt = new Date();
    const order = await Order.findOneAndUpdate(
      { _id: existingOrder._id, customerId: req.user._id, status: { $nin: nonCancellable } },
      {
        $set: { status: 'cancelled', cancelledAt },
        $push: {
          statusHistory: {
            status: 'cancelled',
            timestamp: cancelledAt,
            updatedBy: req.user._id
          }
        }
      },
      { new: true }
    ).populate('customerId');

    if (!order) {
      return res.status(409).json({ success: false, error: "Order cannot be cancelled now" });
    }

    // Release claimed coupon/offer usage count on cancellation
    await releaseClaimedCoupon(order.appliedOfferId || order.coupon?.couponId);

    // 🛵 Release assigned rider if order is cancelled by customer (without penalizing rider cancellation metrics)
    if (order.riderId) {
      const riderMongoId = (order.riderId?._id || order.riderId);
      await Promise.all([
        Rider.findByIdAndUpdate(riderMongoId, {
          $set: { isAvailable: true, currentOrder: null }
        }).catch(err => console.error("Error releasing rider on order cancellation:", err)),
        riderClient.syncRiderStats(riderMongoId, {
          isAvailable: true,
          currentOrder: null,
        }).catch(() => {}),
      ]);
    }
    const io = req.app?.get("io") || req.io;
    if (io) {
      const cancelPayload = {
        orderId: order.orderId,
        _id: order._id,
        status: 'cancelled',
        deliveryProgress: 0,
        timestamp: new Date()
      };

      const cancelRooms = [
        `order_${order.orderId}`,
        ...(order._id && String(order._id) !== String(order.orderId) ? [`order_${order._id}`] : []),
        `user_${(order.customerId?._id || order.customerId)?.toString()}`,
        `restaurant_${(order.restaurantId?._id || order.restaurantId)?.toString()}`,
        ...(order.riderId ? [`rider_${(order.riderId?._id || order.riderId)?.toString()}`] : [])
      ];

      // Emit global order_status_changed so customer tracking screen updates instantly
      emitSocket(io, cancelRooms, 'order_status_changed', cancelPayload);
      emitSocket(io, cancelRooms, 'order_status_update', cancelPayload);
    }

    await createRestaurantNotifications(order.restaurantId, {
      title: 'Order Cancelled',
      message: `Order #${order.orderId} has been cancelled by customer`,
      type: 'order',
      data: {
        orderId: order.orderId,
        status: 'cancelled',
        type: 'order_cancelled'
      },
      priority: 'high'
    });

    if (order.riderId) {
      await createNotification({
        userId: order.riderId,
        title: 'Order Cancelled',
        message: `Order #${order.orderId} has been cancelled`,
        type: 'order',
        data: {
          orderId: order.orderId,
          status: 'cancelled',
          type: 'order_cancelled'
        },
        priority: 'high'
      });
    }

    res.json({
      success: true,
      message: "Order cancelled",
      data: order
    });
  } catch (err) {
    next(err);
  }
};

// ✅ Assign Rider
exports.assignRider = async (req, res, next) => {
  try {
    const { orderId } = req.params;
    const { riderId } = req.body;

    if (!riderId || !mongoose.Types.ObjectId.isValid(riderId)) {
      return res.status(400).json({ success: false, error: "Valid riderId is required" });
    }

    const existingOrder = await Order.findOne(getOrderQuery(orderId)).select('+deliveryInfo.pickupOtp');
    if (!existingOrder) return res.status(404).json({ success: false, error: "Order not found" });

    const resolvedResId = await resolveRestaurantIdForUser(req.user);
    if (!resolvedResId || existingOrder.restaurantId.toString() !== resolvedResId)
      return res.status(403).json({ success: false, error: "Not allowed" });

    if (['delivered', 'cancelled'].includes(existingOrder.status)) {
      return res.status(400).json({ success: false, error: "Cannot assign rider to a delivered or cancelled order" });
    }

    // Atomically claim rider availability to prevent double-assignment race conditions
    const rider = await Rider.findOneAndUpdate(
      { _id: riderId, isAvailable: true },
      { $set: { isAvailable: false, currentOrder: existingOrder._id } },
      { new: true }
    );
    if (!rider) {
      return res.status(400).json({ success: false, error: "Rider not available or currently on another delivery" });
    }

    // Free previously assigned rider if reassigned
    const previousRiderId = existingOrder.riderId && existingOrder.riderId.toString() !== riderId.toString()
      ? existingOrder.riderId
      : null;

    const assignedAt = new Date();
    const pickupOtp = ensureOrderPickupOtp(existingOrder);
    const pickupOtpGeneratedAt = existingOrder.deliveryInfo?.pickupOtpGeneratedAt || assignedAt;

    // Atomically update the order only if it is still assignable
    const order = await Order.findOneAndUpdate(
      {
        _id: existingOrder._id,
        status: { $nin: ['delivered', 'cancelled'] },
      },
      {
        $set: {
          riderId,
          status: 'assigned_to_rider',
          'deliveryInfo.assignedAt': assignedAt,
          'deliveryInfo.pickupOtp': pickupOtp,
          'deliveryInfo.pickupOtpGeneratedAt': pickupOtpGeneratedAt,
        },
        $push: {
          statusHistory: {
            status: 'assigned_to_rider',
            timestamp: assignedAt,
            updatedBy: req.user._id,
          },
        },
      },
      { new: true }
    ).select('+deliveryInfo.pickupOtp');

    if (!order) {
      await Rider.findByIdAndUpdate(riderId, {
        $set: { isAvailable: true, currentOrder: null }
      }).catch(() => {});
      return res.status(409).json({
        success: false,
        error: "Order is no longer available for rider assignment"
      });
    }

    if (previousRiderId) {
      await Promise.all([
        Rider.findByIdAndUpdate(previousRiderId, {
          $set: { isAvailable: true, currentOrder: null }
        }).catch(() => {}),
        riderClient.syncRiderStats(previousRiderId, {
          isAvailable: true,
          currentOrder: null,
        }).catch(() => {}),
      ]);
    }

    await riderClient.syncRiderStats(riderId, {
      isAvailable: false,
      currentOrder: order._id,
    }).catch(() => {});

    const io = req.app.get('io');
    if (io) {
      const payload = {
        orderId: order.orderId,
        orderMongoId: order._id,
        status: 'assigned_to_rider',
        deliveryProgress: calculateDeliveryProgress('assigned_to_rider'),
        rider: {
          id: rider._id,
          name: rider.name,
          phone: rider.phone,
          vehicleType: rider.vehicleType,
          vehicleNo: rider.vehicleNo
        },
        customerId: order.customerId,
        restaurantId: order.restaurantId,
        timestamp: new Date()
      };

      io.to(`order_${order.orderId}`).emit('order_status_changed', payload);
      if (order._id && String(order._id) !== String(order.orderId)) {
        io.to(`order_${order._id}`).emit('order_status_changed', payload);
      }
      io.to(`user_${order.customerId}`).emit('order_status_changed', payload);
      io.to(`restaurant_${order.restaurantId}`).emit('order_status_changed', {
        ...payload,
        pickupOtp,
      });
      io.to(`rider_${riderId}`).emit('order_status_changed', payload);

      emitSocket(io,
        [`rider_${riderId}`, `user_${order.customerId}`],
        'ui_order_status_update',
        payload
      );

      io.to('riders_room').emit('order_accepted', {
        orderId: order.orderId,
        acceptedBy: rider.name,
        timestamp: new Date()
      });
    }

    await createNotification({
      userId: riderId,
      title: 'New Delivery Assigned',
      message: `You have been assigned to deliver order #${order.orderId}`,
      type: 'delivery',
      data: {
        orderId: order.orderId,
        restaurantId: order.restaurantId,
        customerId: order.customerId,
        type: 'rider_assigned'
      },
      priority: 'high'
    });

    await createNotification({
      userId: order.customerId,
      title: 'Rider Assigned',
      message: `A rider has been assigned to deliver your order #${order.orderId}`,
      type: 'order',
      data: {
        orderId: order.orderId,
        riderId: riderId,
        type: 'rider_assigned'
      },
      priority: 'medium'
    });

    const orderData = order.toObject();
    orderData.pickupOtp = pickupOtp;
    stripDeliveryOtp(orderData);

    res.json({
      success: true,
      message: "Rider assigned",
      data: orderData
    });
  } catch (err) {
    next(err);
  }
};

// ✅ Get or Generate Pickup OTP (Restaurant Partner ONLY)
exports.getPickupOtp = async (req, res, next) => {
  try {
    const { orderId } = req.params;
    const order = await Order.findOne(getOrderQuery(orderId)).select('+deliveryInfo.pickupOtp');
    if (!order) {
      return res.status(404).json({ success: false, error: "Order not found" });
    }

    const resolvedResId = await resolveRestaurantIdForUser(req.user);
    if (!resolvedResId || order.restaurantId.toString() !== resolvedResId) {
      return res.status(403).json({ success: false, error: "Not authorized for this order" });
    }

    if (['delivered', 'cancelled'].includes(order.status)) {
      return res.status(400).json({
        success: false,
        error: `Pickup OTP is unavailable for ${order.status} orders`,
      });
    }

    const hadOtp = Boolean(order.deliveryInfo?.pickupOtp);
    const pickupOtp = ensureOrderPickupOtp(order);
    if (!hadOtp) {
      await order.save();
    }

    res.json({
      success: true,
      data: {
        orderId: order.orderId,
        status: order.status,
        pickupOtp,
        pickupOtpVerified: Boolean(order.deliveryInfo?.pickupOtpVerified),
        pickupOtpGeneratedAt: order.deliveryInfo?.pickupOtpGeneratedAt || null,
        pickupOtpVerifiedAt: order.deliveryInfo?.pickupOtpVerifiedAt || null,
      },
    });
  } catch (err) {
    next(err);
  }
};

// ✅ Regenerate Pickup OTP (Restaurant Partner ONLY, before pickup verification)
exports.regeneratePickupOtp = async (req, res, next) => {
  try {
    const { orderId } = req.params;
    const order = await Order.findOne(getOrderQuery(orderId)).select('+deliveryInfo.pickupOtp');
    if (!order) {
      return res.status(404).json({ success: false, error: "Order not found" });
    }

    const resolvedResId = await resolveRestaurantIdForUser(req.user);
    if (!resolvedResId || order.restaurantId.toString() !== resolvedResId) {
      return res.status(403).json({ success: false, error: "Not authorized for this order" });
    }

    if (order.deliveryInfo?.pickupOtpVerified || ['picked_up', 'out_for_delivery', 'arrived_at_location', 'delivered', 'cancelled'].includes(order.status)) {
      return res.status(400).json({
        success: false,
        error: "Cannot regenerate pickup OTP after order pickup or completion",
      });
    }

    const pickupOtp = ensureOrderPickupOtp(order, true);
    await order.save();

    res.json({
      success: true,
      message: "Pickup OTP regenerated",
      data: {
        orderId: order.orderId,
        pickupOtp,
        pickupOtpVerified: false,
        pickupOtpGeneratedAt: order.deliveryInfo.pickupOtpGeneratedAt,
      },
    });
  } catch (err) {
    next(err);
  }
};

// ✅ Track Order
exports.trackOrder = async (req, res, next) => {
  try {
    await fetchAndFormatAuthorizedOrder(req, res, { includeOpeningHours: false, message: "Order found" });
  } catch (err) {
    next(err);
  }
};

// ✅ Update Rider Location
exports.updateRiderLocation = async (req, res, next) => {
  try {
    const { orderId } = req.params;
    const { lat, lng, address } = req.body;
    const numericLat = parseFloat(lat);
    const numericLng = parseFloat(lng);

    if (
      !Number.isFinite(numericLat) ||
      !Number.isFinite(numericLng) ||
      numericLat < -90 ||
      numericLat > 90 ||
      numericLng < -180 ||
      numericLng > 180
    ) {
      return res.status(400).json({ success: false, error: "Valid lat and lng coordinates are required" });
    }

    const order = await Order.findOne(getOrderQuery(orderId));
    if (!order) return res.status(404).json({ success: false, error: "Order not found" });

    const isAdmin = ['admin', 'super_admin'].includes(req.user.role);
    const requesterId = req.user._id || req.user.userId || req.admin?._id;
    if (!isAdmin && (!order.riderId || !requesterId || order.riderId.toString() !== requesterId.toString()))
      return res.status(403).json({ success: false, error: "Not authorized" });

    order.riderLocation = {
      lat: numericLat,
      lng: numericLng,
      address,
      updatedAt: new Date()
    };

    await order.save();

    logisticsClient.forwardGeoping({
      riderId: order.riderId || requesterId,
      lat: numericLat,
      lng: numericLng,
      address,
      orderId: order.orderId,
      riderName: req.user?.name || "",
      status: "online",
    }).catch(() => {});

    const io = req.app.get('io');
    if (io) {
      const locationPayload = {
        orderId: order.orderId,
        riderId: order.riderId || requesterId,
        currentLocation: { lat: numericLat, lng: numericLng, address },
        lat: numericLat,
        lng: numericLng,
        address,
        location: { lat: numericLat, lng: numericLng, address },
        timestamp: new Date()
      };

      const rooms = [
        `order_${order.orderId}`,
        ...(order._id && String(order._id) !== String(order.orderId) ? [`order_${order._id}`] : []),
        `user_${order.customerId}`,
        `restaurant_${order.restaurantId}`
      ];

      // Broadcast to customer live map tracking room
      emitSocket(io, rooms, 'rider_location_changed', locationPayload);
      emitSocket(io, rooms, 'rider_location_update', locationPayload);
    }

    res.json({
      success: true,
      message: "Rider location updated",
      data: order.riderLocation
    });
  } catch (err) {
    next(err);
  }
};

// ✅ Add Order Review
exports.addOrderReview = async (req, res, next) => {
  try {
    const { orderId } = req.params;
    const { restaurantRating, restaurantReview, riderRating, riderReview } = req.body;

    const order = await Order.findOne(getOrderQuery(orderId)).populate('customerId');
    if (!order) return res.status(404).json({ success: false, error: "Order not found" });

    const custId = (order.customerId?._id || order.customerId)?.toString();
    if (!custId || custId !== req.user._id.toString())
      return res.status(403).json({ success: false, error: "Not authorized" });

    if (order.status !== 'delivered')
      return res.status(400).json({ success: false, error: "Can only review delivered orders" });

    let numericRestRating;
    const reviewUpdate = {};
    const atomicFilter = { _id: order._id, status: 'delivered' };

    if (restaurantRating !== undefined) {
      numericRestRating = Number(restaurantRating);
      if (!Number.isFinite(numericRestRating) || numericRestRating < 1 || numericRestRating > 5) {
        return res.status(400).json({ success: false, error: "restaurantRating must be a number between 1 and 5" });
      }
      if (order.restaurantRating !== undefined && order.restaurantRating !== null) {
        return res.status(409).json({ success: false, error: "Restaurant already reviewed for this order" });
      }
      atomicFilter.restaurantRating = null;
      reviewUpdate.restaurantRating = numericRestRating;
      reviewUpdate.restaurantReview = typeof restaurantReview === 'string' ? restaurantReview : "";
    }

    let numericRiderRating;
    if (riderRating !== undefined && order.riderId) {
      numericRiderRating = Number(riderRating);
      if (!Number.isFinite(numericRiderRating) || numericRiderRating < 1 || numericRiderRating > 5) {
        return res.status(400).json({ success: false, error: "riderRating must be a number between 1 and 5" });
      }
      if (order.riderRating !== undefined && order.riderRating !== null) {
        return res.status(409).json({ success: false, error: "Rider already reviewed for this order" });
      }
      atomicFilter.riderRating = null;
      reviewUpdate.riderRating = numericRiderRating;
      reviewUpdate.riderReview = typeof riderReview === 'string' ? riderReview : "";
    }

    if (Object.keys(reviewUpdate).length > 0) {
      const updatedOrder = await Order.findOneAndUpdate(
        atomicFilter,
        { $set: reviewUpdate },
        { new: true }
      );
      if (!updatedOrder) {
        return res.status(409).json({ success: false, error: "Order has already been reviewed" });
      }
      order.restaurantRating = updatedOrder.restaurantRating;
      order.restaurantReview = updatedOrder.restaurantReview;
      order.riderRating = updatedOrder.riderRating;
      order.riderReview = updatedOrder.riderReview;
    }

    if (numericRestRating !== undefined) {
      catalogClient.syncRestaurantReview(order.restaurantId, {
        customerId: order.customerId?._id || order.customerId,
        orderId: order.orderId,
        rating: numericRestRating,
        review: order.restaurantReview || "",
      }).catch(() => {});

      const restaurant = await Restaurant.findById(order.restaurantId);
      if (restaurant) {
        restaurant.rating = restaurant.rating || { average: 0, count: 0, reviews: [] };
        const currentCount = restaurant.rating.count || 0;
        const currentAvg = restaurant.rating.average || 0;
        const newCount = currentCount + 1;
        const newAvg = (currentAvg * currentCount + numericRestRating) / newCount;
        restaurant.rating.count = newCount;
        restaurant.rating.average = Math.round(newAvg * 10) / 10;
        if (order.restaurantReview) {
          restaurant.rating.reviews.push({
            customerId: order.customerId?._id || order.customerId,
            orderId: order.orderId,
            rating: numericRestRating,
            review: order.restaurantReview,
            createdAt: new Date()
          });
        }
        await restaurant.save();
      }
    }

    if (numericRiderRating !== undefined && order.riderId) {
      const rider = await Rider.findById(order.riderId);
      if (rider) {
        const currentCount = rider.totalRatings || 0;
        const currentAvg = rider.averageRating || 0;
        const newCount = currentCount + 1;
        const newAvg = (currentAvg * currentCount + numericRiderRating) / newCount;
        rider.totalRatings = newCount;
        rider.averageRating = Math.round(newAvg * 10) / 10;
        rider.ratings = rider.ratings || [];
        rider.ratings.push({
          customerId: order.customerId?._id || order.customerId,
          orderId: order.orderId,
          rating: numericRiderRating,
          feedback: order.riderReview,
          createdAt: new Date()
        });
        await rider.save();
      }
    }

    if (numericRestRating !== undefined) {
      await createRestaurantNotifications(order.restaurantId, {
        title: 'New Review Received',
        message: `You received a ${numericRestRating} star review for order #${order.orderId}`,
        type: 'rating',
        data: {
          orderId: order.orderId,
          rating: numericRestRating,
          review: order.restaurantReview,
          type: 'restaurant_review'
        },
        priority: 'medium'
      });
    }

    if (numericRiderRating !== undefined && order.riderId) {
      await createNotification({
        userId: order.riderId,
        title: 'New Review Received',
        message: `You received a ${numericRiderRating} star review for order #${order.orderId}`,
        type: 'rating',
        data: {
          orderId: order.orderId,
          rating: numericRiderRating,
          review: order.riderReview,
          type: 'rider_review'
        },
        priority: 'medium'
      });
    }

    // 🛡️ Sync review into Customer Schema
    await Customer.findByIdAndUpdate(req.user._id, {
      $push: {
        reviews: {
          orderId: order.orderId,
          restaurantId: order.restaurantId,
          riderId: order.riderId,
          rating: numericRestRating || numericRiderRating || 5,
          review: order.restaurantReview || order.riderReview || "",
          createdAt: new Date(),
        },
      },
    }).catch(() => {});

    res.json({
      success: true,
      message: "Review submitted successfully",
      data: order
    });
  } catch (err) {
    next(err);
  }
};
