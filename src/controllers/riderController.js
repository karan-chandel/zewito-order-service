const mongoose = require('mongoose');
const User = require('../models/User');
const Rider = require('../models/Rider');
const Order = require('../models/Order');
const { calculateDistance, calculateDeliveryEarnings } = require('../utils/deliveryUtils');
const { calculateHaversineKm } = require('../utils/deliveryFeePolicy');
const { releaseClaimedCoupon } = require('../services/orderPricingService');
const {
  generatePickupOtp,
  verifyOtpConstantTime,
  stripPickupOtp,
  ensureOrderDeliveryOtp,
  stripDeliveryOtp,
} = require('../utils/pickupOtp');

function stripRiderOrderOtps(orderObj) {
  return stripDeliveryOtp(stripPickupOtp(orderObj));
}

const OTP_MAX_ATTEMPTS = 5;
const OTP_LOCKOUT_MS = 5 * 60 * 1000;
const LOCATION_MAX_AGE_MS = 10 * 60 * 1000;
const otpFailureTracker = new Map();

function buildOrderRooms(order, extraRooms = []) {
  const rooms = [...extraRooms];
  if (order?.orderId) rooms.push(`order_${order.orderId}`);
  if (order?._id && String(order._id) !== String(order.orderId)) {
    rooms.push(`order_${order._id}`);
  }
  return [...new Set(rooms.filter(Boolean))];
}

function isFreshLocation(loc, maxAgeMs = LOCATION_MAX_AGE_MS) {
  if (!loc) return false;
  const lat = Number(loc.lat);
  const lng = Number(loc.lng);
  if (!isValidCoord(lat, lng)) return false;
  const rawTs = loc.updatedAt || loc.lastUpdated;
  if (!rawTs) return false;
  const ts = new Date(rawTs).getTime();
  return Number.isFinite(ts) && Date.now() - ts <= maxAgeMs;
}

function checkOtpLockout(orderId, otpType) {
  const key = `${otpType}:${String(orderId)}`;
  const entry = otpFailureTracker.get(key);
  if (!entry) return { locked: false };
  if (Date.now() > entry.expiresAt) {
    otpFailureTracker.delete(key);
    return { locked: false };
  }
  if (entry.count >= OTP_MAX_ATTEMPTS) {
    return { locked: true, retryAfterSec: Math.max(1, Math.ceil((entry.expiresAt - Date.now()) / 1000)) };
  }
  return { locked: false };
}

function recordOtpFailure(orderId, otpType) {
  const key = `${otpType}:${String(orderId)}`;
  const now = Date.now();
  const prev = otpFailureTracker.get(key);
  const nextCount = prev && now <= prev.expiresAt ? prev.count + 1 : 1;
  if (otpFailureTracker.size >= 5000) {
    for (const [k, v] of otpFailureTracker.entries()) {
      if (now > v.expiresAt) otpFailureTracker.delete(k);
    }
  }
  otpFailureTracker.set(key, { count: nextCount, expiresAt: now + OTP_LOCKOUT_MS });
  return Math.max(0, OTP_MAX_ATTEMPTS - nextCount);
}

function clearOtpFailures(orderId, otpType) {
  otpFailureTracker.delete(`${otpType}:${String(orderId)}`);
}
const logisticsClient = require('../utils/logisticsClient');
const riderClient = require('../utils/riderClient');
const { uploadBufferToCloudinary } = require('../middlewares/upload');
const {
  normalizeAccuracyMeters,
  deriveGpsConfidence,
  getCachedOrderTracking,
  getCachedRiderPosition,
  recordRiderLocation,
  shouldPersistToDb,
} = require('../utils/redisTracking');
const path = require('path');
const fs = require('fs');

const getDispatchableOrderStatuses = () =>
  process.env.ENABLE_EARLY_RIDER_DISPATCH === 'false'
    ? ['ready_for_pickup']
    : ['confirmed', 'preparing', 'ready_for_pickup'];

const ACTIVE_RIDER_ORDER_STATUSES = [
  'confirmed',
  'preparing',
  'ready_for_pickup',
  'assigned_to_rider',
  'picked_up',
  'out_for_delivery',
  'arrived_at_location',
];

// Helper to query order by either custom orderId string or Mongo _id
const getOrderQuery = (id) => ({
  $or: [
    { orderId: id },
    ...(mongoose.Types.ObjectId.isValid(String(id || '')) ? [{ _id: id }] : [])
  ]
});

const isValidCoord = (lat, lng) =>
  typeof lat === 'number' &&
  typeof lng === 'number' &&
  Number.isFinite(lat) &&
  Number.isFinite(lng) &&
  !(lat === 0 && lng === 0) &&
  Math.abs(lat) <= 90 &&
  Math.abs(lng) <= 180;

/**
 * Resolves valid restaurant & customer coordinates across route snapshot,
 * restaurantId.coordinates, restaurantId.address.geolocation, and deliveryAddress.
 */
function computeOrderDistanceAndEarnings(order) {
  const restLat = Number(
    order?.restaurantId?.coordinates?.lat ??
      order?.restaurantId?.address?.geolocation?.latitude ??
      order?.route?.restaurantLocation?.lat
  );
  const restLng = Number(
    order?.restaurantId?.coordinates?.lng ??
      order?.restaurantId?.address?.geolocation?.longitude ??
      order?.route?.restaurantLocation?.lng
  );

  const custLat = Number(
    order?.deliveryAddress?.coordinates?.lat ??
      order?.route?.customerLocation?.lat
  );
  const custLng = Number(
    order?.deliveryAddress?.coordinates?.lng ??
      order?.route?.customerLocation?.lng
  );

  let deliveryDistance = 0;
  if (isValidCoord(restLat, restLng) && isValidCoord(custLat, custLng)) {
    deliveryDistance = calculateDistance(restLat, restLng, custLat, custLng);
  }

  const roundedDistance = Math.round(deliveryDistance * 100) / 100;
  const estimatedEarnings = calculateDeliveryEarnings(roundedDistance, order?.finalAmount);
  return { deliveryDistance: roundedDistance, estimatedEarnings };
}

// Helper to emit socket events safely
function emitSocket(io, rooms = [], event, data) {
  try {
    if (!io) return;
    rooms.forEach(room => {
      if (room) io.to(room).emit(event, data);
    });
  } catch (err) {
    console.warn(`Socket emit error [${event}]:`, err.message);
  }
}

// ✅ Get rider profile
exports.getRiderProfile = async (req, res, next) => {
  try {
    const rider = await Rider.findOne({ _id: req.user._id });
    if (!rider) {
      return res.status(404).json({
        success: false,
        message: 'Rider not found'
      });
    }

    res.json({
      success: true,
      data: rider
    });
  } catch (error) {
    next(error);
  }
};

// ✅ Get rider account / KYC status
exports.getRiderStatus = async (req, res, next) => {
  try {
    const rider = await Rider.findOne({ _id: req.user._id }).lean();
    if (!rider) {
      return res.status(404).json({
        success: false,
        message: 'Rider not found'
      });
    }

    res.json({
      success: true,
      data: {
        riderId: rider._id,
        isVerified: Boolean(rider.isVerified),
        verificationStatus: rider.verificationStatus || (rider.isVerified ? 'approved' : 'incomplete'),
        isProfileComplete: Boolean(rider.isProfileComplete || (rider.vehicleNo && rider.licenseNumber)),
        rejectionReason: rider.rejectionReason || null,
        isActive: rider.isActive !== false,
        isOnline: Boolean(rider.isOnline),
        isAvailable: Boolean(rider.isAvailable),
        currentOrder: rider.currentOrder || null
      }
    });
  } catch (error) {
    next(error);
  }
};

