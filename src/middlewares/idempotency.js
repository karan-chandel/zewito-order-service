const crypto = require("crypto");
const IdempotencyKey = require("../models/IdempotencyKey");
const Cart = require("../models/Cart");

/**
 * Enterprise Idempotency & In-Flight Distributed Lock Middleware (TSK-203)
 *
 * Prevents double-charging, race conditions, and duplicate order creation
 * when users double-tap "Place Order" or network lags during checkout.
 *
 * @param {Object} options
 * @param {number} options.ttlSeconds - Lifetime of the idempotency record (default: 120s)
 */
const idempotency = (options = {}) => {
  const ttlSeconds = options.ttlSeconds || 120;

  return async (req, res, next) => {
    // Only apply to state-changing methods (POST, PUT, PATCH)
    if (!["POST", "PUT", "PATCH"].includes(req.method)) {
      return next();
    }

    const userId = req.user?._id || req.user?.userId;
    if (!userId) {
      return next();
    }

    // 1. Resolve Idempotency Key
    let key =
      req.headers["x-idempotency-key"] ||
      req.headers["idempotency-key"] ||
      req.body?.idempotencyKey;

    let isFingerprintFallback = false;

    // 2. Smart Fingerprint Fallback for older clients that don't send X-Idempotency-Key
    if (!key) {
      isFingerprintFallback = true;
      const addr = req.body?.deliveryAddress;
      const addrCoords = addr && typeof addr === "object" ? addr.coordinates || addr : null;
      const bodyItems = Array.isArray(req.body?.items) ? req.body.items : [];
      let cartFingerprint = null;
      if (bodyItems.length === 0) {
        const currentCart = await Cart.findOne({ userId })
          .select("updatedAt totalAmount items.menuItemId items.quantity")
          .lean()
          .catch(() => null);
        if (currentCart) {
          cartFingerprint = {
            updatedAt: currentCart.updatedAt ? new Date(currentCart.updatedAt).getTime() : null,
            totalAmount: currentCart.totalAmount ?? null,
            count: Array.isArray(currentCart.items) ? currentCart.items.length : 0,
          };
        }
      }
      const normalizedPayload = {
        userId: userId.toString(),
        restaurantId: req.body?.restaurantId || "",
        couponCode: typeof req.body?.couponCode === "string" ? req.body.couponCode.trim().toUpperCase() : "",
        couponOptOut: Boolean(req.body?.couponOptOut),
        addressId: req.body?.addressId || req.body?.deliveryAddressId || (typeof addr === "string" ? addr : ""),
        deliveryAddressSignature:
          addr && typeof addr === "object"
            ? {
                line1: String(addr.addressLine1 || "").trim().toLowerCase(),
                lat: addrCoords?.lat ?? addrCoords?.latitude ?? null,
                lng: addrCoords?.lng ?? addrCoords?.longitude ?? null,
              }
            : null,
        items: bodyItems.map((i) => ({
          id: i.menuItemId || i.itemId,
          qty: i.quantity,
          price: i.price,
          variant: i.variant?.name || i.variantName || (typeof i.variant === "string" ? i.variant : ""),
          addons: Array.isArray(i.addonNames)
            ? [...i.addonNames].sort()
            : Array.isArray(i.addons)
              ? i.addons.map((a) => (typeof a === "string" ? a : a?.name || "")).filter(Boolean).sort()
              : [],
        })),
        cartFingerprint,
        paymentMethod: req.body?.paymentMethod || "",
      };

      // Hash deterministic payload
      key = "auto_" + crypto
        .createHash("sha256")
        .update(JSON.stringify(normalizedPayload))
        .digest("hex");
    }

    const expiresAt = new Date(Date.now() + ttlSeconds * 1000);

    try {
      // 3. Check for existing idempotency record
      const existing = await IdempotencyKey.findOne({ key, userId });

      if (existing) {
        // Case A: Request is currently in-flight (Lock active)
        if (existing.status === "processing") {
          return res.status(409).json({
            success: false,
            error: "A checkout request is currently being processed. Please wait a moment.",
            code: "CONCURRENT_CHECKOUT",
          });
        }

        // Case B: Request was already successfully completed (Idempotent Replay)
        if (existing.status === "completed" && existing.responseBody) {
          res.setHeader("X-Idempotent-Replay", "true");
          return res.status(existing.responseStatus || 200).json({
            ...existing.responseBody,
            isIdempotentReplay: true,
          });
        }
      }

      // 4. Acquire Lock atomically via insert
      let record;
      try {
        record = await IdempotencyKey.create({
          key,
          userId,
          endpoint: req.originalUrl,
          status: "processing",
          expiresAt,
        });
      } catch (insertErr) {
        // Duplicate key race condition caught by MongoDB unique index
        if (insertErr.code === 11000) {
          return res.status(409).json({
            success: false,
            error: "A checkout request is already processing for this action.",
            code: "CONCURRENT_CHECKOUT",
          });
        }
        throw insertErr;
      }

      // 5. Intercept res.json to capture response payload
      const originalJson = res.json.bind(res);

      res.json = function (body) {
        const statusCode = res.statusCode;

        if (statusCode >= 200 && statusCode < 300) {
          // Success: Mark completed and persist response snapshot
          IdempotencyKey.updateOne(
            { _id: record._id },
            {
              $set: {
                status: "completed",
                responseStatus: statusCode,
                responseBody: body,
              },
            }
          ).catch((err) =>
            console.warn("⚠️ [Idempotency] Failed to mark completed:", err.message)
          );
        } else {
          // Failure (e.g. 400 Bad Request): Delete lock so user can retry immediately
          IdempotencyKey.deleteOne({ _id: record._id }).catch((err) =>
            console.warn("⚠️ [Idempotency] Failed to release failed lock:", err.message)
          );
        }

        return originalJson(body);
      };

      next();
    } catch (err) {
      console.error("⚠️ [Idempotency] Middleware Error:", err);
      // Fail-open: Never block legitimate orders if idempotency table has transient error
      next();
    }
  };
};

module.exports = idempotency;
