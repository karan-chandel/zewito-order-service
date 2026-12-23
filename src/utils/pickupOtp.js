const crypto = require("crypto");

/**
 * Generates a cryptographically random 4-digit pickup OTP (1000-9999).
 */
function generatePickupOtp() {
  return String(crypto.randomInt(1000, 10000));
}

/**
 * Ensures `order.deliveryInfo.pickupOtp` is populated (or regenerated when
 * `forceRegenerate` is true). Returns the active OTP string.
 */
function ensureOrderPickupOtp(order, forceRegenerate = false) {
  order.deliveryInfo = order.deliveryInfo || {};
  if (forceRegenerate || !order.deliveryInfo.pickupOtp) {
    order.deliveryInfo.pickupOtp = generatePickupOtp();
    order.deliveryInfo.pickupOtpGeneratedAt = new Date();
    order.deliveryInfo.pickupOtpVerified = false;
    order.deliveryInfo.pickupOtpVerifiedAt = null;
  }
  return order.deliveryInfo.pickupOtp;
}

/**
 * Constant-time string comparison for OTPs so timing attacks cannot leak digits.
 */
function verifyOtpConstantTime(expectedOtp, providedOtp) {
  const expected = String(expectedOtp || "").trim();
  const provided = String(providedOtp || "").trim();
  if (!expected || !provided || expected.length !== provided.length) {
    return false;
  }
  return crypto.timingSafeEqual(
    Buffer.from(expected, "utf8"),
    Buffer.from(provided, "utf8")
  );
}

/**
 * Strips `deliveryInfo.pickupOtp` from serialized order objects before returning
 * data to customers or riders (only restaurants should see the pickup OTP).
 */
function stripPickupOtp(orderObj) {
  if (!orderObj || typeof orderObj !== "object") return orderObj;
  if ("pickupOtp" in orderObj) {
    delete orderObj.pickupOtp;
  }
  if (orderObj.deliveryInfo && typeof orderObj.deliveryInfo === "object") {
    delete orderObj.deliveryInfo.pickupOtp;
  }
  return orderObj;
}

/**
 * Ensures `order.deliveryInfo.deliveryOtp` is populated (or regenerated when
 * `forceRegenerate` is true). Returns the active customer handover OTP string.
 */
function ensureOrderDeliveryOtp(order, forceRegenerate = false) {
  order.deliveryInfo = order.deliveryInfo || {};
  if (forceRegenerate || !order.deliveryInfo.deliveryOtp) {
    order.deliveryInfo.deliveryOtp = generatePickupOtp();
    order.deliveryInfo.deliveryOtpGeneratedAt = new Date();
    order.deliveryInfo.deliveryOtpVerified = false;
    order.deliveryInfo.deliveryOtpVerifiedAt = null;
  }
  return order.deliveryInfo.deliveryOtp;
}

/**
 * Strips `deliveryOtp` and `deliveryInfo.deliveryOtp` from serialized order objects
 * so riders, restaurants, and terminal-state responses do not expose the handover OTP.
 */
function stripDeliveryOtp(orderObj) {
  if (!orderObj || typeof orderObj !== "object") return orderObj;
  if ("deliveryOtp" in orderObj) {
    delete orderObj.deliveryOtp;
  }
  if (orderObj.deliveryInfo && typeof orderObj.deliveryInfo === "object") {
    delete orderObj.deliveryInfo.deliveryOtp;
  }
  return orderObj;
}

module.exports = {
  generatePickupOtp,
  ensureOrderPickupOtp,
  verifyOtpConstantTime,
  stripPickupOtp,
  ensureOrderDeliveryOtp,
  stripDeliveryOtp,
};
