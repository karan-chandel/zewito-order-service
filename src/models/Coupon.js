const mongoose = require("mongoose");

const IST_WEEKDAY_MAP = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function getCurrentISTClock(now = new Date()) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    weekday: "short",
    hour: "numeric",
    minute: "numeric",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(now);
  const weekdayStr = parts.find((p) => p.type === "weekday")?.value || "Mon";
  const hour = parseInt(parts.find((p) => p.type === "hour")?.value || "0", 10);
  const minute = parseInt(parts.find((p) => p.type === "minute")?.value || "0", 10);

  return {
    dayOfWeek: IST_WEEKDAY_MAP[weekdayStr] ?? 1,
    hour,
    minute,
    minutesSinceMidnight: hour * 60 + minute,
  };
}

const couponSchema = new mongoose.Schema(
  {
    code: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
    },
    description: {
      type: String,
      trim: true,
      default: "",
    },
    offerType: {
      type: String,
      enum: ["PROMO_CODE", "FREEBIE"],
      default: "PROMO_CODE",
    },
    discountType: {
      type: String,
      enum: ["percentage", "fixed", "freebie"],
      default: "percentage",
      required: true,
    },
    discountValue: {
      type: Number,
      default: 0,
      min: 0,
    },
    minOrderAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    maxDiscount: {
      type: Number,
      default: null,
      min: 0,
    },
    freebieItemId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "MenuItem",
      default: null,
    },
    freebieQuantity: {
      type: Number,
      default: 1,
      min: 1,
    },
    targetAudience: {
      type: String,
      enum: ["ALL_USERS", "NEW_USERS"],
      default: "ALL_USERS",
    },
    autoApply: {
      type: Boolean,
      default: true,
    },
    startDate: {
      type: Date,
      default: Date.now,
    },
    endDate: {
      type: Date,
      default: null,
    },
    expiryDate: {
      type: Date,
      default: null,
    },
    activeDays: {
      type: String,
      enum: ["ALL_DAYS", "MON_THU", "FRI_SUN"],
      default: "ALL_DAYS",
    },
    mealTime: {
      startHour: { type: Number, min: 0, max: 23, default: 0 },
      endHour: { type: Number, min: 0, max: 23, default: 23 },
      startMinute: { type: Number, min: 0, max: 59, default: 0 },
      endMinute: { type: Number, min: 0, max: 59, default: 59 },
    },
    usageLimit: {
      type: Number,
      default: 100,
      min: 0,
    },
    usedCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    perUserLimit: {
      type: Number,
      default: null,
      min: 1,
    },
    restaurantSharePercent: {
      type: Number,
      default: 100,
      min: 0,
      max: 100,
    },
    platformSharePercent: {
      type: Number,
      default: 0,
      min: 0,
      max: 100,
    },
    restaurantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Restaurant",
      required: true,
    },
    status: {
      type: String,
      enum: ["SCHEDULED", "ACTIVE", "INACTIVE", "EXPIRED"],
      default: "ACTIVE",
      index: true,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    stoppedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

couponSchema.pre("validate", function (next) {
  if (this.discountType === "freebie" || this.offerType === "FREEBIE") {
    this.offerType = "FREEBIE";
    this.discountType = "freebie";
    if (this.discountValue === undefined || this.discountValue === null) {
      this.discountValue = 0;
    }
    if (!this.freebieItemId) {
      return next(new Error("freebieItemId is required for FREEBIE offers"));
    }
  } else {
    this.offerType = "PROMO_CODE";
    if (this.discountType === "percentage" && (this.discountValue < 1 || this.discountValue > 100)) {
      return next(new Error("Percentage discountValue must be between 1 and 100"));
    }
    if (this.discountType === "fixed" && (!Number.isFinite(this.discountValue) || this.discountValue <= 0)) {
      return next(new Error("Fixed discountValue must be greater than 0"));
    }
  }

  if (this.endDate && !this.expiryDate) {
    this.expiryDate = this.endDate;
  } else if (this.expiryDate && !this.endDate) {
    this.endDate = this.expiryDate;
  } else if (this.endDate && this.expiryDate && this.endDate.getTime() !== this.expiryDate.getTime()) {
    this.expiryDate = this.endDate;
  }

  if (this.startDate && this.endDate && this.endDate < this.startDate) {
    return next(new Error("endDate cannot be earlier than startDate"));
  }

  const rShare = Number(this.restaurantSharePercent ?? 100);
  const pShare = Number(this.platformSharePercent ?? 0);
  if (Math.round((rShare + pShare) * 100) / 100 !== 100) {
    return next(new Error("restaurantSharePercent + platformSharePercent must equal 100"));
  }

  if (this.isModified("isActive") && !this.isModified("status")) {
    if (!this.isActive) {
      this.status = "INACTIVE";
      if (!this.stoppedAt) this.stoppedAt = new Date();
    } else if (this.status === "INACTIVE") {
      this.status = this.startDate && this.startDate > new Date() ? "SCHEDULED" : "ACTIVE";
      this.stoppedAt = null;
    }
  } else if (this.isModified("status")) {
    this.isActive = this.status === "ACTIVE" || this.status === "SCHEDULED";
    if (this.status === "INACTIVE" && !this.stoppedAt) {
      this.stoppedAt = new Date();
    } else if (this.status !== "INACTIVE") {
      this.stoppedAt = null;
    }
  } else if (this.status === "INACTIVE" || this.status === "EXPIRED") {
    this.isActive = false;
  } else if (this.isActive === false) {
    this.status = "INACTIVE";
    if (!this.stoppedAt) this.stoppedAt = new Date();
  }

  next();
});

couponSchema.methods.getEffectiveEndDate = function () {
  return this.endDate || this.expiryDate || null;
};

couponSchema.methods.getLiveCheckResult = function (now = new Date()) {
  if (this.status === "INACTIVE" || this.isActive === false) {
    return { live: false, reason: "OFFER_INACTIVE", message: "Offer is inactive" };
  }
  if (this.status === "EXPIRED") {
    return { live: false, reason: "OFFER_EXPIRED", message: "Offer has expired" };
  }

  const start = this.startDate ? new Date(this.startDate) : null;
  if (start && now < start) {
    return { live: false, reason: "OFFER_NOT_STARTED", message: "Offer has not started yet" };
  }

  const effectiveEnd = this.getEffectiveEndDate();
  if (effectiveEnd && now > new Date(effectiveEnd)) {
    return { live: false, reason: "OFFER_EXPIRED", message: "Offer has expired" };
  }

  if (this.usageLimit && this.usageLimit > 0 && (this.usedCount || 0) >= this.usageLimit) {
    return { live: false, reason: "USAGE_LIMIT_EXCEEDED", message: "Coupon usage limit exceeded" };
  }

  const ist = getCurrentISTClock(now);
  if (this.activeDays === "MON_THU" && (ist.dayOfWeek === 0 || ist.dayOfWeek > 4)) {
    return { live: false, reason: "DAY_WINDOW_CLOSED", message: "Offer is valid Monday to Thursday only" };
  }
  if (this.activeDays === "FRI_SUN" && ist.dayOfWeek >= 1 && ist.dayOfWeek <= 4) {
    return { live: false, reason: "DAY_WINDOW_CLOSED", message: "Offer is valid Friday to Sunday only" };
  }

  const mt = this.mealTime || {};
  const startHour = Number.isFinite(Number(mt.startHour)) ? Number(mt.startHour) : 0;
  const endHour = Number.isFinite(Number(mt.endHour)) ? Number(mt.endHour) : 23;
  const startMin = Number.isFinite(Number(mt.startMinute)) ? Number(mt.startMinute) : 0;
  const endMin = Number.isFinite(Number(mt.endMinute)) ? Number(mt.endMinute) : 59;

  const windowStart = startHour * 60 + startMin;
  const windowEnd = endHour * 60 + endMin;
  const currentMins = ist.minutesSinceMidnight;

  let insideWindow = true;
  if (windowStart <= windowEnd) {
    insideWindow = currentMins >= windowStart && currentMins <= windowEnd;
  } else {
    insideWindow = currentMins >= windowStart || currentMins <= windowEnd;
  }

  if (!insideWindow) {
    return { live: false, reason: "MEAL_TIME_CLOSED", message: "Offer is outside active meal hours" };
  }

  if ((this.offerType === "FREEBIE" || this.discountType === "freebie") && !this.freebieItemId) {
    return { live: false, reason: "FREEBIE_MISSING", message: "Freebie item unavailable" };
  }

  return { live: true, reason: null, message: null };
};

couponSchema.methods.isCurrentlyLive = function (now = new Date()) {
  return this.getLiveCheckResult(now).live;
};

couponSchema.methods.getDisplayTitle = function (freebieItemName = null) {
  if (this.offerType === "FREEBIE" || this.discountType === "freebie") {
    const itemName = freebieItemName || this.freebieItemId?.name || "Item";
    const qtyPrefix = (this.freebieQuantity || 1) > 1 ? `${this.freebieQuantity}x ` : "";
    return `FREE ${qtyPrefix}${itemName}`;
  }
  if (this.discountType === "percentage") {
    return this.maxDiscount && this.maxDiscount > 0
      ? `${this.discountValue}% OFF up to ₹${this.maxDiscount}`
      : `${this.discountValue}% OFF`;
  }
  return `FLAT ₹${this.discountValue} OFF`;
};

couponSchema.index({ code: 1, restaurantId: 1 }, { unique: true });
couponSchema.index({ restaurantId: 1, isActive: 1, expiryDate: 1 });
couponSchema.index({ restaurantId: 1, status: 1, startDate: 1, endDate: 1 });
couponSchema.index({ status: 1, startDate: 1 });
couponSchema.index({ status: 1, endDate: 1 });

couponSchema.statics.getCurrentISTClock = getCurrentISTClock;

module.exports = mongoose.model("Coupon", couponSchema);