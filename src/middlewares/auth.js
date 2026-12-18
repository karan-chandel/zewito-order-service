// middlewares/auth.js
const jwt = require('jsonwebtoken');
const { JWT_SECRET } = require('../config/config');
const Admin = require('../models/Admin');
const User = require('../models/User');
const Customer = require('../models/Customer');
const Rider = require('../models/Rider');
const RestaurantUser = require('../models/RestaurantUser');

// ✅ Enhanced authentication middleware (Supports both Users, Admins, and role-specific collections)
const authenticateToken = async (req, res, next) => {
  try {
    const token = req.headers.authorization?.split(" ")[1];
    
    // console.log("🔐 Auth Middleware - Processing token");
    
    if (!token) {
      return res.status(401).json({ 
        success: false,
        error: "Access token required" 
      });
    }

    if (!JWT_SECRET) {
      return res.status(500).json({
        success: false,
        error: "Auth middleware misconfigured: JWT_SECRET missing"
      });
    }

    const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    // console.log("🔐 Decoded Token - UserID:", decoded.userId, "Role:", decoded.role);
    
    // ✅ CHECK IF IT'S AN ADMIN TOKEN
    if (decoded.role && decoded.role.includes('admin')) {
      const admin = await Admin.findById(decoded.adminId || decoded.userId);
      
      if (!admin) {
        return res.status(401).json({ 
          success: false,
          error: "Admin not found" 
        });
      }
      
      if (!admin.isActive) {
        return res.status(401).json({ 
          success: false,
          error: "Admin account is deactivated" 
        });
      }
      
      req.admin = admin;
      req.user = decoded; // For compatibility with existing code
      req.tokenUserId = decoded.adminId || decoded.userId || null;
      
    } else {
      // ✅ REGULAR USER TOKEN - Check role-specific collections first to resolve actual Mongoose model
      const isPlaceholder = (n) => !n || /^User[_\d]+/i.test(String(n).trim()) || /^Rider[_\d]+/i.test(String(n).trim()) || /^Partner[_\d]+/i.test(String(n).trim());
      let user = null;
      if (decoded.role === 'customer') {
        user = await Customer.findById(decoded.userId);
        if (!user && decoded.phone) {
          user = await Customer.findOne({ phone: decoded.phone });
        }

        // 🛡️ Auto-Heal Customer Name: If existing record has placeholder User_xxxx / Userxxxx, update with decoded real name
        if (user && decoded.name && isPlaceholder(user.name) && !isPlaceholder(decoded.name)) {
          user.name = decoded.name;
          if (decoded.email && !user.email) user.email = decoded.email;
          Customer.findByIdAndUpdate(user._id, { $set: { name: user.name, ...(decoded.email ? { email: decoded.email } : {}) } }).catch(() => {});
          User.findByIdAndUpdate(user._id, { $set: { name: user.name, ...(decoded.email ? { email: decoded.email } : {}) } }).catch(() => {});
        }

        // JIT Provisioning: if user was created in auth microservice, ensure record exists in core DB
        if (!user) {
          try {
            user = await Customer.create({
              _id: decoded.userId,
              name: decoded.name && !isPlaceholder(decoded.name) ? decoded.name : "",
              phone: decoded.phone || "0000000000",
              email: decoded.email || "",
              role: 'customer',
              isVerified: decoded.isVerified ?? true,
              isActive: true,
            });
          } catch (syncErr) {
            user = await Customer.findOne({ phone: decoded.phone });
            if (!user) {
              const existingBase = await User.findById(decoded.userId).lean();
              if (existingBase && existingBase.isActive === false) {
                return res.status(401).json({ success: false, error: "User account is deactivated" });
              }
              user = {
                _id: decoded.userId,
                name: decoded.name && !isPlaceholder(decoded.name) ? decoded.name : "",
                phone: decoded.phone,
                email: decoded.email || "",
                role: 'customer',
                isVerified: decoded.isVerified ?? true,
                isActive: existingBase ? existingBase.isActive !== false : true,
              };
            }
          }
        }
      } else if (decoded.role === 'rider') {
        user = await Rider.findById(decoded.userId);
        if (!user && decoded.phone) {
          user = await Rider.findOne({ phone: decoded.phone });
        }
        if (!user) {
          try {
            user = await Rider.create({
              _id: decoded.userId,
              name: decoded.name && !isPlaceholder(decoded.name) ? decoded.name : "",
              phone: decoded.phone || "0000000000",
              role: 'rider',
              isVerified: decoded.isVerified ?? true,
              isActive: true,
            });
          } catch {
            user = await Rider.findOne({ phone: decoded.phone });
          }
        }
      } else if (decoded.role === 'restaurant') {
        user = await RestaurantUser.findById(decoded.userId);
        if (!user && decoded.phone) {
          user = await RestaurantUser.findOne({ phone: decoded.phone });
        }
        if (!user && decoded.restaurantId) {
          user = await RestaurantUser.findOne({ restaurantId: decoded.restaurantId });
        }
        if (!user) {
          try {
            user = await RestaurantUser.create({
              _id: decoded.userId,
              name: decoded.name || decoded.businessName || "Restaurant Partner",
              phone: decoded.phone || "0000000000",
              email: decoded.email,
              role: 'restaurant',
              businessName: decoded.businessName || "Restaurant Partner",
              restaurantId: decoded.restaurantId,
              isVerified: decoded.isVerified ?? true,
              isActive: true,
            });
          } catch {
            user = await RestaurantUser.findOne({ phone: decoded.phone });
          }
        }
      }

      // Fallback to base User collection if not found in role-specific collection
      if (!user) {
        user = await User.findById(decoded.userId);
      }
      
      if (!user) {
        // console.log("❌ User not found in any collection for ID:", decoded.userId);
        return res.status(401).json({ 
          success: false,
          error: "User not found" 
        });
      }
      
      // console.log("🔐 User found - Name:", user.name, "Role:", user.role, "Verified:", user.isVerified);
      
      if (!user.isActive) {
        return res.status(401).json({ 
          success: false,
          error: "User account is deactivated" 
        });
      }
      
      // Auto-sync verification status from cryptographically verified token if DB is stale
      if (decoded.isVerified) {
        if (!user.isVerified) user.isVerified = true;
        if (user.role === 'restaurant') {
          RestaurantUser.updateOne({ _id: user._id }, { $set: { isVerified: true } }).catch(() => {});
          User.updateOne({ _id: user._id }, { $set: { isVerified: true } }).catch(() => {});
        } else if (user.role === 'rider') {
          Rider.updateOne({ _id: user._id }, { $set: { isVerified: true } }).catch(() => {});
          User.updateOne({ _id: user._id }, { $set: { isVerified: true } }).catch(() => {});
        } else {
          // Sync BOTH Customer and User collections so isVerified is NEVER de-synced!
          Customer.updateOne({ _id: user._id }, { $set: { isVerified: true } }).catch(() => {});
          User.updateOne({ _id: user._id }, { $set: { isVerified: true } }).catch(() => {});
        }
      }

      // ✅ Check verification for riders/restaurants (allow profile viewing & completion/onboarding routes)
      const pathname = (req.originalUrl || req.path || '').split('?')[0];
      const isCompletionRoute =
        /(^|\/)rider\/(complete|auth\/complete)(\/|$)/.test(pathname) ||
        (/(^|\/)rider\/profile(\/|$)/.test(pathname) &&
          !/(^|\/)(availability|earnings|history)(\/|$)/.test(pathname)) ||
        /(^|\/)restaurant\/(complete|auth\/complete)(\/|$)/.test(pathname) ||
        (/(^|\/)restaurants(\/|$)/.test(pathname) && req.method === 'POST');

      const isAccountVerified = Boolean(user.isVerified || decoded.isVerified);
      if (user.role !== 'customer' && !isAccountVerified && !isCompletionRoute) {
        return res.status(403).json({ 
          success: false,
          error: `Your ${user.role} account is pending verification. Please contact admin.` 
        });
      }
      
      req.user = user;
      req.tokenUserId = decoded.userId || null;
    }
    
    next();
  } catch (err) {
    if (err.name === "TokenExpiredError") {
      return res.status(401).json({
        success: false,
        error: "Token expired",
        code: "TOKEN_EXPIRED",
        isExpired: true
      });
    }
    return res.status(403).json({ 
      success: false,
      error: "Invalid token" 
    });
  }
};

