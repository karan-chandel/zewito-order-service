const express = require('express');
const router = express.Router();
const riderController = require('../../controllers/riderController');
const { auth, requireRole } = require('../../middlewares/auth');

router.use(auth);

const riderRoles = requireRole(['rider', 'admin', 'super_admin']);
const allowStatusFallthrough = (req, res, next) => {
  const role = req.admin?.role || req.user?.role;
  const isDedicatedRiderMount = String(req.baseUrl || '').endsWith('/rider/orders');
  if (role === 'restaurant') {
    return next('router');
  }
  if (!isDedicatedRiderMount && (role === 'admin' || role === 'super_admin')) {
    return next('router');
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
  .put(allowStatusFallthrough, riderRoles, riderController.updateOrderStatusByRider)
  .patch(allowStatusFallthrough, riderRoles, riderController.updateOrderStatusByRider);

module.exports = router;
