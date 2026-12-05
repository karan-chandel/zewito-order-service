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
  tax: {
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

// ✅ ENHANCED calculateTotal with variant and addons support
cartSchema.methods.calculateTotal = async function () {
  let total = 0;
  let eligibleTotal = 0;

  for (let item of this.items) {
    const menuItem = await mongoose.model('MenuItem').findById(item.menuItemId);

    if (menuItem) {
      let price = menuItem.discountedPrice || menuItem.price;

      // Secure variant price lookup
      if (item.variant && item.variant.name) {
        const dbVariant = menuItem.variants.find(v => v.name === item.variant.name);
        if (dbVariant) {
          price = dbVariant.price;
          item.variant.price = dbVariant.price; // sync corrected price back to cart item
        } else {
          // If variant is spoofed or invalid, clear variant and use base price
          price = menuItem.discountedPrice || menuItem.price;
          item.variant = undefined;
        }
      }

      // Secure addons price lookup
      if (item.addons && item.addons.length) {
        const secureAddons = [];
        let addonPriceSum = 0;

        for (const a of item.addons) {
          let foundAddonItem = null;
          for (const group of menuItem.addonGroups) {
            const match = group.items.find(groupItem => groupItem.name === a.name);
            if (match) {
              foundAddonItem = match;
              break;
            }
          }

          if (foundAddonItem) {
            addonPriceSum += foundAddonItem.price;
            secureAddons.push({
              name: foundAddonItem.name,
              price: foundAddonItem.price
            });
          }
        }

        price += addonPriceSum;
        item.addons = secureAddons; // sync corrected addons back to cart item
      }

      item.price = price;
    }

    const lineTotal = item.price * item.quantity;
    total += lineTotal;
    if (!menuItem || !menuItem.isMRP) {
      eligibleTotal += lineTotal;
    }
  }

  const roundCurrency = (value) => Math.round((Number(value) || 0) * 100) / 100;
  this.totalAmount = roundCurrency(total);
  this.eligibleSubtotal = roundCurrency(eligibleTotal);

  let discountAmount = 0;
  // ✅ Fixed coupon handling
  if (this.coupon && this.coupon.code) {
    if (this.coupon.type === 'freebie' || this.coupon.offerType === 'FREEBIE') {
      discountAmount = 0;
    } else if (this.coupon.type === 'percentage') {
      discountAmount = (this.eligibleSubtotal * this.coupon.discount) / 100;
      if (this.coupon.maxDiscount) {
        discountAmount = Math.min(discountAmount, this.coupon.maxDiscount);
      }
    } else if (this.coupon.type === 'fixed') {
      discountAmount = Math.min(this.coupon.discount, this.eligibleSubtotal);
    } else {
      discountAmount = this.coupon.discountAmount || 0;
    }

    discountAmount = roundCurrency(Math.min(this.eligibleSubtotal, Math.max(0, discountAmount)));
    this.coupon.discountAmount = discountAmount;
  } else {
    this.coupon = null;
    this.freebieItem = null;
  }

  let taxRate = 5;
  let deliveryFee = 0;
  if (this.restaurantId) {
    const Restaurant = mongoose.model('Restaurant');
    const restaurant = await Restaurant.findById(this.restaurantId).select('taxRate deliveryFee');
    if (restaurant) {
      if (restaurant.taxRate !== undefined && restaurant.taxRate !== null) {
        taxRate = Number(restaurant.taxRate);
      }
      if (restaurant.deliveryFee !== undefined && restaurant.deliveryFee !== null) {
        deliveryFee = roundCurrency(restaurant.deliveryFee);
      }
    }
  }
  const taxableAmount = roundCurrency(Math.max(0, this.totalAmount - discountAmount));
  this.tax = roundCurrency((taxableAmount * taxRate) / 100);
  this.finalAmount = roundCurrency(Math.max(0, taxableAmount + deliveryFee + this.tax));
};

// Pre-save middleware
cartSchema.pre('save', async function(next) {
  if (this.isModified('items') || this.isModified('coupon')) {
    await this.calculateTotal();
  }
  next();
});

module.exports = mongoose.model('Cart', cartSchema);


// const mongoose = require('mongoose');

// const cartItemSchema = new mongoose.Schema({
//   menuItemId: {
//     type: mongoose.Schema.Types.ObjectId,
//     ref: 'MenuItem',
//     required: true
//   },
//    variant: {
//     name: String,
//     price: Number
//   },
//   addons: [
//     {
//       name: String,
//       price: Number
//     }
//   ],
//   quantity: {
//     type: Number,
//     required: true,
//     min: 1,
//     default: 1
//   },
//   price: {
//     type: Number,
//     required: true
//   },
//   specialInstructions: String
// }, { _id: false });

// const cartSchema = new mongoose.Schema({
//   userId: {
//     type: mongoose.Schema.Types.ObjectId,
//     ref: 'User',
//     required: true,
//     unique: true
//   },
//   restaurantId: {
//     type: mongoose.Schema.Types.ObjectId,
//     ref: 'Restaurant'
//   },
//   items: [cartItemSchema],
//   totalAmount: {
//     type: Number,
//     default: 0
//   },
//  coupon: {
//   code: { type: String },
//   discount: { type: Number },
//   type: { type: String },
//   discountAmount: { type: Number }
// },
//   finalAmount: {
//     type: Number,
//     default: 0
//   }
// }, {
//   timestamps: true
// });

// // // Calculate total amount
// // cartSchema.methods.calculateTotal = async function() {
// //   let total = 0;
  
// //   for (let item of this.items) {
// //     // Always get latest price from database
// //     const menuItem = await mongoose.model('MenuItem').findById(item.menuItemId);
// //     if (menuItem) {
// //       item.price = menuItem.discountedPrice || menuItem.price;
// //     }
// //     total += item.price * item.quantity;
// //   }
  
// //   this.totalAmount = total;
// //   this.finalAmount = total - (this.coupon?.discountAmount || 0);
// // };

//  // ✅ ENHANCED calculateTotal with variant and addons support
// cartSchema.methods.calculateTotal = async function () {
//   let total = 0;

//   for (let item of this.items) {
//     const menuItem = await mongoose.model('MenuItem').findById(item.menuItemId);

//     if (menuItem) {
//       let price = menuItem.discountedPrice || menuItem.price;

//       if (item.variant?.price) {
//         price = item.variant.price;
//       }

//       if (item.addons?.length) {
//         item.addons.forEach(a => {
//           price += (a.price || 0);
//         });
//       }

//       item.price = price;
//     }

//     total += item.price * item.quantity;
//   }

//   this.totalAmount = total;

//   // ✅ FIXED: Proper coupon handling
//   if (this.coupon && this.coupon.code) {
//     let discountAmount = 0;

//     if (this.coupon.type === 'percentage') {
//       discountAmount = (total * this.coupon.discount) / 100;
//     } else if (this.coupon.type === 'fixed') {
//       discountAmount = Math.min(this.coupon.discount, total);
//     }

//     this.coupon.discountAmount = discountAmount;
//     this.finalAmount = total - discountAmount;
//   } else {
//     this.coupon = null;
//     this.finalAmount = total;
//   }
// };



// // Pre-save middleware
// cartSchema.pre('save', async function(next) {
//   if (this.isModified('items') || this.isModified('coupon')) {
//     await this.calculateTotal();
//   }
//   next();
// });

// module.exports = mongoose.model('Cart', cartSchema);