// ✅ Enhanced role-based authorization middleware
const requireRole = (roles) => {
  return (req, res, next) => {
    // Check if it's admin access
    if (req.admin) {
      if (req.admin.role === 'super_admin' || roles.includes(req.admin.role)) {
        return next();
      }
      return res.status(403).json({ 
        success: false, 
        error: `Access denied. Required roles: ${roles.join(', ')}` 
      });
    }
    
    // Check if it's user access
    if (!req.user) {
      return res.status(401).json({ 
        success: false, 
        error: "Authentication required" 
      });
    }

    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ 
        success: false, 
        error: `Access denied. Required roles: ${roles.join(', ')}` 
      });
    }
    
    next();
  };
};

// ✅ Admin-specific middleware (only for admin routes)
const requireAdmin = (req, res, next) => {
  if (!req.admin) {
    return res.status(401).json({ 
      success: false, 
      error: "Admin authentication required" 
    });
  }
  next();
};

// ✅ Permission-based middleware for admin routes
const requirePermission = (module, action) => {
  return (req, res, next) => {
    if (!req.admin) {
      return res.status(401).json({ 
        success: false, 
        error: "Admin authentication required" 
      });
    }

    // Super admin has all permissions
    if (req.admin.role === 'super_admin') {
      return next();
    }

    // Check specific permission
    if (!req.admin.permissions?.[module]?.[action]) {
      return res.status(403).json({
        success: false,
        error: `Insufficient permissions. Required: ${module}.${action}`
      });
    }
    
    next();
  };
};

// ✅ Export all middlewares
module.exports = {
  auth: authenticateToken,
  requireRole,
  requireAdmin,
  requirePermission
};