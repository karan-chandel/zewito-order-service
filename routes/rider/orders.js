const express = require('express');
const router = express.Router();
const riderController = require('../../controllers/riderController');
const { auth, requireRole } = require('../../middlewares/auth');

router.use(auth);
router.use(requireRole(['rider', 'admin', 'super_admin']));

router.get('/available', riderController.getAvailableOrders);
router.route('/:orderId/accept')
  .put(riderController.acceptOrder)
  .post(riderController.acceptOrder);
router.post('/:orderId/pickup', riderController.pickupOrderWithOtp);
router.get('/accepted', riderController.getAcceptedOrders);
router.get('/current', riderController.getCurrentOrders);
router.route('/:orderId/status')
  .put(riderController.updateOrderStatusByRider)
  .patch(riderController.updateOrderStatusByRider);

module.exports = router;
