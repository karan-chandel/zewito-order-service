const mongoose = require('mongoose');

const cartItemSchema = new mongoose.Schema({
  menuItemId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'MenuItem',
    required: true
  },
  variant: {
    name: String,
    price: Number
  },
  addons: [
    {
      name: String,
      price: Number
    }
  ],
  quantity: {
    type: Number,
    required: true,
    min: 1,
    default: 1
  },
  price: {
    type: Number,
    required: true
  },
  specialInstructions: String
});

const cartSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    unique: true
  },
  restaurantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Restaurant'
  },
  items: [cartItemSchema],
  totalAmount: {
    type: Number,
    default: 0
  },
  eligibleSubtotal: {
    type: Number,
    default: 0
  },
  coupon: {
    code: { type: String },
    discount: { type: Number },
    type: { type: String },
    offerType: { type: String },
    title: { type: String },
    discountAmount: { type: Number },
    maxDiscount: { type: Number },
    freebieValue: { type: Number, default: 0 },
    restaurantSharePercent: { type: Number, default: 100 },
    platformSharePercent: { type: Number, default: 0 },
    isAutoApplied: { type: Boolean, default: true },
    couponId: { type: mongoose.Schema.Types.ObjectId, ref: 'Coupon' }
  },
  freebieItem: {
    couponId: { type: mongoose.Schema.Types.ObjectId, ref: 'Coupon' },
    menuItemId: { type: mongoose.Schema.Types.ObjectId, ref: 'MenuItem' },
    name: { type: String },
    quantity: { type: Number, default: 1 },
    price: { type: Number, default: 0 },
    originalPrice: { type: Number, default: 0 },
    isVeg: { type: Boolean, default: true },
    isFreebie: { type: Boolean, default: true }
  },
  couponOptOut: {
    type: Boolean,
    default: false
  },
  offerEvaluation: {
    appliedOffer: { type: mongoose.Schema.Types.Mixed, default: null },
    nudge: { type: mongoose.Schema.Types.Mixed, default: null },
    upsellNudge: { type: mongoose.Schema.Types.Mixed, default: null }
  },
  deliveryFee: {
    type: Number,
    default: 0
  },
  baseDeliveryFee: {
    type: Number,
    default: 0
  },
  deliverySubsidyAmount: {
    type: Number,
    default: 0
  },
  deliverySubsidyBearer: {
    type: String,
    default: 'NONE'
  },
  tax: {
    type: Number,
    default: 0
  },
  rawTotal: {
    type: Number,
    default: 0
  },
  roundOff: {
    type: Number,
    default: 0
  },
  finalAmount: {
    type: Number,
    default: 0
  }
}, {
  timestamps: true
});

module.exports = mongoose.model('Cart', cartSchema);