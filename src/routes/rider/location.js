const express = require('express');
const router = express.Router();
const riderController = require('../../controllers/riderController');
const orderController = require('../../controllers/orderController');
const { auth, requireRole } = require('../../middlewares/auth');

router.use(auth);

const riderLocationRoles = requireRole(['rider', 'admin', 'super_admin']);

// Update general rider live GPS location
router.put('/', riderLocationRoles, riderController.updateRiderLocation);

// Update order-specific live delivery GPS coordinates
router.patch('/order/:orderId', riderLocationRoles, orderController.updateRiderLocation);

module.exports = router;
