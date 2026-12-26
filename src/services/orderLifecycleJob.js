const mongoose = require("mongoose");
const Order = require("../models/Order");
const Rider = require("../models/Rider");
const riderClient = require("../utils/riderClient");
const logisticsClient = require("../utils/logisticsClient");
const { releaseClaimedCoupon, enrichOrderTiming } = require("./orderPricingService");
const {
  createNotification,
  createRestaurantNotifications,
  createAdminNotifications,
} = require("../utils/notificationHelper");

const parseBoundedMinutes = (raw, fallback, min = 1) => {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < min) return fallback;
  return Math.round(num);
};

const PENDING_REMINDER_MINUTES = parseBoundedMinutes(
  process.env.ORDER_PENDING_REMINDER_MINUTES,
  5,
  1
);
const PENDING_AUTO_CANCEL_MINUTES = Math.max(
  PENDING_REMINDER_MINUTES + 1,
  parseBoundedMinutes(process.env.ORDER_PENDING_AUTO_CANCEL_MINUTES, 15, 2)
);
const PREP_OVERDUE_GRACE_MINUTES = parseBoundedMinutes(
  process.env.ORDER_PREP_OVERDUE_GRACE_MINUTES,
  5,
  0
);
const DEFAULT_PREP_MINUTES = 30;
const MAX_NOTIFY_AGE_MS = 24 * 60 * 60 * 1000;
const BATCH_LIMIT = 50;

let schedulerTimer = null;
let sweepInFlight = false;
let reconcileInFlight = false;

function emitRooms(io, rooms, event, payload) {
  if (!io) return;
  for (const room of rooms) {
    if (room) io.to(room).emit(event, payload);
  }
}

function getIdString(ref) {
  if (!ref) return null;
  return String(ref._id || ref);
}

