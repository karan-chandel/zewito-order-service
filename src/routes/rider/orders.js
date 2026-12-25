const express = require('express');
const router = express.Router();
const riderController = require('../../controllers/riderController');
const { auth, requireRole } = require('../../middlewares/auth');

router.use(auth);

const riderRoles = requireRole(['rider', 'admin', 'super_admin']);
const RIDER_TRANSITION_STATUSES = new Set([
  'picked_up',
  'out_for_delivery',
  'arrived_at_location',
  'delivered',
  'failed',
]);
const allowRestaurantStatusFallthrough = (req, res, next) => {
  const role = req.user?.role;
  if (role === 'restaurant') {
    return next('router');
  }
  if (role === 'admin' || role === 'super_admin') {
    const requestedStatus = String(req.body?.status || '').toLowerCase().trim();
    if (!requestedStatus || !RIDER_TRANSITION_STATUSES.has(requestedStatus)) {
      return next('router');
    }
  }
  return next();
};

router.get('/available', riderRoles, riderController.getAvailableOrders);
router.route('/:orderId/accept')
  .put(riderRoles, riderController.acceptOrder)
  .post(riderRoles, riderController.acceptOrder);
router.post('/:orderId/reject', riderRoles, riderController.rejectOrder);
router.post('/:orderId/pickup', riderRoles, riderController.pickupOrderWithOtp);
router.post('/:orderId/deliver', riderRoles, riderController.deliverOrderWithOtp);
router.get('/accepted', riderRoles, riderController.getAcceptedOrders);
router.get('/current', riderRoles, riderController.getCurrentOrders);
router.route('/:orderId/status')
  .put(allowRestaurantStatusFallthrough, riderRoles, riderController.updateOrderStatusByRider)
  .patch(allowRestaurantStatusFallthrough, riderRoles, riderController.updateOrderStatusByRider);

module.exports = router;
