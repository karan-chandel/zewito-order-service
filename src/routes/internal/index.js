const express = require("express");
const crypto = require("crypto");
const mongoose = require("mongoose");
const router = express.Router();
const { INTERNAL_SERVICE_SECRET } = require("../../config/config");
const Rider = require("../../models/Rider");
const Customer = require("../../models/Customer");
const Order = require("../../models/Order");
const User = require("../../models/User");
const RestaurantUser = require("../../models/RestaurantUser");
const Restaurant = require("../../models/Restaurant");
const {
  getCustomerRestaurantOrderCount,
  getCustomerCouponUsageCounts,
  getRestaurantOfferAnalytics,
} = require("../../services/orderAnalyticsService");
const {
  normalizeAccuracyMeters,
  deriveGpsConfidence,
} = require("../../utils/redisTracking");

function safeEqual(a, b) {
  if (!a || !b || typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

const internalAuth = (req, res, next) => {
  if (!INTERNAL_SERVICE_SECRET) {
    return res.status(403).json({ success: false, error: "Internal secret not configured" });
  }

  const secret = req.headers["x-internal-secret"];
  const serviceToken = req.headers["x-internal-service-token"];
  const expectedToken = crypto
    .createHmac("sha256", INTERNAL_SERVICE_SECRET)
    .update("zewito-inter-service-comm")
    .digest("hex");

  if (!safeEqual(secret, INTERNAL_SERVICE_SECRET) && !safeEqual(serviceToken, expectedToken)) {
    return res.status(403).json({ success: false, error: "Forbidden: Invalid internal token" });
  }

  next();
};

router.use(internalAuth);

/**
 * POST /api/v1/internal/rider-sync
 * Receives availability, location, and profile updates from zewito-rider-service
 * to keep local Rider cache & real-time Socket.io rooms synchronized.
 */
router.post("/rider-sync", async (req, res, next) => {
  try {
    const { riderId, riderName, phone, isOnline, isAvailable, currentOrder, location, profile } = req.body;
    if (!riderId && !phone && !profile?.phone) {
      return res.status(400).json({ success: false, error: "riderId or phone is required" });
    }

    const effectivePhone = String(phone || profile?.phone || "").trim();
    const updateSet = {};
    if (riderName && !/^Rider[_\d]+/i.test(String(riderName).trim())) {
      updateSet.name = String(riderName).trim();
    }
    if (typeof isOnline === "boolean") updateSet.isOnline = isOnline;
    if (typeof isAvailable === "boolean") updateSet.isAvailable = isAvailable;
    if (currentOrder === null || (currentOrder && mongoose.Types.ObjectId.isValid(String(currentOrder)))) {
      updateSet.currentOrder = currentOrder;
    }
    if (effectivePhone) updateSet.phone = effectivePhone;
    if (location && location.lat !== undefined && location.lng !== undefined) {
      const rawAcc =
        location.accuracyMeters !== undefined ? location.accuracyMeters : location.accuracy;
      const accuracyMeters = normalizeAccuracyMeters(rawAcc);
      const locationConfidence =
        location.locationConfidence && ["high", "medium", "low"].includes(location.locationConfidence)
          ? location.locationConfidence
          : deriveGpsConfidence(accuracyMeters);
      updateSet.currentLocation = {
        lat: Number(location.lat),
        lng: Number(location.lng),
        address: location.address || "",
        accuracyMeters,
        locationConfidence,
        lastUpdated: location.lastUpdated ? new Date(location.lastUpdated) : new Date(),
      };
    }
    if (profile && typeof profile === "object") {
      const allowedFields = [
        "name",
        "email",
        "phone",
        "vehicleType",
        "vehicleNo",
        "licenseNumber",
        "licensePhoto",
        "vehiclePhoto",
        "panPhoto",
        "profilePicture",
        "bankAccountNumber",
        "bankIFSC",
        "aadharNumber",
        "panNumber",
        "verificationStatus",
        "isProfileComplete",
        "isVerified",
      ];
      for (const field of allowedFields) {
        if (profile[field] !== undefined) updateSet[field] = profile[field];
      }
    }

    let rider = null;
    if (Object.keys(updateSet).length > 0) {
      if (riderId && mongoose.Types.ObjectId.isValid(riderId)) {
        rider = await Rider.findByIdAndUpdate(riderId, { $set: updateSet }, { new: true });
      }

      if (!rider && effectivePhone) {
        rider = await Rider.findOneAndUpdate(
          { phone: effectivePhone },
          { $set: updateSet },
          { new: true }
        );
      }

      if (!rider && riderId && mongoose.Types.ObjectId.isValid(riderId) && effectivePhone) {
        rider = await Rider.findByIdAndUpdate(
          riderId,
          {
            $set: updateSet,
            $setOnInsert: { role: "rider", isActive: true },
          },
          { new: true, upsert: true }
        );
      }

      // Synchronize with User collection as well
      const targetUserId = rider?._id || riderId;
      const userUpdates = {};
      const isPlaceholder = (n) => !n || /^User[_\d]+/i.test(String(n).trim()) || /^Rider[_\d]+/i.test(String(n).trim());
      if (updateSet.name && !isPlaceholder(updateSet.name)) userUpdates.name = updateSet.name;
      if (updateSet.email) userUpdates.email = updateSet.email;
      if (typeof updateSet.isVerified === "boolean") userUpdates.isVerified = updateSet.isVerified;
      if (targetUserId && Object.keys(userUpdates).length > 0) {
        User.findByIdAndUpdate(targetUserId, { $set: userUpdates }).catch(() => {});
      }
    }

    const io = req.app.get("io");
    if (io) {
      if (typeof isOnline === "boolean" || typeof isAvailable === "boolean") {
        io.to("admin_dashboard_room").emit("rider_availability_updated", {
          riderId,
          riderName: rider?.name || riderName || "Rider",
          isOnline: typeof isOnline === "boolean" ? isOnline : rider?.isOnline,
          isAvailable: typeof isAvailable === "boolean" ? isAvailable : rider?.isAvailable,
          timestamp: new Date(),
        });
      }

      if (location && location.lat !== undefined && location.lng !== undefined) {
        const accuracyMeters = updateSet.currentLocation?.accuracyMeters ?? null;
        const locationConfidence = updateSet.currentLocation?.locationConfidence ?? null;
        io.to(`rider_${riderId}`).emit("rider_location_updated", {
          riderId,
          location: { lat: Number(location.lat), lng: Number(location.lng) },
          address: location.address || "",
          accuracyMeters,
          locationConfidence,
          timestamp: new Date(),
        });

        if (rider?.currentOrder) {
          const order = await Order.findById(rider.currentOrder);
          if (order) {
            const locPayload = {
              orderId: order.orderId,
              lat: Number(location.lat),
              lng: Number(location.lng),
              location: {
                lat: Number(location.lat),
                lng: Number(location.lng),
                address: location.address || "",
                accuracyMeters,
                locationConfidence,
              },
              accuracyMeters,
              locationConfidence,
              riderId,
              timestamp: new Date(),
            };
            const targetRooms = [
              order.customerId ? `user_${order.customerId}` : null,
              order.restaurantId ? `restaurant_${order.restaurantId}` : null,
              `order_${order.orderId}`,
              order._id && String(order._id) !== String(order.orderId) ? `order_${order._id}` : null,
            ].filter(Boolean);
            io.to(targetRooms).emit("rider_location_update", locPayload);
            io.to(targetRooms).emit("rider_location_changed", locPayload);
          }
        }
      }
    }

    res.json({ success: true, data: rider });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/v1/internal/verify-user
 * Syncs verification status from zewito-admin-service.
 */
router.post("/verify-user", async (req, res, next) => {
  try {
    const { userId, role, isVerified = true } = req.body;
    if (!userId) {
      return res.status(400).json({ success: false, error: "userId is required" });
    }

    const updates = [];
    if (role === "restaurant") {
      const matchedRestaurant = await Restaurant.findOne({
        $or: [{ _id: userId }, { ownerId: userId }],
      }).select("_id ownerId");
      const ownerId = matchedRestaurant?.ownerId || userId;
      const restaurantId = matchedRestaurant?._id;

      updates.push(User.findByIdAndUpdate(ownerId, { $set: { isVerified: Boolean(isVerified) } }));
      updates.push(
        RestaurantUser.findOneAndUpdate(
          {
            $or: [
              { _id: ownerId },
              { _id: userId },
              ...(restaurantId ? [{ restaurantId }] : []),
            ],
          },
          { $set: { isVerified: Boolean(isVerified) } }
        )
      );
      if (restaurantId) {
        updates.push(
          Restaurant.findByIdAndUpdate(restaurantId, {
            $set: {
              verificationStatus: isVerified ? "approved" : "rejected",
              isActive: Boolean(isVerified),
            },
          })
        );
      }
    } else {
      updates.push(User.findByIdAndUpdate(userId, { $set: { isVerified: Boolean(isVerified) } }));
      if (role === "rider") {
        const verifiedBool = Boolean(isVerified);
        updates.push(
          Rider.findByIdAndUpdate(userId, {
            $set: {
              isVerified: verifiedBool,
              verificationStatus: verifiedBool ? "approved" : "rejected",
              ...(!verifiedBool ? { isOnline: false, isAvailable: false } : {}),
            },
          })
        );
      }
    }

    await Promise.all(updates);
    res.json({ success: true, message: "Verification synced on Core Platform" });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/v1/internal/restaurant-sync
 * Syncs restaurantId & metadata from zewito-catalog-service when a partner creates/updates a restaurant.
 * Upserts both RestaurantUser and Restaurant stub projection so that Mongoose .populate('restaurantId')
 * in Order and Rider controllers succeeds cleanly without returning null.
 */
router.post("/restaurant-sync", async (req, res, next) => {
  try {
    const {
      userId,
      ownerId,
      restaurantId,
      businessName,
      name,
      phone,
      email,
      isVerified,
      address,
      coordinates,
      geolocation,
      cuisine,
      images,
      isOpen,
      isActive,
      deliveryTime,
      minOrderAmount,
      deliveryFee,
      deliveryPricingMode,
      deliveryRadius,
      minOrderForFreeDelivery,
      freeDeliveryEnabled,
      deliverySubsidyBearer,
      taxRate,
    } = req.body;
    const partnerId = ownerId || userId;

    if (!partnerId && !restaurantId) {
      return res.status(400).json({ success: false, error: "userId/ownerId or restaurantId is required" });
    }

    const restName = businessName || name || "Restaurant";
    const restPhone = phone || "";
    const restAddress = address || {};
    const restLat = coordinates?.lat || geolocation?.latitude || restAddress?.geolocation?.latitude;
    const restLng = coordinates?.lng || geolocation?.longitude || restAddress?.geolocation?.longitude;

    let restUser = null;
    if (partnerId) {
      const updateSet = {
        ...(restaurantId ? { restaurantId } : {}),
        ...(businessName ? { businessName } : {}),
        ...(name ? { name } : {}),
        ...(email ? { email } : {}),
        ...(typeof isVerified === "boolean" ? { isVerified } : {}),
      };
      const setOnInsert = {
        role: "restaurant",
        isActive: true,
        ...(phone ? { phone } : {}),
      };

      restUser = await RestaurantUser.findByIdAndUpdate(
        partnerId,
        { $set: updateSet, $setOnInsert: setOnInsert },
        { new: true, upsert: true }
      );

      // Synchronize with User collection as well
      const userUpdates = {};
      const isPlaceholder = (n) => !n || /^User[_\d]+/i.test(String(n).trim()) || /^Partner[_\d]+/i.test(String(n).trim());
      if (name && !isPlaceholder(name)) userUpdates.name = name;
      if (email) userUpdates.email = email;
      if (typeof isVerified === "boolean") userUpdates.isVerified = isVerified;
      if (Object.keys(userUpdates).length > 0) {
        User.findByIdAndUpdate(partnerId, { $set: userUpdates }).catch(() => {});
      }
    }

    let restDoc = null;
    if (restaurantId && mongoose.Types.ObjectId.isValid(restaurantId)) {
      const restUpdate = {
        ...(businessName || name ? { name: businessName || name } : {}),
        ...(phone ? { "contact.phone": String(phone).trim() } : {}),
        ...(email ? { "contact.email": String(email).trim() } : {}),
        ...(Array.isArray(cuisine) && cuisine.length > 0 ? { cuisine } : {}),
        ...(Array.isArray(images) && images.length > 0 ? { images } : {}),
        ...(typeof isOpen === "boolean" ? { isOpen } : {}),
        ...(typeof isActive === "boolean" ? { isActive } : {}),
        ...(deliveryTime !== undefined && deliveryTime !== null
          ? (() => {
              const numMatch = String(deliveryTime).match(/\d+/);
              const parsedMins = numMatch ? parseInt(numMatch[0], 10) : NaN;
              return Number.isFinite(parsedMins) && parsedMins > 0 ? { deliveryTime: parsedMins } : {};
            })()
          : {}),
        ...(minOrderAmount !== undefined ? { minOrderAmount: Number(minOrderAmount) } : {}),
        ...(deliveryFee !== undefined ? { deliveryFee: Number(deliveryFee) } : {}),
        ...(deliveryPricingMode ? { deliveryPricingMode } : {}),
        ...(deliveryRadius !== undefined ? { deliveryRadius: Number(deliveryRadius) } : {}),
        ...(minOrderForFreeDelivery !== undefined
          ? {
              minOrderForFreeDelivery:
                minOrderForFreeDelivery === null ? null : Number(minOrderForFreeDelivery),
            }
          : {}),
        ...(typeof freeDeliveryEnabled === "boolean" ? { freeDeliveryEnabled } : {}),
        ...(deliverySubsidyBearer ? { deliverySubsidyBearer } : {}),
        ...(taxRate !== undefined ? { taxRate: Number(taxRate) } : {}),
        ...(restAddress.addressLine1 ? { "address.addressLine1": restAddress.addressLine1 } : {}),
        ...(restAddress.city ? { "address.city": restAddress.city } : {}),
        ...(restAddress.state ? { "address.state": restAddress.state } : {}),
        ...(restAddress.pincode ? { "address.pincode": restAddress.pincode } : {}),
        ...(restLat !== undefined && restLng !== undefined
          ? {
              "address.geolocation.latitude": Number(restLat),
              "address.geolocation.longitude": Number(restLng),
              coordinates: { lat: Number(restLat), lng: Number(restLng) },
            }
          : {}),
      };

      const restOnInsert = {
        name: restName,
        isActive: true,
        isOpen: true,
        "address.addressLine1": restAddress.addressLine1 || "Main Road",
        "address.city": restAddress.city || "Fatehabad",
        "address.state": restAddress.state || "Haryana",
        "address.pincode": restAddress.pincode || "125050",
        "contact.phone": restPhone || "9999999999",
        ...(partnerId ? { ownerId: partnerId, createdBy: partnerId } : {}),
      };
      for (const k of Object.keys(restUpdate)) {
        delete restOnInsert[k];
      }

      const updateOps = Object.keys(restUpdate).length > 0
        ? { $set: restUpdate, $setOnInsert: restOnInsert }
        : { $setOnInsert: restOnInsert };

      restDoc = await Restaurant.findByIdAndUpdate(
        restaurantId,
        updateOps,
        { upsert: true, new: true, runValidators: false }
      );
    }

    res.json({ success: true, data: { user: restUser, restaurant: restDoc } });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/v1/internal/restaurants/:restaurantId/analytics
 * Computes live order & revenue analytics from Order collection for Catalog / Logistics services.
 */
router.get("/restaurants/:restaurantId/analytics", async (req, res, next) => {
  try {
    const { restaurantId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(restaurantId)) {
      return res.status(400).json({ success: false, error: "Invalid restaurantId" });
    }

    const restObjId = new mongoose.Types.ObjectId(restaurantId);
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfWeek = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    const [
      totalOrders,
      completedOrders,
      todaysOrders,
      statusGroups,
      salesBuckets,
      popularItemsAgg,
    ] = await Promise.all([
      Order.countDocuments({ restaurantId: restObjId }),
      Order.countDocuments({ restaurantId: restObjId, status: "delivered" }),
      Order.countDocuments({ restaurantId: restObjId, createdAt: { $gte: startOfToday } }),
      Order.aggregate([
        { $match: { restaurantId: restObjId } },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),
      Order.aggregate([
        { $match: { restaurantId: restObjId, status: "delivered" } },
        {
          $addFields: {
            effectiveDate: { $ifNull: ["$deliveredAt", "$createdAt"] },
            revenueAmount: { $ifNull: ["$subtotal", "$finalAmount"] },
          },
        },
        {
          $group: {
            _id: null,
            totalSales: { $sum: "$revenueAmount" },
            todaySales: {
              $sum: { $cond: [{ $gte: ["$effectiveDate", startOfToday] }, "$revenueAmount", 0] },
            },
            weeklySales: {
              $sum: { $cond: [{ $gte: ["$effectiveDate", startOfWeek] }, "$revenueAmount", 0] },
            },
            monthlySales: {
              $sum: { $cond: [{ $gte: ["$effectiveDate", startOfMonth] }, "$revenueAmount", 0] },
            },
          },
        },
      ]),
      Order.aggregate([
        { $match: { restaurantId: restObjId } },
        { $unwind: "$items" },
        {
          $group: {
            _id: "$items.menuItemId",
            name: { $first: "$items.name" },
            totalQuantity: { $sum: "$items.quantity" },
            totalRevenue: { $sum: { $ifNull: ["$items.itemTotal", "$items.price"] } },
          },
        },
        { $sort: { totalQuantity: -1 } },
        { $limit: 5 },
      ]),
    ]);

    const ordersByStatus = {
      pending: 0,
      confirmed: 0,
      preparing: 0,
      ready_for_pickup: 0,
      assigned_to_rider: 0,
      picked_up: 0,
      out_for_delivery: 0,
      delivered: 0,
      cancelled: 0,
    };
    for (const row of statusGroups) {
      if (row._id) ordersByStatus[row._id] = row.count;
    }

    const sales = salesBuckets[0] || {
      totalSales: 0,
      todaySales: 0,
      weeklySales: 0,
      monthlySales: 0,
    };

    res.json({
      success: true,
      data: {
        restaurantId,
        totalOrders,
        completedOrders,
        todaysOrders,
        totalEarnings: Math.round((sales.totalSales || 0) * 100) / 100,
        totalSales: Math.round((sales.totalSales || 0) * 100) / 100,
        todaySales: Math.round((sales.todaySales || 0) * 100) / 100,
        weeklySales: Math.round((sales.weeklySales || 0) * 100) / 100,
        monthlySales: Math.round((sales.monthlySales || 0) * 100) / 100,
        ordersByStatus,
        popularItems: popularItemsAgg,
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * 🔄 POST /api/v1/internal/sync-customer
 * Called by zewito-auth-service when customer profile/name is updated or registered
 */
router.post("/sync-customer", async (req, res, next) => {
  try {
    const {
      userId,
      name,
      phone,
      email,
      profilePicture,
      addresses,
      isVerified,
      consentAccepted,
      consentAcceptedAt,
      consentVersion,
      consentText,
      consentIp,
    } = req.body;
    if (!userId && !phone) {
      return res.status(400).json({ success: false, error: "userId or phone is required" });
    }

    const isPlaceholder = (n) => !n || /^User[_\d]+/i.test(String(n).trim()) || /^Rider[_\d]+/i.test(String(n).trim());

    const updateFields = {};
    if (typeof phone === "string" && phone.trim()) updateFields.phone = phone.trim();
    if (typeof email === "string") updateFields.email = email.trim();
    if (profilePicture !== undefined) updateFields.profilePicture = profilePicture;
    if (Array.isArray(addresses)) updateFields.addresses = addresses;
    if (typeof isVerified === "boolean") updateFields.isVerified = isVerified;
    else updateFields.isVerified = true;
    if (consentAccepted === true || consentAccepted === "true") {
      updateFields.consentAccepted = true;
      updateFields.consentAcceptedAt = consentAcceptedAt ? new Date(consentAcceptedAt) : new Date();
      if (typeof consentVersion === "string" && consentVersion.trim()) {
        updateFields.consentVersion = consentVersion.trim().slice(0, 20);
      }
      if (typeof consentText === "string" && consentText.trim()) {
        updateFields.consentText = consentText.trim().slice(0, 500);
      }
      if (typeof consentIp === "string" && consentIp.trim()) {
        updateFields.consentIp = consentIp.trim();
      }
    }

    // Fetch existing customer (check userId first, then phone fallback to prevent duplicate-phone upsert errors)
    let existingCustomer = null;
    if (userId && mongoose.Types.ObjectId.isValid(userId)) {
      existingCustomer = await Customer.findById(userId);
    }
    if (!existingCustomer && updateFields.phone) {
      existingCustomer = await Customer.findOne({ phone: updateFields.phone });
    }

    // Only set name if provided name is real, or if existing has placeholder/empty
    if (name !== undefined && name !== null) {
      const trimmedName = String(name).trim();
      if (!isPlaceholder(trimmedName) || !existingCustomer || isPlaceholder(existingCustomer.name)) {
        updateFields.name = trimmedName;
      }
    }

    let customer = null;
    if (existingCustomer) {
      customer = await Customer.findByIdAndUpdate(
        existingCustomer._id,
        { $set: updateFields },
        { new: true }
      );
    } else if (userId && mongoose.Types.ObjectId.isValid(userId)) {
      customer = await Customer.findByIdAndUpdate(
        userId,
        { $set: updateFields, $setOnInsert: { role: "customer", isActive: true } },
        { new: true, upsert: true }
      );
    } else if (updateFields.phone) {
      customer = await Customer.findOneAndUpdate(
        { phone: updateFields.phone },
        { $set: updateFields, $setOnInsert: { role: "customer", isActive: true } },
        { new: true, upsert: true }
      );
    }

    if (customer?._id && User) {
      const userUpdate = { ...updateFields };
      delete userUpdate.addresses;
      User.findByIdAndUpdate(customer._id, { $set: userUpdate }).catch(() => {});
    }

    console.log(`✅ [Internal Sync] Customer profile synchronized: ${customer?.name || phone} (${customer?._id})`);
    res.status(200).json({ success: true, message: "Customer profile synced successfully in Core Platform", customer });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/v1/internal/customers/:customerId/restaurants/:restaurantId/order-count
 * Used by zewito-catalog-service to evaluate NEW_USERS coupon eligibility.
 */
router.get("/customers/:customerId/restaurants/:restaurantId/order-count", async (req, res, next) => {
  try {
    const { customerId, restaurantId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(customerId) || !mongoose.Types.ObjectId.isValid(restaurantId)) {
      return res.status(400).json({ success: false, error: "Invalid customerId or restaurantId" });
    }

    const count = await getCustomerRestaurantOrderCount(customerId, restaurantId);
    res.json({ success: true, count });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/v1/internal/customers/:customerId/coupon-usage
 * Used by zewito-catalog-service to enforce perUserLimit on coupons.
 */
router.post("/customers/:customerId/coupon-usage", async (req, res, next) => {
  try {
    const { customerId } = req.params;
    const { couponIds = [] } = req.body || {};
    if (!mongoose.Types.ObjectId.isValid(customerId)) {
      return res.status(400).json({ success: false, error: "Invalid customerId" });
    }

    const usageByCoupon = await getCustomerCouponUsageCounts(customerId, couponIds);
    res.json({ success: true, usageByCoupon });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/v1/internal/restaurants/:restaurantId/offer-analytics?period=daily|weekly|monthly
 * Authoritative delivered-order offer analytics served from FoodBE.
 */
router.get("/restaurants/:restaurantId/offer-analytics", async (req, res, next) => {
  try {
    const { restaurantId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(restaurantId)) {
      return res.status(400).json({ success: false, error: "Invalid restaurantId" });
    }

    const metrics = await getRestaurantOfferAnalytics(restaurantId, req.query.period);
    res.json({ success: true, metrics });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/v1/internal/platform-stats
 * Aggregated platform overview metrics for zewito-admin-service Dashboard
 */
router.get("/platform-stats", async (req, res, next) => {
  try {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    const customersCol = mongoose.connection.collection("customers");
    const [
      totalCustomers,
      totalRiders,
      pendingRiders,
      totalRestaurants,
      pendingRestaurants,
      totalOrders,
      activeOrders,
      todaysOrders,
      revenueAgg,
      todayRevenueAgg,
      recentOrdersRaw,
    ] = await Promise.all([
      customersCol.countDocuments({ isActive: { $ne: false } }),
      Rider.countDocuments({ isActive: { $ne: false } }),
      Rider.countDocuments({ isVerified: false, isActive: { $ne: false } }),
      Restaurant.countDocuments({}),
      Restaurant.countDocuments({ verificationStatus: "pending" }),
      Order.countDocuments({}),
      Order.countDocuments({ status: { $nin: ["delivered", "cancelled", "failed"] } }),
      Order.countDocuments({ createdAt: { $gte: startOfToday } }),
      Order.aggregate([
        { $match: { status: "delivered" } },
        { $group: { _id: null, total: { $sum: { $ifNull: ["$finalAmount", "$subtotal"] } } } },
      ]),
      Order.aggregate([
        { $match: { status: "delivered", createdAt: { $gte: startOfToday } } },
        { $group: { _id: null, total: { $sum: { $ifNull: ["$finalAmount", "$subtotal"] } } } },
      ]),
      Order.find({})
        .sort({ createdAt: -1 })
        .limit(10)
        .select("orderId customerId restaurantId finalAmount status paymentMethod paymentStatus createdAt")
        .populate("customerId", "name phone")
        .populate("restaurantId", "name")
        .lean(),
    ]);

    const totalRevenue = Math.round((revenueAgg[0]?.total || 0) * 100) / 100;
    const todaysRevenue = Math.round((todayRevenueAgg[0]?.total || 0) * 100) / 100;
    const recentOrders = recentOrdersRaw.map((o) => ({
      _id: o._id,
      orderId: o.orderId || String(o._id),
      customerId: o.customerId?.name || String(o.customerId || "Customer"),
      restaurantName: o.restaurantId?.name || "Restaurant",
      finalAmount: o.finalAmount ?? 0,
      status: o.status,
      paymentMethod: o.paymentMethod,
      createdAt: o.createdAt,
    }));

    res.json({
      success: true,
      data: {
        totalUsers: totalCustomers + totalRiders + totalRestaurants,
        totalCustomers,
        totalRiders,
        totalRestaurants,
        pendingRiders,
        pendingRestaurants,
        totalOrders,
        activeOrders,
        todaysOrders,
        totalRevenue,
        todaysRevenue,
        recentOrders,
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/v1/internal/rider/:riderId/active-order
 * Authoritative Core Order check used by zewito-rider-service to detect stale currentOrder locks.
 */
router.get("/rider/:riderId/active-order", async (req, res, next) => {
  try {
    const { riderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(riderId)) {
      return res.status(400).json({ success: false, error: "Invalid riderId" });
    }

    const activeOrder = await Order.findOne({
      riderId,
      status: {
        $in: [
          "confirmed",
          "preparing",
          "ready_for_pickup",
          "assigned_to_rider",
          "picked_up",
          "out_for_delivery",
          "arrived_at_location",
        ],
      },
    })
      .select("_id orderId status")
      .lean();

    res.json({
      success: true,
      hasActiveOrder: Boolean(activeOrder),
      activeOrder: activeOrder || null,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;