// ✅ Complete Registration + Profile Update
exports.updateRiderProfile = async (req, res, next) => {
  try {
    const userId = req.user._id;
    const user = await User.findById(userId);

    if (!user) {
      if (req.files?.licensePhoto?.[0]?.path && fs.existsSync(req.files.licensePhoto[0].path)) {
        fs.unlinkSync(req.files.licensePhoto[0].path);
      }
      if (req.files?.vehiclePhoto?.[0]?.path && fs.existsSync(req.files.vehiclePhoto[0].path)) {
        fs.unlinkSync(req.files.vehiclePhoto[0].path);
      }

      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    if (user.role !== 'rider') {
      if (req.files?.licensePhoto?.[0]?.path && fs.existsSync(req.files.licensePhoto[0].path)) {
        fs.unlinkSync(req.files.licensePhoto[0].path);
      }
      if (req.files?.vehiclePhoto?.[0]?.path && fs.existsSync(req.files.vehiclePhoto[0].path)) {
        fs.unlinkSync(req.files.vehiclePhoto[0].path);
      }

      return res.status(403).json({
        success: false,
        message: 'This API is only for riders'
      });
    }

    let rider = await Rider.findById(userId);

    // CASE 1: NEW REGISTRATION (rider doesn't exist)
    if (!rider) {
      const {
        name, email, vehicleType, vehicleNo, licenseNumber,
        bankAccountNumber, bankIFSC, aadharNumber
      } = req.body;

      if (!name || !vehicleType || !vehicleNo || !licenseNumber) {
        if (req.files?.licensePhoto?.[0]?.path && fs.existsSync(req.files.licensePhoto[0].path)) {
          fs.unlinkSync(req.files.licensePhoto[0].path);
        }
        if (req.files?.vehiclePhoto?.[0]?.path && fs.existsSync(req.files.vehiclePhoto[0].path)) {
          fs.unlinkSync(req.files.vehiclePhoto[0].path);
        }

        return res.status(400).json({
          success: false,
          message: 'Name, vehicle type, vehicle number, and license number are required for registration'
        });
      }

      const userUpdate = {};
      if (name) userUpdate.name = name;
      if (email) userUpdate.email = email;

      if (Object.keys(userUpdate).length > 0) {
        await User.findByIdAndUpdate(userId, userUpdate);
      }

      const riderData = {
        _id: userId,
        phone: user.phone,
        name: name,
        email: email || user.email || null,
        role: 'rider',
        isVerified: false,
        vehicleType: vehicleType,
        vehicleNo: vehicleNo,
        licenseNumber: licenseNumber,
        bankAccountNumber: bankAccountNumber || null,
        bankIFSC: bankIFSC || null,
        aadharNumber: aadharNumber || null,
        isOnline: false,
        isAvailable: false,
        currentLocation: null,
        totalDeliveries: 0,
        completedDeliveries: 0,
        cancelledDeliveries: 0,
        earnings: { total: 0, weekly: 0, monthly: 0 },
        rating: 0,
        totalRatings: 0,
        ratings: []
      };

      if (req.files?.licensePhoto?.[0]) {
        const file = req.files.licensePhoto[0];
        if (file.buffer) {
          try {
            const uploadRes = await uploadBufferToCloudinary(file.buffer, "Zewito/riders/license");
            riderData.licensePhoto = uploadRes.secure_url;
          } catch (err) {
            console.error("License photo upload error:", err);
          }
        } else if (file.filename) {
          riderData.licensePhoto = `/uploads/riders/${file.filename}`;
        }
      }

      if (req.files?.vehiclePhoto?.[0]) {
        const file = req.files.vehiclePhoto[0];
        if (file.buffer) {
          try {
            const uploadRes = await uploadBufferToCloudinary(file.buffer, "Zewito/riders/vehicle");
            riderData.vehiclePhoto = uploadRes.secure_url;
          } catch (err) {
            console.error("Vehicle photo upload error:", err);
          }
        } else if (file.filename) {
          riderData.vehiclePhoto = `/uploads/riders/${file.filename}`;
        }
      }

      rider = await Rider.create(riderData);

      return res.status(201).json({
        success: true,
        message: 'Rider registration completed. Waiting for admin approval.',
        data: {
          riderId: rider._id,
          name: rider.name,
          phone: rider.phone,
          email: rider.email,
          vehicleType: rider.vehicleType,
          vehicleNo: rider.vehicleNo,
          licenseNumber: rider.licenseNumber,
          hasLicensePhoto: !!rider.licensePhoto,
          hasVehiclePhoto: !!rider.vehiclePhoto,
          verificationStatus: 'pending',
          isNewRegistration: true
        }
      });
    }
    // CASE 2: PROFILE UPDATE (rider already exists)
    else {
      const {
        name, email, vehicleType, vehicleNo, licenseNumber,
        bankAccountNumber, bankIFSC, aadharNumber
      } = req.body;

      const userUpdate = {};
      if (name !== undefined && name !== '') userUpdate.name = name;
      if (email !== undefined && email !== '') userUpdate.email = email;

      if (Object.keys(userUpdate).length > 0) {
        await User.findByIdAndUpdate(userId, userUpdate);
      }

      const riderUpdate = {};
      if (name !== undefined && name !== '') riderUpdate.name = name;
      if (email !== undefined && email !== '') riderUpdate.email = email;
      if (vehicleType !== undefined && vehicleType !== '') riderUpdate.vehicleType = vehicleType;
      if (vehicleNo !== undefined && vehicleNo !== '') riderUpdate.vehicleNo = vehicleNo;
      if (licenseNumber !== undefined && licenseNumber !== '') riderUpdate.licenseNumber = licenseNumber;
      if (bankAccountNumber !== undefined && bankAccountNumber !== '') riderUpdate.bankAccountNumber = bankAccountNumber;
      if (bankIFSC !== undefined && bankIFSC !== '') riderUpdate.bankIFSC = bankIFSC;
      if (aadharNumber !== undefined && aadharNumber !== '') riderUpdate.aadharNumber = aadharNumber;

      if (req.files?.licensePhoto?.[0]) {
        const file = req.files.licensePhoto[0];
        if (file.buffer) {
          try {
            const uploadRes = await uploadBufferToCloudinary(file.buffer, "Zewito/riders/license");
            riderUpdate.licensePhoto = uploadRes.secure_url;
          } catch (err) {
            console.error("License photo update upload error:", err);
          }
        } else if (file.filename) {
          riderUpdate.licensePhoto = `/uploads/riders/${file.filename}`;
        }
      }

      if (req.files?.vehiclePhoto?.[0]) {
        const file = req.files.vehiclePhoto[0];
        if (file.buffer) {
          try {
            const uploadRes = await uploadBufferToCloudinary(file.buffer, "Zewito/riders/vehicle");
            riderUpdate.vehiclePhoto = uploadRes.secure_url;
          } catch (err) {
            console.error("Vehicle photo update upload error:", err);
          }
        } else if (file.filename) {
          riderUpdate.vehiclePhoto = `/uploads/riders/${file.filename}`;
        }
      }

      if (Object.keys(riderUpdate).length === 0 && !req.files) {
        return res.status(400).json({
          success: false,
          message: 'No fields to update'
        });
      }

      rider = await Rider.findByIdAndUpdate(
        userId,
        { $set: riderUpdate },
        { new: true, runValidators: true }
      );

      const updatedRider = await Rider.findById(userId);

      return res.status(200).json({
        success: true,
        message: 'Profile updated successfully',
        data: {
          rider: {
            _id: updatedRider._id,
            name: updatedRider.name,
            phone: updatedRider.phone,
            email: updatedRider.email,
            vehicleType: updatedRider.vehicleType,
            vehicleNo: updatedRider.vehicleNo,
            licenseNumber: updatedRider.licenseNumber,
            bankAccountNumber: updatedRider.bankAccountNumber,
            bankIFSC: updatedRider.bankIFSC,
            aadharNumber: updatedRider.aadharNumber,
            licensePhoto: updatedRider.licensePhoto,
            vehiclePhoto: updatedRider.vehiclePhoto,
            isOnline: updatedRider.isOnline,
            isAvailable: updatedRider.isAvailable,
            isVerified: updatedRider.isVerified,
            totalDeliveries: updatedRider.totalDeliveries,
            completedDeliveries: updatedRider.completedDeliveries,
            earnings: updatedRider.earnings
          },
          isNewRegistration: false
        }
      });
    }
  } catch (err) {
    if (req.files?.licensePhoto?.[0]) {
      try { fs.unlinkSync(req.files.licensePhoto[0].path); } catch (e) {}
    }
    if (req.files?.vehiclePhoto?.[0]) {
      try { fs.unlinkSync(req.files.vehiclePhoto[0].path); } catch (e) {}
    }
    next(err);
  }
};

// ✅ Update Rider Availability
exports.updateRiderAvailability = async (req, res, next) => {
  try {
    const { isOnline, isAvailable } = req.body;

    const rider = await Rider.findById(req.user._id);
    if (!rider) {
      return res.status(404).json({
        success: false,
        message: 'Rider not found'
      });
    }

    if (!rider.isVerified && rider.verificationStatus !== 'approved') {
      return res.status(403).json({
        success: false,
        code: 'KYC_NOT_APPROVED',
        error: 'Your rider account is pending verification. Please contact admin.',
        verificationStatus: rider.verificationStatus || 'incomplete'
      });
    }

    const goingOfflineOrUnavailable = isOnline === false || isAvailable === false;
    if (goingOfflineOrUnavailable) {
      const activeOrder = await Order.findOne({
        riderId: rider._id,
        status: { $in: ACTIVE_RIDER_ORDER_STATUSES }
      }).select('_id orderId').lean();

      if (activeOrder) {
        return res.status(409).json({
          success: false,
          code: 'ACTIVE_ORDER_IN_PROGRESS',
          error: 'Cannot go offline or mark unavailable while an active order is in progress',
          message: 'Complete your current active order before going offline',
          currentOrder: activeOrder._id
        });
      }

      if (rider.currentOrder) {
        rider.currentOrder = null;
      }
    }

    if (isOnline !== undefined) rider.isOnline = isOnline;
    if (isAvailable !== undefined) rider.isAvailable = isAvailable;
    if (isOnline === false && isAvailable === undefined) rider.isAvailable = false;

    await rider.save();

    const io = req.app.get('io');
    if (io) {
      io.to('admin_dashboard_room').emit('rider_availability_updated', {
        riderId: rider._id,
        riderName: rider.name,
        isOnline: rider.isOnline,
        isAvailable: rider.isAvailable,
        timestamp: new Date()
      });
    }

    res.json({
      success: true,
      message: 'Availability updated successfully',
      data: {
        isOnline: rider.isOnline,
        isAvailable: rider.isAvailable
      }
    });
  } catch (error) {
    next(error);
  }
};

// ✅ Update Rider Location
exports.updateRiderLocation = async (req, res, next) => {
  try {
    const { lat, lng, address, accuracy, accuracyMeters: rawAccuracyMeters } = req.body;

    if (lat === undefined || lng === undefined) {
      return res.status(400).json({
        success: false,
        message: 'Latitude and longitude are required'
      });
    }

    const numericLat = parseFloat(lat);
    const numericLng = parseFloat(lng);
    if (
      !Number.isFinite(numericLat) ||
      !Number.isFinite(numericLng) ||
      numericLat < -90 ||
      numericLat > 90 ||
      numericLng < -180 ||
      numericLng > 180
    ) {
      return res.status(400).json({
        success: false,
        message: 'Invalid latitude or longitude coordinates'
      });
    }
    const riderId = req.user._id;
    const accuracyMeters = normalizeAccuracyMeters(
      rawAccuracyMeters !== undefined ? rawAccuracyMeters : accuracy
    );
    const locationConfidence = deriveGpsConfidence(accuracyMeters);

    // 1. Fast Redis Geospatial index update (< 1ms)
    recordRiderLocation({
      riderId,
      lat: numericLat,
      lng: numericLng,
      address,
      riderName: req.user.name || 'Delivery Partner',
      accuracyMeters,
      locationConfidence,
    }).catch(() => {});

    // 2. Fetch rider & order for socket broadcast
    const rider = await Rider.findById(riderId);
    if (!rider) {
      return res.status(404).json({
        success: false,
        message: 'Rider not found'
      });
    }

    const effectiveAddress = address || rider.currentLocation?.address || '';

    // 3. Write-behind throttling to MongoDB (at most once per 15s)
    if (shouldPersistToDb(riderId, 15000)) {
      rider.currentLocation = {
        lat: numericLat,
        lng: numericLng,
        address: effectiveAddress,
        accuracyMeters,
        locationConfidence,
        lastUpdated: new Date()
      };
      await rider.save().catch(err => console.warn('⚠️ [Rider DB Write-Behind]', err.message));
    }

    // 4. Emit real-time tracking events & sync order tracking caches
    const io = req.app.get('io');
    if (io) {
      io.to(`rider_${rider._id}`).emit('rider_location_updated', {
        riderId: rider._id,
        location: { lat: numericLat, lng: numericLng },
        address: effectiveAddress,
        accuracyMeters,
        locationConfidence,
        timestamp: new Date()
      });
    }

    let activeOrder = null;
    if (rider.currentOrder) {
      activeOrder = await Order.findById(rider.currentOrder);
      if (activeOrder) {
        if (io) {
          const trackingPayload = {
            orderId: activeOrder.orderId,
            riderId: rider._id,
            riderName: rider.name,
            lat: numericLat,
            lng: numericLng,
            location: { lat: numericLat, lng: numericLng },
            currentLocation: {
              lat: numericLat,
              lng: numericLng,
              address: effectiveAddress,
              accuracyMeters,
              locationConfidence,
            },
            address: effectiveAddress,
            accuracyMeters,
            locationConfidence,
            timestamp: new Date()
          };

          const orderRooms = buildOrderRooms(activeOrder);
          emitSocket(io, orderRooms, 'rider_location_changed', trackingPayload);
          emitSocket(io, orderRooms, 'rider_location_update', trackingPayload);
        }

        // Cache order tracking in Redis & Logistics tracking service
        recordRiderLocation({
          riderId,
          lat: numericLat,
          lng: numericLng,
          address: effectiveAddress,
          orderId: activeOrder.orderId,
          riderName: rider.name,
          accuracyMeters,
          locationConfidence,
        }).catch(() => {});
      }
    }

    logisticsClient.forwardGeoping({
      riderId,
      lat: numericLat,
      lng: numericLng,
      address: effectiveAddress,
      orderId: activeOrder?.orderId,
      riderName: rider.name,
      status: rider.isAvailable ? 'available' : rider.isOnline ? 'online' : 'offline',
      accuracyMeters,
      locationConfidence,
    }).catch(() => {});

    res.json({
      success: true,
      message: 'Location updated successfully'
    });
  } catch (error) {
    next(error);
  }
};

// ✅ Get Available Orders for Rider
exports.getAvailableOrders = async (req, res, next) => {
  try {
    const rider = await riderClient.getRiderById(req.user._id, req.user.phone);
    if (!rider || !rider.isOnline || !rider.isAvailable) {
      return res.status(400).json({
        success: false,
        message: 'Rider is not available for orders',
        details: {
          riderFound: Boolean(rider),
          isOnline: Boolean(rider?.isOnline),
          isAvailable: Boolean(rider?.isAvailable),
        },
      });
    }

    const dispatchableStatuses = getDispatchableOrderStatuses();
    const availableOrders = await Order.find({
      status: { $in: dispatchableStatuses },
      $or: [{ riderId: { $exists: false } }, { riderId: null }],
      rejectedByRiders: { $ne: rider._id },
    })
      .populate('restaurantId', 'name address coordinates')
      .populate('customerId', 'name phone')
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    const ordersWithDistance = availableOrders.map(order => {
      const { deliveryDistance, estimatedEarnings } = computeOrderDistanceAndEarnings(order);

      return {
        ...order,
        kitchenStatus: order.status,
        canPickupNow: order.status === 'ready_for_pickup',
        deliveryDistance,
        estimatedEarnings
      };
    });

    ordersWithDistance.sort((a, b) => {
      if (a.deliveryDistance !== b.deliveryDistance) {
        return a.deliveryDistance - b.deliveryDistance;
      }
      return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
    });

    res.json({
      success: true,
      data: ordersWithDistance
    });
  } catch (error) {
    next(error);
  }
};

// ✅ Accept Order for Delivery
exports.acceptOrder = async (req, res, next) => {
  try {
    const rider = await riderClient.getRiderById(req.user._id, req.user.phone);
    if (!rider || !rider.isVerified || !rider.isOnline || !rider.isAvailable) {
      return res.status(400).json({
        success: false,
        message: 'Rider is not online, verified, and available'
      });
    }

    if (rider.currentOrder) {
      const hasRealActiveOrder = await Order.exists({
        riderId: rider._id,
        status: { $in: ACTIVE_RIDER_ORDER_STATUSES }
      });
      if (hasRealActiveOrder) {
        return res.status(409).json({
          success: false,
          message: 'Rider already has an active delivery order'
        });
      }
      // Heal stale currentOrder lock before accepting a new order
      rider.currentOrder = null;
      await Promise.all([
        Rider.findByIdAndUpdate(rider._id, { $set: { currentOrder: null } }).catch(() => {}),
        riderClient.syncRiderStats(rider._id, { currentOrder: null }).catch(() => {}),
      ]);
    }

    const orderQuery = {
      $or: [
        { orderId: req.params.orderId },
        ...(mongoose.Types.ObjectId.isValid(req.params.orderId) ? [{ _id: req.params.orderId }] : [])
      ]
    };

    const existingOrder = await Order.findOne(orderQuery)
      .select('+deliveryInfo.pickupOtp')
      .populate('restaurantId', 'name address coordinates')
      .populate('customerId', 'name phone');

    if (!existingOrder) {
      return res.status(404).json({
        success: false,
        message: 'Order not found'
      });
    }

    const dispatchableStatuses = getDispatchableOrderStatuses();
    if (!dispatchableStatuses.includes(existingOrder.status)) {
      return res.status(400).json({
        success: false,
        message: 'Order is not open for rider assignment'
      });
    }

    if (existingOrder.riderId) {
      return res.status(409).json({
        success: false,
        message: 'Order already assigned to another rider'
      });
    }

    const { deliveryDistance, estimatedEarnings } = computeOrderDistanceAndEarnings(existingOrder);
    const persistedDistance =
      deliveryDistance > 0
        ? deliveryDistance
        : Number(existingOrder.deliveryInfo?.distance) > 0
          ? Number(existingOrder.deliveryInfo.distance)
          : 0;
    const effectiveEarnings =
      persistedDistance > 0 && deliveryDistance <= 0
        ? calculateDeliveryEarnings(persistedDistance, existingOrder.finalAmount)
        : estimatedEarnings;
    const estimatedDeliveryTime = new Date(Date.now() + 30 * 60 * 1000);
    const pickupOtp = existingOrder.deliveryInfo?.pickupOtp || generatePickupOtp();
    const pickupOtpGeneratedAt = existingOrder.deliveryInfo?.pickupOtpGeneratedAt || new Date();

    // Atomic rider lock prevents simultaneous multi-order accept race
    let claimedRider = await Rider.findOneAndUpdate(
      {
        _id: rider._id,
        isAvailable: true,
        $or: [{ currentOrder: null }, { currentOrder: { $exists: false } }]
      },
      { $set: { isAvailable: false } },
      { new: true }
    );

    if (!claimedRider) {
      const existingLocalRider = await Rider.findById(rider._id).select('isAvailable currentOrder updatedAt').lean();
      const hasActiveOrder = await Order.exists({
        riderId: rider._id,
        status: { $in: ACTIVE_RIDER_ORDER_STATUSES }
      });

      if (hasActiveOrder) {
        return res.status(409).json({
          success: false,
          message: 'Rider already has an active delivery order'
        });
      }

      if (!existingLocalRider) {
        // Sync missing Rider shadow doc atomically so concurrent first-time accepts cannot race
        try {
          claimedRider = await Rider.findOneAndUpdate(
            { _id: rider._id, isAvailable: { $ne: false } },
            {
              $setOnInsert: {
                name: rider.name || `Rider_${String(rider.phone || '').slice(-4)}`,
                phone: rider.phone,
                email: rider.email || undefined,
                vehicleType: rider.vehicleType || 'bike',
                vehicleNo: rider.vehicleNo || 'NOT_SET',
                licenseNumber: rider.licenseNumber || 'NOT_SET',
                isVerified: Boolean(rider.isVerified),
                verificationStatus: rider.verificationStatus || 'approved',
                isOnline: Boolean(rider.isOnline),
                isActive: rider.isActive !== false,
                currentOrder: null,
              },
              $set: { isAvailable: false },
            },
            { upsert: true, new: true }
          );
        } catch (upsertErr) {
          if (upsertErr?.code === 11000) {
            claimedRider = null;
          } else {
            throw upsertErr;
          }
        }
      } else {
        // Heal only genuinely stale locks; block concurrent in-flight accept calls while currentOrder is null
        const staleCutoff = new Date(Date.now() - 15000);
        const hasStaleOrderRef = Boolean(existingLocalRider.currentOrder);
        const hasStaleLock =
          existingLocalRider.isAvailable === false &&
          !hasStaleOrderRef &&
          Boolean(existingLocalRider.updatedAt && new Date(existingLocalRider.updatedAt) < staleCutoff);
        if (hasStaleOrderRef || hasStaleLock) {
          claimedRider = await Rider.findOneAndUpdate(
            {
              _id: rider._id,
              isAvailable: existingLocalRider.isAvailable,
              currentOrder: existingLocalRider.currentOrder ?? null,
              ...(hasStaleOrderRef ? {} : { updatedAt: existingLocalRider.updatedAt }),
            },
            { $set: { isAvailable: false, currentOrder: null } },
            { new: true }
          );
        }
      }

      if (!claimedRider) {
        return res.status(409).json({
          success: false,
          message: 'Rider already has an active delivery order'
        });
      }
    }

    // Atomic conditional update prevents concurrent double-accept race conditions.
    // Keep kitchen preparing status (`confirmed` / `preparing`) until restaurant marks `ready_for_pickup`.
    const assignedAt = new Date();
    const isAlreadyReadyForPickup = existingOrder.status === 'ready_for_pickup';
    const nextOrderStatus = isAlreadyReadyForPickup ? 'assigned_to_rider' : existingOrder.status;
    const order = await Order.findOneAndUpdate(
      {
        _id: existingOrder._id,
        status: { $in: dispatchableStatuses },
        $or: [{ riderId: { $exists: false } }, { riderId: null }]
      },
      {
        $set: {
          riderId: rider._id,
          status: nextOrderStatus,
          'deliveryInfo.assignedAt': assignedAt,
          'deliveryInfo.estimatedDeliveryTime': estimatedDeliveryTime,
          'deliveryInfo.riderEarnings': effectiveEarnings,
          'deliveryInfo.distance': persistedDistance,
          'deliveryInfo.pickupOtp': pickupOtp,
          'deliveryInfo.pickupOtpGeneratedAt': pickupOtpGeneratedAt,
          'deliveryInfo.pickupOtpVerified': false,
          'deliveryInfo.pickupOtpVerifiedAt': null
        },
        $push: {
          statusHistory: {
            status: nextOrderStatus,
            timestamp: assignedAt,
            updatedBy: rider._id,
            ...(isAlreadyReadyForPickup ? {} : { note: 'Rider assigned while kitchen prepares order' }),
          }
        }
      },
      { new: true }
    )
      .populate('restaurantId', 'name coordinates')
      .populate('customerId', 'name phone');

    if (!order) {
      await Rider.findByIdAndUpdate(rider._id, {
        $set: { isAvailable: true, currentOrder: null }
      }).catch(() => {});
      return res.status(409).json({
        success: false,
        message: 'Order already assigned to another rider'
      });
    }

    await Promise.all([
      Rider.findByIdAndUpdate(rider._id, {
        $set: { isAvailable: false, currentOrder: order._id }
      }).catch(() => {}),
      riderClient.syncRiderStats(rider._id, {
        isAvailable: false,
        currentOrder: order._id
      })
    ]);

    const io = req.app.get('io');
    if (io) {
      const rooms = buildOrderRooms(order, [
        order.restaurantId?._id ? `restaurant_${order.restaurantId._id}` : null,
        order.customerId?._id ? `user_${order.customerId._id}` : null,
      ]);

      emitSocket(io, rooms, 'order_assigned_to_rider', {
        orderId: order.orderId,
        orderMongoId: order._id,
        rider: {
          id: rider._id,
          name: rider.name,
          phone: rider.phone,
          vehicleType: rider.vehicleType,
          vehicleNo: rider.vehicleNo
        },
        customerId: order.customerId?._id,
        restaurantId: order.restaurantId?._id,
        estimatedDeliveryTime: order.deliveryInfo.estimatedDeliveryTime,
        timestamp: new Date()
      });

      io.to('riders_room').emit('order_accepted', {
        orderId: order.orderId,
        acceptedBy: rider.name,
        timestamp: new Date()
      });

      if (order.restaurantId?._id && isAlreadyReadyForPickup) {
        io.to(`restaurant_${order.restaurantId._id}`).emit('order_pickup_otp_ready', {
          orderId: order.orderId,
          orderMongoId: order._id,
          pickupOtp,
          riderName: rider.name,
          timestamp: new Date()
        });
      }
    }

    const orderWithEarnings = stripRiderOrderOtps({
      ...order.toObject(),
      deliveryDistance: Math.round(persistedDistance * 100) / 100,
      estimatedEarnings: effectiveEarnings
    });

    res.json({
      success: true,
      message: 'Order accepted successfully',
      data: {
        order: orderWithEarnings,
        estimatedDeliveryTime: order.deliveryInfo.estimatedDeliveryTime
      }
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Resolves all candidate ObjectIds for the authenticated rider across Core DB and rider microservice.
 */
async function resolveCandidateRiderIds(req) {
  const resolvedRider = await riderClient.getRiderById(req.user._id, req.user.phone).catch(() => null);
  const candidateRiderIds = [...new Set(
    [req.user._id, resolvedRider?._id]
      .filter(Boolean)
      .map((id) => String(id))
      .filter((id) => mongoose.Types.ObjectId.isValid(id))
  )];
  return { resolvedRider, candidateRiderIds };
}

// ✅ Get Accepted/Ongoing Orders
exports.getAcceptedOrders = async (req, res, next) => {
  try {
    const { candidateRiderIds } = await resolveCandidateRiderIds(req);
    const acceptedOrders = candidateRiderIds.length > 0
      ? await Order.find({
          riderId: { $in: candidateRiderIds },
          status: { $in: ACTIVE_RIDER_ORDER_STATUSES }
        })
          .populate('restaurantId', 'name address')
          .populate('customerId', 'name phone')
          .sort({ createdAt: -1 })
      : [];

    const sanitizedAccepted = acceptedOrders.map((d) => stripRiderOrderOtps(d.toObject()));

    res.json({
      success: true,
      data: sanitizedAccepted
    });
  } catch (error) {
    next(error);
  }
};

// Shared helper for rider order transitions (`picked_up`, `out_for_delivery`, `arrived_at_location`, `delivered`, `failed`)
const RIDER_ALLOWED_FROM = {
  picked_up: ['ready_for_pickup', 'assigned_to_rider'],
  out_for_delivery: ['picked_up'],
  arrived_at_location: ['picked_up', 'out_for_delivery'],
  delivered: ['picked_up', 'out_for_delivery', 'arrived_at_location'],
  failed: ['confirmed', 'preparing', 'ready_for_pickup', 'assigned_to_rider', 'picked_up', 'out_for_delivery', 'arrived_at_location'],
};

/**
 * Validates that a rider marking `arrived_at_location` is within the drop-off geofence
 * when live rider and customer coordinates are available (bypassed cleanly if disabled).
 */
function evaluateArrivalGeofence({
  riderLat,
  riderLng,
  customerLat,
  customerLng,
  accuracyMeters = null,
  maxDistanceMeters,
} = {}) {
  if (process.env.ENABLE_ARRIVAL_GEOFENCE === 'false') {
    return { allowed: true, distanceMeters: null, maxAllowedMeters: null };
  }
  const configuredMax = Number(
    maxDistanceMeters !== undefined ? maxDistanceMeters : process.env.ARRIVAL_GEOFENCE_METERS || 200
  );
  if (!Number.isFinite(configuredMax) || configuredMax <= 0) {
    return { allowed: true, distanceMeters: null, maxAllowedMeters: null };
  }

  const rLat = Number(riderLat);
  const rLng = Number(riderLng);
  const cLat = Number(customerLat);
  const cLng = Number(customerLng);
  if (!isValidCoord(rLat, rLng) || !isValidCoord(cLat, cLng)) {
    return { allowed: true, distanceMeters: null, maxAllowedMeters: configuredMax };
  }

  const distanceKm = calculateHaversineKm(rLat, rLng, cLat, cLng);
  const distanceMeters = Math.round(distanceKm * 1000);
  if (distanceMeters > configuredMax) {
    const lowGpsHint =
      typeof accuracyMeters === 'number' && Number.isFinite(accuracyMeters) && accuracyMeters > 150
        ? ` Your GPS accuracy is currently ±${Math.round(accuracyMeters)}m; move outdoors for a better signal.`
        : '';
    return {
      allowed: false,
      reason: 'ARRIVAL_OUT_OF_GEOFENCE',
      distanceMeters,
      maxAllowedMeters: configuredMax,
      message: `You appear to be ${distanceMeters}m away from the customer drop-off pin. Move within ${configuredMax}m to mark Arrived.${lowGpsHint}`,
    };
  }

  return { allowed: true, distanceMeters, maxAllowedMeters: configuredMax };
}

async function applyRiderOrderTransition({ req, res, next, status, statusOverride, otp, note, lat, lng }) {
  const targetStatus = statusOverride || status;
  const effectiveNote = note !== undefined ? note : req.body?.note;
  const effectiveLat = lat !== undefined ? lat : req.body?.lat;
  const effectiveLng = lng !== undefined ? lng : req.body?.lng;
  const validStatuses = Object.keys(RIDER_ALLOWED_FROM);

  if (!validStatuses.includes(targetStatus)) {
    return res.status(400).json({
      success: false,
      message: 'Invalid status'
    });
  }

  const isAdmin = Boolean(req.admin || ['admin', 'super_admin'].includes(req.user?.role));
  let rider = null;
  if (!isAdmin) {
    rider = await riderClient.getRiderById(req.user._id, req.user.phone);
    if (!rider) {
      return res.status(404).json({
        success: false,
        message: 'Rider not found'
      });
    }
  }

  const orderQuery = {
    $or: [
      { orderId: req.params.orderId },
      ...(mongoose.Types.ObjectId.isValid(String(req.params.orderId || '')) ? [{ _id: req.params.orderId }] : [])
    ],
    ...(!isAdmin ? { riderId: rider._id } : {})
  };
  const existingOrder = await Order.findOne(orderQuery)
    .select('+deliveryInfo.pickupOtp +deliveryInfo.deliveryOtp')
    .populate('restaurantId', 'name')
    .populate('customerId', 'name');

  if (!existingOrder) {
    return res.status(404).json({
      success: false,
      message: 'Order not found'
    });
  }

  const allowedFromStatuses = RIDER_ALLOWED_FROM[targetStatus];
  if (!allowedFromStatuses.includes(existingOrder.status)) {
    const kitchenBusy =
      targetStatus === 'picked_up' && ['confirmed', 'preparing'].includes(existingOrder.status);
    return res.status(409).json({
      success: false,
      ...(kitchenBusy ? { reason: 'ORDER_STILL_PREPARING' } : {}),
      message: kitchenBusy
        ? 'Order is still being prepared by the restaurant. Wait until the restaurant marks it Ready for Pickup.'
        : `Cannot transition order from '${existingOrder.status}' to '${targetStatus}'`
    });
  }

  if (targetStatus === 'picked_up') {
    const rawPickupOtp = otp !== undefined ? otp : (req.body?.otp ?? req.body?.pickupOtp);
    const providedOtp = rawPickupOtp !== undefined && rawPickupOtp !== null ? String(rawPickupOtp).trim() : '';
    const expectedOtp = existingOrder.deliveryInfo?.pickupOtp;

    if (!expectedOtp) {
      return res.status(400).json({
        success: false,
        message: 'Pickup OTP has not been generated for this order yet. Ask the restaurant to mark the order ready for pickup.'
      });
    }

    if (!providedOtp) {
      return res.status(400).json({
        success: false,
        message: 'Pickup OTP from restaurant is required'
      });
    }

    const pickupLock = checkOtpLockout(existingOrder._id, 'pickup');
    if (pickupLock.locked) {
      return res.status(429).json({
        success: false,
        reason: 'OTP_ATTEMPTS_EXCEEDED',
        retryAfterSec: pickupLock.retryAfterSec,
        message: `Too many invalid Pickup OTP attempts. Try again in ${pickupLock.retryAfterSec}s or ask the restaurant to regenerate the OTP.`,
      });
    }

    if (!verifyOtpConstantTime(expectedOtp, providedOtp)) {
      const remainingAttempts = recordOtpFailure(existingOrder._id, 'pickup');
      return res.status(400).json({
        success: false,
        remainingAttempts,
        message: 'Invalid pickup OTP. Please verify with the restaurant.'
      });
    }
    clearOtpFailures(existingOrder._id, 'pickup');
  } else if (
    ['out_for_delivery', 'arrived_at_location', 'delivered'].includes(targetStatus) &&
    (existingOrder.deliveryInfo?.pickupOtp && !existingOrder.deliveryInfo?.pickupOtpVerified)
  ) {
    return res.status(400).json({
      success: false,
      message: 'Order must be picked up with restaurant pickup OTP verification first.'
    });
  }

  const shouldEnforceArrivalGeofence =
    !isAdmin &&
    (targetStatus === 'arrived_at_location' ||
      (targetStatus === 'delivered' && existingOrder.status !== 'arrived_at_location'));

  if (shouldEnforceArrivalGeofence) {
    const custLat =
      existingOrder.deliveryAddress?.coordinates?.lat ??
      existingOrder.deliveryAddress?.latitude ??
      existingOrder.route?.customerLocation?.lat;
    const custLng =
      existingOrder.deliveryAddress?.coordinates?.lng ??
      existingOrder.deliveryAddress?.longitude ??
      existingOrder.route?.customerLocation?.lng;

    let riderCheckLat = effectiveLat !== undefined ? Number(effectiveLat) : null;
    let riderCheckLng = effectiveLng !== undefined ? Number(effectiveLng) : null;
    let riderAccuracy = normalizeAccuracyMeters(req.body?.accuracyMeters ?? req.body?.accuracy);
    let sawStaleLocation = false;

    if (!isValidCoord(riderCheckLat, riderCheckLng)) {
      const [cachedOrderLoc, cachedRiderLoc] = await Promise.all([
        getCachedOrderTracking(existingOrder.orderId).catch(() => null),
        getCachedRiderPosition(String(rider._id)).catch(() => null),
      ]);
      const candidates = [cachedRiderLoc, cachedOrderLoc, existingOrder.riderLocation, rider.currentLocation];
      const fallbackLoc = candidates.find((loc) => isFreshLocation(loc)) || null;
      if (!fallbackLoc) {
        sawStaleLocation = candidates.some(
          (loc) => loc && isValidCoord(Number(loc.lat), Number(loc.lng))
        );
      } else {
        riderCheckLat = Number(fallbackLoc.lat);
        riderCheckLng = Number(fallbackLoc.lng);
        if (riderAccuracy === null && fallbackLoc.accuracyMeters !== undefined) {
          riderAccuracy = normalizeAccuracyMeters(fallbackLoc.accuracyMeters);
        }
      }
    }

    if (
      process.env.ENABLE_ARRIVAL_GEOFENCE !== 'false' &&
      isValidCoord(Number(custLat), Number(custLng)) &&
      !isValidCoord(riderCheckLat, riderCheckLng)
    ) {
      return res.status(400).json({
        success: false,
        reason: sawStaleLocation ? 'GPS_LOCATION_STALE' : 'ARRIVAL_LOCATION_REQUIRED',
        message: sawStaleLocation
          ? 'Your cached GPS location is older than 10 minutes. Enable GPS and retry near the customer drop-off.'
          : 'Live GPS coordinates are required to verify you are within the customer arrival geofence.',
      });
    }

    const geofenceCheck = evaluateArrivalGeofence({
      riderLat: riderCheckLat,
      riderLng: riderCheckLng,
      customerLat: custLat,
      customerLng: custLng,
      accuracyMeters: riderAccuracy,
    });
    if (!geofenceCheck.allowed) {
      return res.status(400).json({
        success: false,
        reason: geofenceCheck.reason,
        distanceMeters: geofenceCheck.distanceMeters,
        maxAllowedMeters: geofenceCheck.maxAllowedMeters,
        message: geofenceCheck.message,
      });
    }
  }

  if (
    targetStatus === 'delivered' &&
    !['cod', 'cash_on_delivery'].includes(existingOrder.paymentMethod) &&
    existingOrder.paymentStatus !== 'paid'
  ) {
    return res.status(400).json({
      success: false,
      message: 'Cannot mark as delivered. Online payment has not completed yet.'
    });
  }

  let deliveryOtpVerifiedNow = false;
  if (
    targetStatus === 'delivered' &&
    process.env.ENABLE_DELIVERY_OTP !== 'false' &&
    existingOrder.deliveryInfo?.deliveryOtp &&
    !isAdmin
  ) {
    const rawDeliveryOtp = req.body?.otp ?? req.body?.deliveryOtp ?? otp;
    const providedDeliveryOtp =
      rawDeliveryOtp !== undefined && rawDeliveryOtp !== null ? String(rawDeliveryOtp).trim() : '';

    if (!providedDeliveryOtp) {
      return res.status(400).json({
        success: false,
        message: 'Customer delivery OTP is required to complete delivery',
        reason: 'DELIVERY_OTP_REQUIRED',
      });
    }

    const deliveryLock = checkOtpLockout(existingOrder._id, 'delivery');
    if (deliveryLock.locked) {
      return res.status(429).json({
        success: false,
        reason: 'OTP_ATTEMPTS_EXCEEDED',
        retryAfterSec: deliveryLock.retryAfterSec,
        message: `Too many invalid Delivery OTP attempts. Try again in ${deliveryLock.retryAfterSec}s.`,
      });
    }

    if (!verifyOtpConstantTime(existingOrder.deliveryInfo.deliveryOtp, providedDeliveryOtp)) {
      const remainingAttempts = recordOtpFailure(existingOrder._id, 'delivery');
      return res.status(400).json({
        success: false,
        remainingAttempts,
        message: 'Invalid customer delivery OTP. Please ask the customer for the 4-digit delivery code.',
        reason: 'INVALID_DELIVERY_OTP',
      });
    }
    clearOtpFailures(existingOrder._id, 'delivery');
    deliveryOtpVerifiedNow = true;
  }

  const previousStatus = existingOrder.status;
  const now = new Date();
  const resolvedNote =
    targetStatus === 'delivered' && isAdmin
      ? (effectiveNote || 'Admin delivery override')
      : effectiveNote;
  const actorId = isAdmin
    ? (req.admin?._id || req.user?._id || req.tokenUserId || existingOrder.riderId)
    : rider._id;
  const statusHistoryEntry = {
    status: targetStatus,
    updatedBy: actorId,
    note: resolvedNote,
    timestamp: now,
    ...(effectiveLat !== undefined &&
    effectiveLng !== undefined &&
    Number.isFinite(Number(effectiveLat)) &&
    Number.isFinite(Number(effectiveLng))
      ? { location: { lat: Number(effectiveLat), lng: Number(effectiveLng) } }
      : {})
  };

  let generatedDeliveryOtp = null;
  let generatedDeliveryOtpAt = null;
  const setUpdate = { status: targetStatus };

  if (targetStatus === 'picked_up') {
    const hadDeliveryOtp = Boolean(existingOrder.deliveryInfo?.deliveryOtp);
    const deliveryOtpValue = ensureOrderDeliveryOtp(existingOrder);
    setUpdate['deliveryInfo.pickedUpAt'] = now;
    setUpdate['deliveryInfo.pickupOtpVerified'] = true;
    setUpdate['deliveryInfo.pickupOtpVerifiedAt'] = now;
    setUpdate['deliveryInfo.deliveryOtp'] = existingOrder.deliveryInfo.deliveryOtp;
    setUpdate['deliveryInfo.deliveryOtpGeneratedAt'] = existingOrder.deliveryInfo.deliveryOtpGeneratedAt;
    setUpdate['deliveryInfo.deliveryOtpVerified'] = false;
    setUpdate['deliveryInfo.deliveryOtpVerifiedAt'] = null;
    if (!hadDeliveryOtp) {
      generatedDeliveryOtp = deliveryOtpValue;
      generatedDeliveryOtpAt = existingOrder.deliveryInfo.deliveryOtpGeneratedAt;
    }
  } else if (
    ['out_for_delivery', 'arrived_at_location'].includes(targetStatus) &&
    !existingOrder.deliveryInfo?.deliveryOtp
  ) {
    const deliveryOtpValue = ensureOrderDeliveryOtp(existingOrder);
    setUpdate['deliveryInfo.deliveryOtp'] = existingOrder.deliveryInfo.deliveryOtp;
    setUpdate['deliveryInfo.deliveryOtpGeneratedAt'] = existingOrder.deliveryInfo.deliveryOtpGeneratedAt;
    setUpdate['deliveryInfo.deliveryOtpVerified'] = false;
    setUpdate['deliveryInfo.deliveryOtpVerifiedAt'] = null;
    generatedDeliveryOtp = deliveryOtpValue;
    generatedDeliveryOtpAt = existingOrder.deliveryInfo.deliveryOtpGeneratedAt;
  } else if (targetStatus === 'delivered') {
    setUpdate.deliveredAt = now;
    setUpdate['deliveryInfo.deliveredAt'] = now;
    setUpdate['deliveryInfo.actualDeliveryTime'] = now;
    if (deliveryOtpVerifiedNow) {
      setUpdate['deliveryInfo.deliveryOtpVerified'] = true;
      setUpdate['deliveryInfo.deliveryOtpVerifiedAt'] = now;
    }
    if (['cod', 'cash_on_delivery'].includes(existingOrder.paymentMethod) && existingOrder.paymentStatus !== 'paid') {
      setUpdate.paymentStatus = 'paid';
    }
  }

  // Atomic state claim prevents duplicate payout or double earnings increment
  const claimedOrder = await Order.findOneAndUpdate(
    {
      _id: existingOrder._id,
      ...(!isAdmin ? { riderId: rider._id } : {}),
      status: { $in: allowedFromStatuses }
    },
    { $set: setUpdate, $push: { statusHistory: statusHistoryEntry } },
    { new: true }
  )
    .populate('customerId', 'name phone')
    .populate('restaurantId', 'name address contact coordinates')
    .populate('riderId', 'name phone vehicleNo vehicleType');

  if (!claimedOrder) {
    return res.status(409).json({
      success: false,
      message: 'Order status already changed by another request'
    });
  }

  const order = existingOrder;
  Object.assign(order, claimedOrder.toObject());
  const targetRiderId = isAdmin
    ? (existingOrder.riderId?._id || existingOrder.riderId || null)
    : rider._id;
  const payoutRiderObj = isAdmin
    ? (claimedOrder.riderId || (targetRiderId ? { _id: targetRiderId } : null))
    : rider;
  const riderSyncPayload = {};
  const localRiderUpdate = {};

  if (targetStatus === 'delivered' && targetRiderId) {
    // 🏍️ Process Delivery Partner Payout via zewito-logistics-service microservice
    const payoutResult = await logisticsClient.processOrderDeliveryPayout(order, payoutRiderObj);
    const earnings = payoutResult.totalPayout;
    const isCodOrder = ['cod', 'cash_on_delivery'].includes(String(order.paymentMethod || '').toLowerCase());

    await Order.findByIdAndUpdate(order._id, {
      $set: {
        'deliveryInfo.riderEarnings': earnings,
        'deliveryInfo.payoutSource': payoutResult.source,
        ...(isCodOrder
          ? {
              'deliveryInfo.codCollectedAmount': payoutResult.codCollectedAmount || Number(order.finalAmount || 0),
              'deliveryInfo.codCollectedAt': new Date(),
              'deliveryInfo.codLedgerSynced': Boolean(payoutResult.codLedgerSynced),
            }
          : {}),
      }
    }).catch(() => {});

    riderSyncPayload.isAvailable = true;
    riderSyncPayload.currentOrder = null;
    riderSyncPayload.incrementTotalDeliveries = 1;
    riderSyncPayload.incrementCompletedDeliveries = 1;
    riderSyncPayload.addEarnings = earnings;

    localRiderUpdate.$set = { isAvailable: true, currentOrder: null };
    localRiderUpdate.$inc = {
      totalDeliveries: 1,
      completedDeliveries: 1,
      'earnings.total': earnings,
      'earnings.weekly': earnings,
      'earnings.monthly': earnings
    };
  } else if (targetStatus === 'failed') {
    if (targetRiderId) {
      riderSyncPayload.isAvailable = true;
      riderSyncPayload.currentOrder = null;
      riderSyncPayload.incrementCancelledDeliveries = 1;

      localRiderUpdate.$set = { isAvailable: true, currentOrder: null };
      localRiderUpdate.$inc = { cancelledDeliveries: 1 };
    }
    const couponToRelease = existingOrder.appliedOfferId || existingOrder.coupon?.couponId;
    if (couponToRelease) {
      await releaseClaimedCoupon(couponToRelease);
    }
  }

  const tasks = [];
  if (targetRiderId && Object.keys(localRiderUpdate).length > 0) {
    tasks.push(Rider.findByIdAndUpdate(targetRiderId, localRiderUpdate).catch(() => {}));
  }
  if (targetRiderId && Object.keys(riderSyncPayload).length > 0) {
    tasks.push(riderClient.syncRiderStats(targetRiderId, riderSyncPayload));
  }

  if (tasks.length > 0) {
    await Promise.all(tasks);
  }

  const io = req.app.get('io');
  if (io) {
    const custId = (order.customerId?._id || order.customerId)?.toString();
    const effectiveRiderName = isAdmin
      ? (claimedOrder.riderId?.name || 'Admin')
      : rider.name;
    const rooms = buildOrderRooms(order, [
      custId ? `user_${custId}` : null,
      order.restaurantId?._id ? `restaurant_${order.restaurantId._id}` : null,
    ]);

    emitSocket(io, rooms, 'order_delivery_status_updated', {
      orderId: order.orderId,
      orderMongoId: order._id,
      status: targetStatus,
      previousStatus,
      riderId: targetRiderId,
      riderName: effectiveRiderName,
      customerId: order.customerId?._id,
      restaurantId: order.restaurantId?._id,
      estimatedDeliveryMinutes: order.estimatedDeliveryMinutes ?? 30,
      orderConfirmedAt: order.orderConfirmedAt || null,
      paymentStatus: order.paymentStatus,
      pickupOtpVerified: Boolean(order.deliveryInfo?.pickupOtpVerified),
      deliveryOtpVerified: Boolean(order.deliveryInfo?.deliveryOtpVerified),
      note: resolvedNote,
      timestamp: new Date()
    });

    const statusPayload = {
      _id: order._id,
      orderId: order.orderId,
      status: targetStatus,
      estimatedDeliveryMinutes: order.estimatedDeliveryMinutes ?? 30,
      orderConfirmedAt: order.orderConfirmedAt || null,
      paymentStatus: order.paymentStatus,
      paymentMethod: order.paymentMethod,
      riderId: targetRiderId,
      pickupOtpVerified: Boolean(order.deliveryInfo?.pickupOtpVerified),
      deliveryOtpVerified: Boolean(order.deliveryInfo?.deliveryOtpVerified),
      timestamp: new Date()
    };
    emitSocket(io, rooms, 'order_status_changed', statusPayload);
    emitSocket(io, rooms, 'order_status_update', statusPayload);

    if (generatedDeliveryOtp && custId) {
      io.to(`user_${custId}`).emit('order_delivery_otp_ready', {
        orderId: order.orderId,
        orderMongoId: order._id,
        deliveryOtp: generatedDeliveryOtp,
        generatedAt: generatedDeliveryOtpAt || now,
      });
    }

    if (targetStatus === 'picked_up' && order.restaurantId?._id) {
      io.to(`restaurant_${order.restaurantId._id}`).emit('order_pickup_verified', {
        orderId: order.orderId,
        orderMongoId: order._id,
        riderId: targetRiderId,
        riderName: effectiveRiderName,
        pickedUpAt: order.deliveryInfo.pickedUpAt,
        timestamp: new Date()
      });
    }

    if (targetStatus === 'delivered' && ['cod', 'cash_on_delivery'].includes(order.paymentMethod) && custId) {
      io.to(`user_${custId}`).emit('payment_update', {
        orderId: order.orderId,
        paymentStatus: 'paid'
      });
    }
  }

  const sanitizedOrder = stripRiderOrderOtps(order.toObject());
  return res.json({
    success: true,
    message:
      targetStatus === 'picked_up'
        ? 'Pickup OTP verified and order picked up'
        : targetStatus === 'delivered'
          ? 'Order delivered successfully'
          : 'Order status updated successfully',
    data: {
      order: sanitizedOrder,
      ...(targetStatus === 'delivered' && { earnings: order.deliveryInfo?.riderEarnings })
    }
  });
}

// ✅ Verify Pickup OTP & Mark Order Picked Up (POST /api/v1/rider/orders/:orderId/pickup)
exports.pickupOrderWithOtp = async (req, res, next) => {
  try {
    const { otp, pickupOtp, note, lat, lng } = req.body;
    await applyRiderOrderTransition({
      req,
      res,
      next,
      status: 'picked_up',
      otp: otp ?? pickupOtp,
      note,
      lat,
      lng,
    });
  } catch (error) {
    next(error);
  }
};

// ✅ Verify Delivery OTP & Mark Order Delivered (POST /api/v1/rider/orders/:orderId/deliver)
exports.deliverOrderWithOtp = async (req, res, next) => {
  try {
    await applyRiderOrderTransition({
      req,
      res,
      next,
      statusOverride: 'delivered',
    });
  } catch (error) {
    next(error);
  }
};

// ✅ Update Order Delivery Status
exports.updateOrderStatusByRider = async (req, res, next) => {
  try {
    const { note, lat, lng, otp, pickupOtp, deliveryOtp } = req.body;
    const status = typeof req.body.status === 'string' ? req.body.status.toLowerCase().trim() : req.body.status;
    await applyRiderOrderTransition({
      req,
      res,
      next,
      status,
      otp: status === 'delivered' ? (otp ?? deliveryOtp) : (otp ?? pickupOtp),
      note,
      lat,
      lng,
    });
  } catch (error) {
    next(error);
  }
};

// ✅ Get Current Assigned Orders
exports.getCurrentOrders = async (req, res, next) => {
  try {
    const ACTIVE_STATUSES = ACTIVE_RIDER_ORDER_STATUSES;
    const { resolvedRider, candidateRiderIds } = await resolveCandidateRiderIds(req);

    let currentOrders = candidateRiderIds.length > 0
      ? await Order.find({
          riderId: { $in: candidateRiderIds },
          status: { $in: ACTIVE_STATUSES }
        })
          .populate('restaurantId', 'name address coordinates')
          .populate('customerId', 'name phone deliveryAddress')
          .sort({ 'deliveryInfo.assignedAt': -1 })
      : [];

    // Fallback + stale ghost-lock auto-heal when rider.currentOrder exists but query returned empty
    const staleOrderRef = resolvedRider?.currentOrder;
    if (currentOrders.length === 0 && staleOrderRef && mongoose.Types.ObjectId.isValid(String(staleOrderRef))) {
      const refOrder = await Order.findById(staleOrderRef)
        .populate('restaurantId', 'name address coordinates')
        .populate('customerId', 'name phone deliveryAddress');

      if (refOrder && ACTIVE_STATUSES.includes(refOrder.status) && (!refOrder.riderId || candidateRiderIds.includes(String(refOrder.riderId)))) {
        currentOrders = [refOrder];
      } else {
        const targetRiderId = resolvedRider?._id || req.user._id;
        await Promise.all([
          Rider.findByIdAndUpdate(targetRiderId, { $set: { isAvailable: true, currentOrder: null } }).catch(() => {}),
          riderClient.syncRiderStats(targetRiderId, { isAvailable: true, currentOrder: null }).catch(() => {}),
        ]);
      }
    }

    const sanitizedCurrent = currentOrders.map((d) => {
      const obj = d.toObject();
      if (!obj.restaurantId) {
        obj.restaurantId = {
          _id: d.get ? d.get("restaurantId") : d.restaurantId,
          name: obj.route?.restaurantLocation?.address || "Restaurant",
          address: { addressLine1: obj.route?.restaurantLocation?.address || "" },
          coordinates: obj.route?.restaurantLocation ? { lat: obj.route.restaurantLocation.lat, lng: obj.route.restaurantLocation.lng } : null,
        };
      }
      if (!obj.customerId) {
        obj.customerId = {
          _id: d.get ? d.get("customerId") : d.customerId,
          name: "Customer",
          phone: "",
        };
      }
      return stripRiderOrderOtps(obj);
    });

    res.json({
      success: true,
      data: sanitizedCurrent
    });
  } catch (error) {
    next(error);
  }
};

// ✅ Get Rider Earnings & Analytics
exports.getRiderEarnings = async (req, res, next) => {
  try {
    const { resolvedRider, candidateRiderIds } = await resolveCandidateRiderIds(req);
    const localRider = candidateRiderIds.length > 0
      ? await Rider.findOne({ _id: { $in: candidateRiderIds } })
      : null;
    const rider = localRider || resolvedRider;

    if (!rider) {
      return res.status(404).json({
        success: false,
        message: 'Rider not found'
      });
    }

    const recentDeliveries = candidateRiderIds.length > 0
      ? await Order.find({
          riderId: { $in: candidateRiderIds },
          status: 'delivered'
        })
          .sort({ deliveredAt: -1 })
          .limit(50)
          .select('deliveryInfo.riderEarnings deliveredAt')
      : [];

    const analytics = {
      totalEarnings: rider.earnings?.total || 0,
      weeklyEarnings: rider.earnings?.weekly || 0,
      monthlyEarnings: rider.earnings?.monthly || 0,
      totalDeliveries: rider.totalDeliveries || 0,
      completedDeliveries: rider.completedDeliveries || 0,
      cancellationRate: ((rider.cancelledDeliveries || 0) / (rider.totalDeliveries || 1)) * 100,
      averageRating: rider.averageRating || 0,
      recentDeliveries: recentDeliveries.map(d => ({
        earnings: d.deliveryInfo?.riderEarnings || 0,
        deliveredAt: d.deliveredAt
      }))
    };

    res.json({
      success: true,
      data: analytics
    });
  } catch (error) {
    next(error);
  }
};

// ✅ Get Rider History
exports.getRiderHistory = async (req, res, next) => {
  try {
    const pageNum = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const status = req.query.status;
    const skip = (pageNum - 1) * limitNum;

    const { candidateRiderIds } = await resolveCandidateRiderIds(req);
    const filter = {
      riderId: candidateRiderIds.length > 0 ? { $in: candidateRiderIds } : req.user._id,
    };
    if (status) filter.status = status;

    const deliveries = await Order.find(filter)
      .populate('restaurantId', 'name address')
      .populate('customerId', 'name phone')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limitNum);

    const total = await Order.countDocuments(filter);

    const sanitizedDeliveries = deliveries.map((d) => {
      const obj = d.toObject();
      if (!obj.restaurantId) {
        obj.restaurantId = {
          _id: d.get ? d.get("restaurantId") : d.restaurantId,
          name: obj.route?.restaurantLocation?.address || "Restaurant",
          address: { addressLine1: obj.route?.restaurantLocation?.address || "" },
        };
      }
      if (!obj.customerId) {
        obj.customerId = {
          _id: d.get ? d.get("customerId") : d.customerId,
          name: "Customer",
          phone: "",
        };
      }
      return stripRiderOrderOtps(obj);
    });

    const totalPages = Math.ceil(total / limitNum) || 1;
    res.json({
      success: true,
      data: sanitizedDeliveries,
      pagination: {
        currentPage: pageNum,
        totalPages,
        totalDeliveries: total,
        hasNext: pageNum < totalPages,
        hasPrev: pageNum > 1
      }
    });
  } catch (error) {
    next(error);
  }
};

exports.rejectOrder = async (req, res, next) => {
  try {
    const { orderId } = req.params;
    const rider = await riderClient.getRiderById(req.user._id, req.user.phone).catch(() => null);
    const riderObjectId = rider?._id || req.user._id || req.user.riderId;

    const update =
      riderObjectId && mongoose.Types.ObjectId.isValid(String(riderObjectId))
        ? { $addToSet: { rejectedByRiders: new mongoose.Types.ObjectId(String(riderObjectId)) } }
        : null;

    const order = update
      ? await Order.findOneAndUpdate(getOrderQuery(orderId), update, { new: true })
          .select('_id orderId status riderId')
          .lean()
      : await Order.findOne(getOrderQuery(orderId)).select('_id orderId status riderId').lean();

    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }
    return res.json({
      success: true,
      message: 'Order offer dismissed',
      data: { rejected: true, orderId: order.orderId, status: order.status },
    });
  } catch (error) {
    next(error);
  }
};

exports.evaluateArrivalGeofence = evaluateArrivalGeofence;
