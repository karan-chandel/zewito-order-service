const mongoose = require('mongoose');

const orderSchema = new mongoose.Schema({
  orderId: {
    type: String,
    unique: true,
    required: true,
    default: () => `ORD${Date.now()}${Math.floor(Math.random() * 1000)}`
  },
  customerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Customer',
    required: true
  },
  restaurantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Restaurant',
    required: true
  },
  riderId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Rider'
  },

  // Enhanced delivery tracking
  deliveryInfo: {
    assignedAt: Date,
    readyAt: Date,
    pickedUpAt: Date,
    deliveredAt: Date,
    estimatedDeliveryTime: Date,
    actualDeliveryTime: Date,
    deliveryFee: { type: Number, default: 0 },
    riderEarnings: { type: Number, default: 0 },
    payoutSource: { type: String, default: null },
    codCollectedAmount: { type: Number, default: 0 },
    codCollectedAt: { type: Date, default: null },
    codLedgerSynced: { type: Boolean, default: false },
    distance: Number, // in km
    trackingUrl: String,
    pickupOtp: { type: String, select: false },
    pickupOtpGeneratedAt: Date,
    pickupOtpVerified: { type: Boolean, default: false },
    pickupOtpVerifiedAt: Date,
    deliveryOtp: { type: String, select: false },
    deliveryOtpGeneratedAt: Date,
    deliveryOtpVerified: { type: Boolean, default: false },
    deliveryOtpVerifiedAt: Date
  },

  // Real-time location tracking
  riderLocation: {
    lat: Number,
    lng: Number,
    address: String,
    accuracyMeters: Number,
    locationConfidence: String,
    updatedAt: Date
  },

  // Delivery route
  route: {
    restaurantLocation: {
      lat: Number,
      lng: Number,
      geolocation: Number,
      address: String
    },
    customerLocation: {
      lat: Number,
      lng: Number,
      address: String
    },
    polyline: String, // For map rendering
    distance: { type: Number, default: null },
    distanceLabel: { type: String, default: null }
  },

  items: [{
    menuItemId: { type: mongoose.Schema.Types.ObjectId, ref: 'MenuItem' },
    name: String,
    price: Number,
     quantity: Number,
      itemTotal: Number, 
    variant: Object,
    addons: [Object],
    specialInstructions: String,
    isVeg: Boolean,
    isFreebie: { type: Boolean, default: false }
  }],

  subtotal: { type: Number, required: true },
  deliveryFee: { type: Number, default: 0 },
  taxableAmount: { type: Number, default: 0 },
  taxRate: { type: Number, default: 5 },
  tax: { type: Number, default: 0 },
  rawTotal: { type: Number, default: 0 },
  roundOff: { type: Number, default: 0 },
  deliveryPricing: {
    pricingMode: { type: String, enum: ["DISTANCE_SLAB", "FLAT"], default: "DISTANCE_SLAB" },
    distanceKm: { type: Number, default: null },
    baseDeliveryFee: { type: Number, default: 0 },
    customerDeliveryFee: { type: Number, default: 0 },
    actualDeliveryCost: { type: Number, default: 0 },
    subsidyAmount: { type: Number, default: 0 },
    subsidyBearer: { type: String, enum: ["NONE", "PLATFORM", "RESTAURANT"], default: "NONE" },
    freeDeliveryThreshold: { type: Number, default: null },
    freeDeliveryApplied: { type: Boolean, default: false },
  },
   coupon: {
    couponId: { type: mongoose.Schema.Types.ObjectId, ref: 'Coupon' },
    code: String,
    discountAmount: Number
  },
  appliedOfferId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Coupon',
    default: null,
    index: true
  },
  offerSnapshot: {
    couponId: { type: mongoose.Schema.Types.ObjectId, ref: 'Coupon' },
    code: String,
    offerType: { type: String, enum: ['PROMO_CODE', 'FREEBIE'] },
    discountType: String,
    discountValue: Number,
    discountAmount: { type: Number, default: 0 },
    freebieItemId: { type: mongoose.Schema.Types.ObjectId, ref: 'MenuItem' },
    freebieName: String,
    freebieQuantity: { type: Number, default: 0 },
    freebieValue: { type: Number, default: 0 },
    restaurantSharePercent: { type: Number, default: 100 },
    platformSharePercent: { type: Number, default: 0 },
    restaurantCostShare: { type: Number, default: 0 },
    platformCostShare: { type: Number, default: 0 },
    title: String
  },
  finalAmount: { type: Number, required: true },

  deliveryAddress: {
    type: { type: String, default: 'home' },
    customLabel: String,
    flatNumber: String,
    addressLine1: String,
    addressLine2: String,
    city: String,
    state: String,
    pincode: String,
    landmark: String,
    isDefault: Boolean,
    receiverName: String,
    receiverPhone: String,
    deliveryInstructions: String,
    accuracyMeters: Number,
    locationConfidence: String,
    coordinates: {
      lat: Number,
      lng: Number
    }
  },

  paymentMethod: {
    type: String,
    enum: ['cod', 'cash_on_delivery', 'online', 'upi', 'card', 'razorpay', 'wallet'],
    default: 'cod'
  },
  paymentStatus: {
    type: String,
    enum: ['pending', 'paid', 'failed', 'refunded'],
    default: 'pending'
  },
  transactionId: {
    type: String,
    trim: true,
  },
  paymentDetails: {
    type: Object,
  },

  // Enhanced status with delivery stages
  status: {
    type: String,
    enum: [
      'pending',
      'confirmed',
      'preparing',
      'ready_for_pickup',
      'assigned_to_rider',
      'picked_up',
      'out_for_delivery',
      'arrived_at_location',
      'delivered',
      'cancelled',
      'failed'
    ],
    default: 'pending'
  },

  statusHistory: [{
    status: String,
    timestamp: { type: Date, default: Date.now },
    updatedBy: mongoose.Schema.Types.ObjectId,
    note: String,
    location: {
      lat: Number,
      lng: Number
    }
  }],

  specialInstructions: String,
  estimatedDelivery: Date,
  estimatedDeliveryMinutes: { type: Number, default: 30 },
  orderConfirmedAt: { type: Date, default: null },
  pendingReminderNotifiedAt: { type: Date, default: null },
  prepOverdueNotifiedAt: { type: Date, default: null },
  deliveredAt: Date,
  cancelledAt: Date,

  // Ratings & Reviews
  customerRating: { type: Number, min: 1, max: 5 },
  customerReview: String,
  riderRating: { type: Number, min: 1, max: 5 },
  riderReview: String,
  restaurantRating: { type: Number, min: 1, max: 5 },
  restaurantReview: String,

  // Riders who skipped/rejected this offer so it does not reappear on refresh
  rejectedByRiders: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Rider',
  }],

  // 🛡️ Checkout Idempotency Key (TSK-203)
  idempotencyKey: {
    type: String,
    sparse: true,
    index: true,
  },
}, {
  timestamps: true
});

