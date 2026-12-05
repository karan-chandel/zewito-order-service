const mongoose = require("mongoose");
const Order = require("../models/Order");

async function getCustomerRestaurantOrderCount(customerId, restaurantId) {
  return Order.countDocuments({
    customerId: new mongoose.Types.ObjectId(customerId),
    restaurantId: new mongoose.Types.ObjectId(restaurantId),
    status: { $nin: ["cancelled", "failed"] },
  });
}

async function getCustomerCouponUsageCounts(customerId, couponIds = []) {
  const validIds = (Array.isArray(couponIds) ? couponIds : [])
    .filter((id) => mongoose.Types.ObjectId.isValid(String(id)))
    .map((id) => new mongoose.Types.ObjectId(String(id)));

  if (validIds.length === 0) return {};

  const rows = await Order.aggregate([
    {
      $match: {
        customerId: new mongoose.Types.ObjectId(customerId),
        status: { $nin: ["cancelled", "failed"] },
        $or: [
          { appliedOfferId: { $in: validIds } },
          { "coupon.couponId": { $in: validIds } },
        ],
      },
    },
    {
      $group: {
        _id: { $ifNull: ["$appliedOfferId", "$coupon.couponId"] },
        count: { $sum: 1 },
      },
    },
  ]);

  const usageByCoupon = {};
  for (const row of rows) {
    if (row._id) usageByCoupon[String(row._id)] = row.count || 0;
  }
  return usageByCoupon;
}

async function getRestaurantOfferAnalytics(restaurantId, rawPeriod = "daily") {
  const period = ["daily", "weekly", "monthly"].includes(String(rawPeriod || "").toLowerCase())
    ? String(rawPeriod).toLowerCase()
    : "daily";

  const startDate = new Date();
  if (period === "weekly") startDate.setDate(startDate.getDate() - 7);
  else if (period === "monthly") startDate.setMonth(startDate.getMonth() - 1);
  else startDate.setHours(0, 0, 0, 0);

  const stats = await Order.aggregate([
    {
      $match: {
        restaurantId: new mongoose.Types.ObjectId(restaurantId),
        status: "delivered",
        createdAt: { $gte: startDate },
        $or: [
          { appliedOfferId: { $ne: null } },
          { "coupon.code": { $exists: true, $ne: null } },
        ],
      },
    },
    {
      $group: {
        _id: null,
        grossSalesFromOffers: { $sum: { $ifNull: ["$subtotal", 0] } },
        ordersFromOffers: { $sum: 1 },
        cashDiscountGiven: {
          $sum: { $ifNull: ["$offerSnapshot.discountAmount", { $ifNull: ["$coupon.discountAmount", 0] }] },
        },
        freebieValueGiven: { $sum: { $ifNull: ["$offerSnapshot.freebieValue", 0] } },
        restaurantCostShare: {
          $sum: {
            $ifNull: [
              "$offerSnapshot.restaurantCostShare",
              { $ifNull: ["$coupon.discountAmount", 0] },
            ],
          },
        },
        platformCostShare: { $sum: { $ifNull: ["$offerSnapshot.platformCostShare", 0] } },
      },
    },
  ]);

  const row = stats[0] || {
    grossSalesFromOffers: 0,
    ordersFromOffers: 0,
    cashDiscountGiven: 0,
    freebieValueGiven: 0,
    restaurantCostShare: 0,
    platformCostShare: 0,
  };

  const discountGiven = Math.round((row.cashDiscountGiven + row.freebieValueGiven) * 100) / 100;
  const effectiveDiscountPercent =
    row.grossSalesFromOffers > 0
      ? Number(((discountGiven / row.grossSalesFromOffers) * 100).toFixed(1))
      : 0;

  return {
    period,
    grossSalesFromOffers: Math.round(row.grossSalesFromOffers * 100) / 100,
    ordersFromOffers: row.ordersFromOffers,
    cashDiscountGiven: Math.round(row.cashDiscountGiven * 100) / 100,
    freebieValueGiven: Math.round(row.freebieValueGiven * 100) / 100,
    discountGiven,
    restaurantCostShare: Math.round(row.restaurantCostShare * 100) / 100,
    platformCostShare: Math.round(row.platformCostShare * 100) / 100,
    effectiveDiscountPercent,
  };
}

module.exports = {
  getCustomerRestaurantOrderCount,
  getCustomerCouponUsageCounts,
  getRestaurantOfferAnalytics,
};