function buildPrepOverdueCondition(prepOverdueCutoff, fallbackOverdueCutoff) {
  return {
    $or: [
      { estimatedDelivery: { $type: "date", $lte: prepOverdueCutoff } },
      {
        $and: [
          { $or: [{ estimatedDelivery: null }, { estimatedDelivery: { $exists: false } }] },
          {
            $or: [
              { orderConfirmedAt: { $type: "date", $lte: fallbackOverdueCutoff } },
              {
                $and: [
                  { $or: [{ orderConfirmedAt: null }, { orderConfirmedAt: { $exists: false } }] },
                  { createdAt: { $lte: fallbackOverdueCutoff } },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

/**
 * Idempotent SLA & stale-order lifecycle sweep:
 * 1) Remind restaurant/admin if a `pending` order sits unaccepted past PENDING_REMINDER_MINUTES.
 * 2) Auto-cancel unaccepted `pending` orders past PENDING_AUTO_CANCEL_MINUTES (with coupon & rider cleanup).
 * 3) Flag overdue `confirmed`/`preparing` orders once past ETA + grace buffer without auto-cancelling cooking food.
 */
async function sweepOrderLifecycle({ io = null, now = new Date(), deps = {} } = {}) {
  if (sweepInFlight) {
    return { skipped: true, remindedCount: 0, autoCancelledCount: 0, overdueNotifiedCount: 0 };
  }

  sweepInFlight = true;
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const notifyWindowStart = new Date(nowMs - MAX_NOTIFY_AGE_MS);

  const OrderModel = deps.Order || Order;
  const RiderModel = deps.Rider || Rider;
  const riderSvc = deps.riderClient || riderClient;
  const releaseCoupon = deps.releaseClaimedCoupon || releaseClaimedCoupon;
  const notifyUser = deps.createNotification || createNotification;
  const notifyRestaurant = deps.createRestaurantNotifications || createRestaurantNotifications;
  const notifyAdmins = deps.createAdminNotifications || createAdminNotifications;

  try {
    const reminderCutoff = new Date(nowMs - PENDING_REMINDER_MINUTES * 60000);
    const autoCancelCutoff = new Date(nowMs - PENDING_AUTO_CANCEL_MINUTES * 60000);
    const prepOverdueCutoff = new Date(nowMs - PREP_OVERDUE_GRACE_MINUTES * 60000);
    const fallbackOverdueCutoff = new Date(
      nowMs - (DEFAULT_PREP_MINUTES + PREP_OVERDUE_GRACE_MINUTES) * 60000
    );

    // 1) Pending acceptance reminders
    const pendingToRemind = await OrderModel.find({
      status: "pending",
      pendingReminderNotifiedAt: null,
      createdAt: { $lte: reminderCutoff, $gt: autoCancelCutoff },
    })
      .select("_id orderId restaurantId customerId createdAt")
      .limit(BATCH_LIMIT);

    let remindedCount = 0;
    for (const candidate of pendingToRemind) {
      const claimed = await OrderModel.findOneAndUpdate(
        { _id: candidate._id, status: "pending", pendingReminderNotifiedAt: null },
        { $set: { pendingReminderNotifiedAt: nowDate } },
        { new: true }
      );
      if (!claimed) continue;
      remindedCount += 1;

      if (claimed.createdAt && new Date(claimed.createdAt) >= notifyWindowStart) {
        const restId = getIdString(claimed.restaurantId);
        const elapsedMinutes = Math.max(
          PENDING_REMINDER_MINUTES,
          Math.floor((nowMs - new Date(claimed.createdAt).getTime()) / 60000)
        );
        const payload = {
          _id: claimed._id,
          orderId: claimed.orderId,
          status: claimed.status,
          restaurantId: restId,
          elapsedMinutes,
          autoCancelMinutes: PENDING_AUTO_CANCEL_MINUTES,
          timestamp: nowDate.toISOString(),
        };
        emitRooms(io, [restId ? `restaurant_${restId}` : null, "admin_dashboard_room"], "order:pending_reminder", payload);
        if (restId) {
          await notifyRestaurant(restId, {
            title: "Order Waiting for Acceptance",
            message: `Order #${claimed.orderId} has been pending for ${elapsedMinutes} min. Accept soon before auto-cancellation.`,
            type: "alert",
            data: { orderId: claimed.orderId, event: "pending_reminder" },
            priority: "high",
          });
        }
      }
    }

    // 2) Auto-cancel unaccepted pending orders
    const stalePending = await OrderModel.find({
      status: "pending",
      createdAt: { $lte: autoCancelCutoff },
    })
      .select("_id orderId restaurantId customerId riderId paymentStatus appliedOfferId coupon createdAt")
      .limit(BATCH_LIMIT);

    let autoCancelledCount = 0;
    const autoCancelReason = `Auto-cancelled: Restaurant did not accept within ${PENDING_AUTO_CANCEL_MINUTES} minutes`;

    for (const candidate of stalePending) {
      const cancelled = await OrderModel.findOneAndUpdate(
        { _id: candidate._id, status: "pending" },
        {
          $set: { status: "cancelled", cancelledAt: nowDate },
          $push: {
            statusHistory: {
              status: "cancelled",
              timestamp: nowDate,
              note: autoCancelReason,
            },
          },
        },
        { new: true }
      );
      if (!cancelled) continue;
      autoCancelledCount += 1;

      await releaseCoupon(cancelled.appliedOfferId || cancelled.coupon?.couponId);

      const riderId = getIdString(cancelled.riderId);
      if (riderId) {
        await Promise.all([
          RiderModel.findByIdAndUpdate(riderId, {
            $set: { isAvailable: true, currentOrder: null },
            $inc: { cancelledDeliveries: 1 },
          }).catch(() => {}),
          riderSvc
            .syncRiderStats(riderId, {
              isAvailable: true,
              currentOrder: null,
              incrementCancelledDeliveries: 1,
            })
            .catch(() => {}),
        ]);
      }

      if (cancelled.createdAt && new Date(cancelled.createdAt) >= notifyWindowStart) {
        const custId = getIdString(cancelled.customerId);
        const restId = getIdString(cancelled.restaurantId);
        const requiresRefundReview = cancelled.paymentStatus === "paid";

        const cancelPayload = {
          _id: cancelled._id,
          orderId: cancelled.orderId,
          status: "cancelled",
          deliveryProgress: 0,
          reason: autoCancelReason,
          autoCancelled: true,
          requiresRefundReview,
          timestamp: nowDate.toISOString(),
        };

        const rooms = [
          `order_${cancelled.orderId}`,
          `order_${cancelled._id}`,
          custId ? `user_${custId}` : null,
          restId ? `restaurant_${restId}` : null,
          "admin_dashboard_room",
        ];
        emitRooms(io, rooms, "order_status_changed", cancelPayload);
        emitRooms(io, rooms, "order_status_update", cancelPayload);
        emitRooms(io, rooms, "order:auto_cancelled", cancelPayload);

        if (custId) {
          await notifyUser({
            userId: custId,
            title: "Order Auto-Cancelled",
            message: requiresRefundReview
              ? `Order #${cancelled.orderId} was auto-cancelled because the restaurant could not confirm in time. Your payment refund is flagged for processing.`
              : `Order #${cancelled.orderId} was auto-cancelled because the restaurant could not confirm in time.`,
            type: "order",
            data: { orderId: cancelled.orderId, status: "cancelled", autoCancelled: true, requiresRefundReview },
            priority: "high",
          });
        }
        if (restId) {
          await notifyRestaurant(restId, {
            title: "Order Auto-Cancelled (Timeout)",
            message: `Order #${cancelled.orderId} was auto-cancelled after ${PENDING_AUTO_CANCEL_MINUTES} minutes without acceptance.`,
            type: "order",
            data: { orderId: cancelled.orderId, status: "cancelled", autoCancelled: true },
            priority: "high",
          });
        }
        if (requiresRefundReview) {
          await notifyAdmins({
            title: "Paid Order Auto-Cancelled (Refund Needed)",
            message: `Paid order #${cancelled.orderId} auto-cancelled after restaurant timeout. Review refund.`,
            type: "alert",
            data: { orderId: cancelled.orderId, requiresRefundReview: true },
            priority: "high",
          });
        }
      }
    }

    // 3) Flag overdue preparing/confirmed orders (never blindly cancel active kitchen prep)
    const overduePreparing = await OrderModel.find({
      status: { $in: ["confirmed", "preparing"] },
      prepOverdueNotifiedAt: null,
      ...buildPrepOverdueCondition(prepOverdueCutoff, fallbackOverdueCutoff),
    })
      .select("_id orderId status restaurantId customerId estimatedDelivery estimatedDeliveryMinutes orderConfirmedAt createdAt")
      .limit(BATCH_LIMIT);

    let overdueNotifiedCount = 0;
    for (const candidate of overduePreparing) {
      const claimed = await OrderModel.findOneAndUpdate(
        {
          _id: candidate._id,
          status: { $in: ["confirmed", "preparing"] },
          prepOverdueNotifiedAt: null,
        },
        { $set: { prepOverdueNotifiedAt: nowDate } },
        { new: true }
      );
      if (!claimed) continue;
      overdueNotifiedCount += 1;

      if (claimed.createdAt && new Date(claimed.createdAt) >= notifyWindowStart) {
        const restId = getIdString(claimed.restaurantId);
        const timing = enrichOrderTiming(claimed.toObject ? claimed.toObject() : { ...claimed }, nowDate);
        const payload = {
          _id: claimed._id,
          orderId: claimed.orderId,
          status: claimed.status,
          restaurantId: restId,
          isPrepOverdue: timing.isPrepOverdue,
          prepOverdueMinutes: timing.prepOverdueMinutes,
          prepDeadlineAt: timing.prepDeadlineAt,
          timestamp: nowDate.toISOString(),
        };

        emitRooms(
          io,
          [restId ? `restaurant_${restId}` : null, `order_${claimed.orderId}`, "admin_dashboard_room"],
          "order:prep_overdue",
          payload
        );

        if (restId) {
          await notifyRestaurant(restId, {
            title: "Preparation Time Exceeded",
            message: `Order #${claimed.orderId} is still in '${claimed.status}' past its ETA. Please mark Ready for Pickup or update customer.`,
            type: "alert",
            data: { orderId: claimed.orderId, event: "prep_overdue", status: claimed.status },
            priority: "high",
          });
        }

        await notifyAdmins({
          title: "Order Stuck in Preparation",
          message: `Order #${claimed.orderId} is overdue in '${claimed.status}' (+${timing.prepOverdueMinutes}m past deadline).`,
          type: "alert",
          data: { orderId: claimed.orderId, event: "prep_overdue", status: claimed.status },
          priority: "high",
        });
      }
    }

    return {
      skipped: false,
      remindedCount,
      autoCancelledCount,
      overdueNotifiedCount,
    };
  } finally {
    sweepInFlight = false;
  }
}

/**
 * Reconciles delivered COD or fallback-payout orders whose ledger sync to zewito-logistics-service failed earlier.
 */
async function reconcilePendingCodLedgerOrders({ limit = 10, deps = {} } = {}) {
  if (reconcileInFlight) {
    return { skipped: true, reconciledCount: 0 };
  }

  const OrderModel = deps.Order || Order;
  const logisticsSvc = deps.logisticsClient || logisticsClient;

  // Never block unit tests or offline runners against an unconnected Mongoose model
  if (!deps.Order && mongoose.connection.readyState !== 1) {
    return { skipped: true, reconciledCount: 0 };
  }

  reconcileInFlight = true;
  try {
    let query = OrderModel.find({
      status: "delivered",
      $or: [
        { "deliveryInfo.payoutSource": "local-fallback" },
        {
          paymentMethod: { $in: ["cod", "cash_on_delivery", "cash"] },
          "deliveryInfo.codLedgerSynced": false,
        },
      ],
    }).select(
      "_id orderId riderId restaurantId deliveryAddress deliveryInfo route subtotal deliveryFee finalAmount paymentMethod createdAt deliveredAt"
    );
    if (typeof query.populate === "function") {
      query = query.populate("riderId", "_id name phone vehicleType");
    }
    if (typeof query.sort === "function") {
      query = query.sort({ deliveredAt: -1 });
    }
    const pendingLedgerOrders = await query.limit(limit);

    let reconciledCount = 0;
    for (const staleOrder of pendingLedgerOrders || []) {
      if (!staleOrder.riderId) continue;
      const syncResult = await logisticsSvc
        .processOrderDeliveryPayout(staleOrder, staleOrder.riderId)
        .catch(() => null);
      if (syncResult && syncResult.source === "zewito-logistics-service") {
        const isCod = ["cod", "cash_on_delivery", "cash"].includes(
          String(staleOrder.paymentMethod || "").toLowerCase()
        );
        await OrderModel.updateOne(
          { _id: staleOrder._id },
          {
            $set: {
              "deliveryInfo.payoutSource": syncResult.source,
              "deliveryInfo.riderEarnings": syncResult.totalPayout,
              ...(isCod
                ? {
                    "deliveryInfo.codLedgerSynced":
                      syncResult.codLedgerSynced !== undefined
                        ? Boolean(syncResult.codLedgerSynced)
                        : true,
                  }
                : {}),
            },
          }
        ).catch(() => {});
        reconciledCount += 1;
      }
    }

    return { skipped: false, reconciledCount };
  } finally {
    reconcileInFlight = false;
  }
}

function startOrderLifecycleScheduler(io = null, intervalMs = 60000) {
  if (schedulerTimer) return schedulerTimer;

  const runSweep = () =>
    Promise.all([
      sweepOrderLifecycle({ io }).catch((err) =>
        console.warn("[OrderLifecycle] Scheduled sweep warning:", err.message)
      ),
      reconcilePendingCodLedgerOrders().catch((err) =>
        console.warn("[OrderLifecycle] COD ledger reconciliation warning:", err.message)
      ),
    ]);

  runSweep();
  schedulerTimer = setInterval(runSweep, intervalMs);
  if (typeof schedulerTimer.unref === "function") {
    schedulerTimer.unref();
  }
  return schedulerTimer;
}

function stopOrderLifecycleScheduler() {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

module.exports = {
  PENDING_REMINDER_MINUTES,
  PENDING_AUTO_CANCEL_MINUTES,
  PREP_OVERDUE_GRACE_MINUTES,
  buildPrepOverdueCondition,
  sweepOrderLifecycle,
  reconcilePendingCodLedgerOrders,
  startOrderLifecycleScheduler,
  stopOrderLifecycleScheduler,
};
