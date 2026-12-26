const express = require("express");
const router = express.Router();
const orderController = require("../../controllers/orderController");
const { auth, requireRole } = require("../../middlewares/auth");

router.use(auth);

// Orders management for restaurants
router.get("/", requireRole(["restaurant"]), orderController.getMyOrders);
router.get("/my-orders", requireRole(["restaurant"]), orderController.getMyOrders);
router.get("/:orderId/pickup-otp", requireRole(["restaurant"]), orderController.getPickupOtp);
router.post("/:orderId/pickup-otp/regenerate", requireRole(["restaurant"]), orderController.regeneratePickupOtp);
router.get("/:orderId", requireRole(["restaurant"]), orderController.getOrderById);
router.route("/:orderId/status")
  .patch(requireRole(["restaurant", "admin", "super_admin"]), orderController.updateOrderStatus)
  .put(requireRole(["restaurant", "admin", "super_admin"]), orderController.updateOrderStatus);

router.route("/:orderId/assign-rider")
  .patch(requireRole(["restaurant"]), orderController.assignRider)
  .put(requireRole(["restaurant"]), orderController.assignRider);

module.exports = router;
