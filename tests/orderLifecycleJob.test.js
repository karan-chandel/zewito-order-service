const { test } = require("node:test");
const assert = require("node:assert/strict");
const { enrichOrderTiming } = require("../src/services/orderPricingService");
const {
  buildPrepOverdueCondition,
  sweepOrderLifecycle,
} = require("../src/services/orderLifecycleJob");

test("enrichOrderTiming flags overdue preparing orders accurately and leaves ready/delivered alone", () => {
  const now = new Date("2026-12-19T12:00:00.000Z");

  const overduePreparing = enrichOrderTiming(
    {
      status: "preparing",
      estimatedDeliveryMinutes: 30,
      orderConfirmedAt: "2026-12-19T11:15:00.000Z",
      estimatedDelivery: "2026-12-19T11:45:00.000Z",
    },
    now
  );
  assert.equal(overduePreparing.isPrepOverdue, true);
  assert.equal(overduePreparing.prepOverdueMinutes, 15);

  const onTimePreparing = enrichOrderTiming(
    {
      status: "preparing",
      estimatedDeliveryMinutes: 30,
      orderConfirmedAt: "2026-12-19T11:45:00.000Z",
      estimatedDelivery: "2026-12-19T12:15:00.000Z",
    },
    now
  );
  assert.equal(onTimePreparing.isPrepOverdue, false);
  assert.equal(onTimePreparing.prepOverdueMinutes, 0);

  const pastReady = enrichOrderTiming(
    {
      status: "ready_for_pickup",
      estimatedDeliveryMinutes: 30,
      estimatedDelivery: "2026-12-19T11:30:00.000Z",
    },
    now
  );
  assert.equal(pastReady.isPrepOverdue, false);
  assert.equal(pastReady.prepOverdueMinutes, 0);
});

test("buildPrepOverdueCondition preserves nested $and fallback filters without key collisions", () => {
  const condition = buildPrepOverdueCondition(new Date(1000), new Date(500));
  assert.equal(Array.isArray(condition.$or), true);
  assert.equal(condition.$or.length, 2);
  assert.equal(Array.isArray(condition.$or[1].$and), true);
  assert.equal(condition.$or[1].$and.length, 2);
});

test("sweepOrderLifecycle reminds pending, auto-cancels stale pending, and alerts overdue preparing without cancelling cooking orders", async () => {
  const now = new Date("2026-12-19T12:00:00.000Z");
  const emitted = [];
  const io = {
    to(room) {
      return {
        emit(event, payload) {
          emitted.push({ room, event, payload });
        },
      };
    },
  };

  const notifications = { user: [], restaurant: [], admin: [] };
  const releasedCoupons = [];

  const mockOrderDocs = {
    pendingRemind: {
      _id: "o1",
      orderId: "ORD1",
      status: "pending",
      restaurantId: "rest1",
      customerId: "cust1",
      createdAt: new Date("2026-12-19T11:53:00.000Z"),
    },
    stalePending: {
      _id: "o2",
      orderId: "ORD2",
      status: "pending",
      restaurantId: "rest1",
      customerId: "cust2",
      paymentStatus: "paid",
      appliedOfferId: "coup1",
      createdAt: new Date("2026-12-19T11:40:00.000Z"),
    },
    overduePreparing: {
      _id: "o3",
      orderId: "ORD3",
      status: "preparing",
      restaurantId: "rest2",
      customerId: "cust3",
      estimatedDeliveryMinutes: 30,
      orderConfirmedAt: new Date("2026-12-19T11:10:00.000Z"),
      estimatedDelivery: new Date("2026-12-19T11:40:00.000Z"),
      createdAt: new Date("2026-12-19T11:08:00.000Z"),
    },
  };

  let findCall = 0;
  const mockOrderModel = {
    find() {
      findCall += 1;
      const rows =
        findCall === 1
          ? [mockOrderDocs.pendingRemind]
          : findCall === 2
            ? [mockOrderDocs.stalePending]
            : [mockOrderDocs.overduePreparing];
      return {
        select() {
          return this;
        },
        limit: async () => rows,
      };
    },
    async findOneAndUpdate(filter, update) {
      if (filter._id === "o1") {
        return { ...mockOrderDocs.pendingRemind, ...update.$set };
      }
      if (filter._id === "o2") {
        return { ...mockOrderDocs.stalePending, status: "cancelled", ...update.$set };
      }
      if (filter._id === "o3") {
        return { ...mockOrderDocs.overduePreparing, ...update.$set };
      }
      return null;
    },
  };

  const result = await sweepOrderLifecycle({
    io,
    now,
    deps: {
      Order: mockOrderModel,
      Rider: { findByIdAndUpdate: async () => ({}) },
      riderClient: { syncRiderStats: async () => ({}) },
      releaseClaimedCoupon: async (id) => releasedCoupons.push(id),
      createNotification: async (n) => notifications.user.push(n),
      createRestaurantNotifications: async (rid, n) => notifications.restaurant.push({ rid, n }),
      createAdminNotifications: async (n) => notifications.admin.push(n),
    },
  });

  assert.deepEqual(result, {
    skipped: false,
    remindedCount: 1,
    autoCancelledCount: 1,
    overdueNotifiedCount: 1,
  });
  assert.deepEqual(releasedCoupons, ["coup1"]);
  assert.equal(notifications.user.length, 1);
  assert.equal(notifications.user[0].data.requiresRefundReview, true);
  assert.equal(notifications.restaurant.length, 3);
  assert.equal(notifications.admin.length, 2); // paid auto-cancel + prep overdue
  assert.ok(emitted.some((e) => e.event === "order:pending_reminder" && e.room === "restaurant_rest1"));
  assert.ok(emitted.some((e) => e.event === "order:auto_cancelled" && e.room === "user_cust2"));
  assert.ok(emitted.some((e) => e.event === "order:prep_overdue" && e.room === "restaurant_rest2"));
});