// Pre-save hook
orderSchema.pre('save', function (next) {

  // ✅ Generate orderId only once
  if (this.isNew && !this.orderId) {
    this.orderId = `ORD${Date.now()}${Math.floor(Math.random() * 1000)}`;
  }

  // ✅ Auto calculate item totals (safety)
  this.items.forEach(item => {
    item.itemTotal = item.price * item.quantity;
  });

  // ✅ Add to status history
  if (this.isModified('status') && (!this.statusHistory?.length || this.statusHistory[this.statusHistory.length - 1].status !== this.status)) {
    this.statusHistory.push({
      status: this.status,
      updatedBy: this.riderId || this.customerId
    });
  }

  next();
});

// Index for delivery and order history queries
orderSchema.index({ status: 1 });
orderSchema.index({ status: 1, createdAt: -1 });
orderSchema.index({ status: 1, estimatedDelivery: 1 });
orderSchema.index({ riderId: 1, status: 1 });
orderSchema.index({ customerId: 1, createdAt: -1 });
orderSchema.index({ customerId: 1, restaurantId: 1, status: 1 });
orderSchema.index({ restaurantId: 1, status: 1, createdAt: -1 });
orderSchema.index({ restaurantId: 1, appliedOfferId: 1, status: 1, createdAt: -1 });
orderSchema.index({ "deliveryAddress.coordinates.lat": 1, "deliveryAddress.coordinates.lng": 1 });

module.exports = mongoose.model('Order', orderSchema);