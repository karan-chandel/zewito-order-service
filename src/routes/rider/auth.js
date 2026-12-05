const express = require("express");
const crypto = require("crypto");
const router = express.Router();
const authController = require("../../controllers/authController");
const User = require("../../models/User");
const Rider = require("../../models/Rider");
const OTP = require("../../models/OTP");
const { auth, requireRole } = require("../../middlewares/auth");
const { otpLimiter } = require("../../middlewares/security");
const multer = require("multer");

const riderUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowedTypes = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'application/pdf'];
    if (allowedTypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Invalid file type. Only JPG, JPEG, PNG, WEBP, PDF are allowed.'), false);
    }
  }
});

const handleRiderUploadErrors = (err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ success: false, message: 'File too large. Max 10MB.' });
    }
    return res.status(400).json({ success: false, message: err.message });
  }
  if (err) {
    return res.status(400).json({ success: false, message: err.message });
  }
  next();
};

// STEP 1: Initial rider registration
router.post('/initial', async (req, res, next) => {
  try {
    const { phone, name, email } = req.body;

    if (!phone || !name) {
      return res.status(400).json({
        success: false,
        error: 'Phone and name are required'
      });
    }

    if (phone.length < 10) {
      return res.status(400).json({
        success: false,
        error: 'Invalid phone number'
      });
    }

    const existingUser = await User.findOne({ phone });
    if (existingUser) {
      return res.status(400).json({
        success: false,
        error: 'Phone number already registered'
      });
    }

    res.status(200).json({
      success: true,
      message: 'Initial registration data received. Please complete rider details.',
      data: { phone, name, email, role: 'rider' }
    });
  } catch (err) {
    next(err);
  }
});

// STEP 2: Rider complete onboarding & license/vehicle upload
router.post(
  "/complete",
  auth,
  requireRole(["rider"]),
  riderUpload.fields([
    { name: "licensePhoto", maxCount: 1 },
    { name: "vehiclePhoto", maxCount: 1 }
  ]),
  handleRiderUploadErrors,
  authController.completeRider
);

// Check rider registration status
router.get('/registration-status/:phone', async (req, res, next) => {
  try {
    const { phone } = req.params;
    const user = await User.findOne({ phone });

    if (!user) {
      return res.status(404).json({
        success: false,
        error: 'No registration found'
      });
    }

    const rider = await Rider.findById(user._id);
    const details = rider ? {
      name: rider.name,
      vehicleNo: rider.vehicleNo,
      documents: {
        licensePhoto: !!rider.licensePhoto,
        vehiclePhoto: !!rider.vehiclePhoto
      }
    } : null;

    res.json({
      success: true,
      data: {
        phone,
        role: user.role,
        isVerified: user.isVerified,
        isActive: user.isActive,
        details
      }
    });
  } catch (err) {
    next(err);
  }
});

// Resend OTP for rider
router.post('/resend-otp', otpLimiter, async (req, res, next) => {
  try {
    const rawPhone = req.body?.phone;
    if (typeof rawPhone !== 'string' || !rawPhone.trim()) {
      return res.status(400).json({ success: false, error: 'Phone is required' });
    }
    const cleanPhone = rawPhone.trim().replace(/\s+/g, '');
    if (!/^[0-9+\-()]{10,15}$/.test(cleanPhone)) {
      return res.status(400).json({ success: false, error: 'Invalid phone number format' });
    }

    const existingUser = await User.findOne({ phone: cleanPhone }).select('role').lean();
    if (existingUser && existingUser.role !== 'rider' && !(Array.isArray(existingUser.roles) && existingUser.roles.includes('rider'))) {
      return res.status(409).json({ success: false, error: 'Phone number belongs to a different account role' });
    }

    const otp = crypto.randomInt(100000, 1000000).toString();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await OTP.deleteMany({ phone: cleanPhone, role: 'rider' });
    await OTP.create({
      phone: cleanPhone,
      otp,
      expiresAt,
      role: 'rider',
      isUsed: false
    });

    if (process.env.NODE_ENV === 'development' && process.env.DEBUG_OTP === 'true') {
      console.log(`📱 Rider OTP for ${cleanPhone}: ${otp}`);
    }

    res.json({
      success: true,
      message: 'OTP resent successfully',
      ...(process.env.NODE_ENV === 'development' && process.env.DEBUG_OTP === 'true' ? { debug_otp: otp } : {})
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
