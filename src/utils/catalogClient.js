const mongoose = require("mongoose");
const http = require("http");
const https = require("https");
const { URL } = require("url");
const { CATALOG_SERVICE_URL, INTERNAL_SERVICE_SECRET } = require("../config/config");
const Restaurant = require("../models/Restaurant");
const MenuItem = require("../models/MenuItem");
const Coupon = require("../models/Coupon");
const Order = require("../models/Order");
const {
  round2: roundCurrency,
  calculateHaversineKm,
  resolveRestaurantCoordinates,
  resolveMaxDeliveryRadiusKm,
  validateDeliveryServiceability,
  computeCustomerDeliveryFee,
  calculateRoundedBillTotals,
} = require("./deliveryFeePolicy");

const getInternalSecretHeaders = () =>
  INTERNAL_SERVICE_SECRET ? { "X-Internal-Secret": INTERNAL_SERVICE_SECRET } : {};

/**
 * Universal HTTP POST helper using built-in Node modules or fetch
 * Zero external dependencies, with strict configurable timeout
 */
const postJson = async (urlStr, payload, headers = {}, timeoutMs = 25000) => {
  if (typeof globalThis.fetch === "function") {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(urlStr, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...headers,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      const data = await response.json();
      return { status: response.status, data };
    } catch (err) {
      clearTimeout(timeoutId);
      throw err;
    }
  }

  // Fallback to native http/https
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(urlStr);
    const transport = parsedUrl.protocol === "https:" ? https : http;
    const postData = JSON.stringify(payload);

    const req = transport.request(
      parsedUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(postData),
          ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        let rawBody = "";
        res.on("data", (chunk) => (rawBody += chunk));
        res.on("end", () => {
          try {
            const data = JSON.parse(rawBody);
            resolve({ status: res.statusCode, data });
          } catch (e) {
            reject(new Error(`Failed to parse catalog response: ${rawBody}`));
          }
        });
      }
    );

    req.on("timeout", () => {
      req.destroy();
      reject(new Error(`Catalog Service request timed out after ${timeoutMs}ms`));
    });

    req.on("error", (err) => reject(err));
    req.write(postData);
    req.end();
  });
};

/**
 * Local Fallback Cart Validation
 * Used if Catalog Service is offline, restarting, or unreachable.
 * Mirrors the authoritative logic of Catalog Microservice.
 */
const localValidateCart = async ({
  restaurantId,
  items,
  couponCode,
  userId = null,
  couponOptOut = false,
  deliveryLocation = null,
}) => {
  console.warn("⚠️ [CatalogClient] Using LOCAL DB fallback for cart validation");

  if (!restaurantId || !mongoose.Types.ObjectId.isValid(String(restaurantId))) {
    return {
      success: true,
      isValid: false,
      reason: "RESTAURANT_NOT_FOUND",
      message: "Invalid restaurantId",
    };
  }

  if (couponCode !== undefined && couponCode !== null && typeof couponCode !== "string") {
    return {
      success: true,
      isValid: false,
      reason: "COUPON_INVALID",
      message: "couponCode must be a string",
    };
  }

  const paidInputItems = (items || []).filter((item) => item && item.isFreebie !== true);
  if (paidInputItems.length === 0) {
    return {
      success: true,
      isValid: false,
      reason: "ITEM_NOT_FOUND",
      message: "Cart items are required",
    };
  }

  for (const item of paidInputItems) {
    const id = String(item.itemId || item.menuItemId || "");
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return {
        success: true,
        isValid: false,
        reason: "ITEM_NOT_FOUND",
        message: `Invalid menu item ID: ${id}`,
      };
    }
    const parsedQty = Number(item.quantity);
    if (!Number.isInteger(parsedQty) || parsedQty < 1 || parsedQty > 100) {
      return {
        success: true,
        isValid: false,
        reason: "INVALID_QUANTITY",
        message: "Item quantity must be an integer between 1 and 100",
      };
    }
  }

  let restaurant = await Restaurant.findById(restaurantId);
  if (!restaurant) {
    // Attempt JIT fallback fetch from Catalog Service
    try {
      const targetUrl = `${CATALOG_SERVICE_URL.replace(/\/+$/, "")}/internal/v1/restaurant/${encodeURIComponent(String(restaurantId))}`;
      const res = await fetch(targetUrl, {
        headers: getInternalSecretHeaders(),
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        const body = await res.json();
        if (body?.data) {
          restaurant = body.data;
          // Cache stub in local DB for future lookups & populates
          Restaurant.findByIdAndUpdate(
            restaurantId,
            {
              $set: {
                name: restaurant.name || "Restaurant",
                ...(restaurant.contact ? { contact: restaurant.contact } : {}),
                ...(restaurant.address ? { address: restaurant.address } : {}),
                ...(restaurant.deliveryFee !== undefined ? { deliveryFee: restaurant.deliveryFee } : {}),
                ...(restaurant.deliveryPricingMode ? { deliveryPricingMode: restaurant.deliveryPricingMode } : {}),
                ...(restaurant.deliveryRadius !== undefined ? { deliveryRadius: restaurant.deliveryRadius } : {}),
                ...(restaurant.minOrderForFreeDelivery !== undefined
                  ? { minOrderForFreeDelivery: restaurant.minOrderForFreeDelivery }
                  : {}),
                ...(typeof restaurant.freeDeliveryEnabled === "boolean"
                  ? { freeDeliveryEnabled: restaurant.freeDeliveryEnabled }
                  : {}),
                ...(restaurant.deliverySubsidyBearer ? { deliverySubsidyBearer: restaurant.deliverySubsidyBearer } : {}),
                ...(restaurant.taxRate !== undefined ? { taxRate: restaurant.taxRate } : {}),
                ...(restaurant.minOrderAmount !== undefined ? { minOrderAmount: restaurant.minOrderAmount } : {}),
                ...(restaurant.deliveryTime !== undefined ? { deliveryTime: restaurant.deliveryTime } : {}),
                isActive: true,
                isOpen: typeof restaurant.isOpen === "boolean" ? restaurant.isOpen : true,
              },
            },
            { upsert: true, runValidators: false }
          ).catch(() => {});
        }
      }
    } catch (e) {
      // Continue to next check
    }
  }

  if (!restaurant) {
    return {
      success: true,
      isValid: false,
      reason: "RESTAURANT_NOT_FOUND",
      message: "Restaurant not found",
    };
  }

  if (restaurant.isActive === false) {
    return {
      success: true,
      isValid: false,
      reason: "RESTAURANT_NOT_FOUND",
      message: "Restaurant does not exist or is inactive",
    };
  }

  if (restaurant && restaurant.isOpen === false) {
    return {
      success: true,
      isValid: false,
      reason: "RESTAURANT_CLOSED",
      message: "Restaurant is currently closed",
    };
  }

  const menuItemIds = paidInputItems.map((i) => i.itemId || i.menuItemId).filter(Boolean);
  const menuItems = await MenuItem.find({ _id: { $in: menuItemIds } });
  const menuItemMap = new Map(menuItems.map((m) => [m._id.toString(), m]));

  let subtotal = 0;
  let eligibleSubtotal = 0;
  const verifiedItems = [];

  for (const item of paidInputItems) {
    const id = (item.itemId || item.menuItemId || "").toString();
    const menuItem = menuItemMap.get(id);

    if (!menuItem) {
      return {
        success: true,
        isValid: false,
        reason: "ITEM_NOT_FOUND",
        message: `Menu item ${id} not found`,
      };
    }

    if (!menuItem.isAvailable) {
      return {
        success: true,
        isValid: false,
        reason: "ITEM_UNAVAILABLE",
        message: `"${menuItem.name}" is currently unavailable`,
      };
    }

    if (menuItem.restaurantId.toString() !== restaurantId.toString()) {
      return {
        success: true,
        isValid: false,
        reason: "ITEM_RESTAURANT_MISMATCH",
        message: `Item "${menuItem.name}" does not belong to this restaurant`,
      };
    }

    let unitPrice = menuItem.discountedPrice || menuItem.price;
    let variantSnapshot = null;

    const reqVarInput = item.variant ?? item.selectedVariant;
    const vNameRaw =
      item.variantName ||
      (typeof reqVarInput === "string"
        ? reqVarInput
        : reqVarInput && typeof reqVarInput === "object"
          ? reqVarInput.name || reqVarInput.label || reqVarInput.title || ""
          : "");
    const vName = String(vNameRaw || "").trim();
    const vNameLower = vName.toLowerCase();
    const vId = (item.variantId || (reqVarInput && typeof reqVarInput === "object" ? reqVarInput._id || reqVarInput.id : "") || "").toString();

    if (vName || vId) {
      const dbVariant = menuItem.variants?.find(
        (v) =>
          (vId && v._id && v._id.toString() === vId) ||
          (vNameLower && String(v.name || "").trim().toLowerCase() === vNameLower)
      );
      if (dbVariant) {
        unitPrice = Number(dbVariant.price || 0);
        variantSnapshot = { name: dbVariant.name, price: Number(dbVariant.price || 0) };
      } else {
        return {
          success: true,
          isValid: false,
          reason: "VARIANT_NOT_FOUND",
          message: `Selected variant is not available for "${menuItem.name}"`,
        };
      }
    }

    const modifierSnapshots = [];
    const rawAddons = Array.isArray(item.addonNames)
      ? item.addonNames
      : Array.isArray(item.selectedAddons)
        ? item.selectedAddons
        : Array.isArray(item.addons)
          ? item.addons
          : [];
    const addonNames = rawAddons
      .map((a) => (typeof a === "string" ? a : a?.name || a?.title || a?.label || ""))
      .map((s) => String(s).trim())
      .filter(Boolean);
    const seenAddonKeys = new Set();
    const groupSelectionCounts = new Map();
    for (const addonName of addonNames) {
      const addonLower = addonName.toLowerCase();
      if (seenAddonKeys.has(addonLower)) continue;
      seenAddonKeys.add(addonLower);

      let found = null;
      let foundGroup = null;
      let foundGroupIdx = -1;
      for (let gIdx = 0; gIdx < (menuItem.addonGroups || []).length; gIdx += 1) {
        const group = menuItem.addonGroups[gIdx];
        const match = group.items?.find(
          (i) => String(i.name || "").trim().toLowerCase() === addonLower
        );
        if (match) {
          found = match;
          foundGroup = group;
          foundGroupIdx = gIdx;
          break;
        }
      }
      if (!found) {
        return {
          success: true,
          isValid: false,
          reason: "ADDON_NOT_FOUND",
          message: `Selected addon "${addonName}" is not available for "${menuItem.name}"`,
        };
      }
      const groupTitle = String(foundGroup?.title || "Addon Group");
      const groupKey = String(foundGroup?._id || `${groupTitle}:${foundGroupIdx}`);
      const nextCount = (groupSelectionCounts.get(groupKey) || 0) + 1;
      if (foundGroup?.multiple === false && nextCount > 1) {
        return {
          success: true,
          isValid: false,
          reason: "ADDON_MULTI_SELECT_NOT_ALLOWED",
          message: `Only 1 selection is allowed in "${groupTitle}" for "${menuItem.name}"`,
        };
      }
      groupSelectionCounts.set(groupKey, nextCount);
      unitPrice += found.price;
      modifierSnapshots.push({ name: found.name, price: found.price });
    }

    for (let gIdx = 0; gIdx < (menuItem.addonGroups || []).length; gIdx += 1) {
      const group = menuItem.addonGroups[gIdx];
      const groupTitle = String(group?.title || "Addon Group");
      const groupKey = String(group?._id || `${groupTitle}:${gIdx}`);
      if (group?.isRequired && !groupSelectionCounts.has(groupKey)) {
        return {
          success: true,
          isValid: false,
          reason: "REQUIRED_ADDON_MISSING",
          message: `Please select a required option in "${group?.title || "Add-on"}" for "${menuItem.name}"`,
        };
      }
    }

    const quantity = Number(item.quantity);
    const itemLineTotal = unitPrice * quantity;
    subtotal += itemLineTotal;
    if (!menuItem.isMRP) {
      eligibleSubtotal += itemLineTotal;
    }

    verifiedItems.push({
      itemId: menuItem._id,
      nameSnapshot: menuItem.name,
      priceSnapshot: menuItem.discountedPrice || menuItem.price,
      isVeg: menuItem.isVeg,
      isMRP: Boolean(menuItem.isMRP),
      variantSnapshot,
      modifierSnapshots,
      finalUnitTotal: unitPrice,
      quantity,
      itemLineTotal,
      specialInstructions: item.specialInstructions || "",
    });
  }

  // Validate Minimum Order Amount
  if (restaurant.minOrderAmount && subtotal < restaurant.minOrderAmount) {
    return {
      success: true,
      isValid: false,
      reason: "MIN_ORDER_NOT_MET",
      message: `Minimum order amount is ₹${restaurant.minOrderAmount}. Current subtotal is ₹${subtotal}`,
    };
  }

  // Validate 6 km Delivery Radius when coordinates exist
  const restCoordsPre = resolveRestaurantCoordinates(restaurant);
  const preDistanceKm =
    restCoordsPre && deliveryLocation
      ? calculateHaversineKm(
          restCoordsPre.lat,
          restCoordsPre.lng,
          deliveryLocation.lat,
          deliveryLocation.lng
        )
      : null;
  const serviceability = validateDeliveryServiceability({
    distanceKm: preDistanceKm,
    restaurant,
  });
  if (!serviceability.isServiceable) {
    return {
      success: true,
      isValid: false,
      reason: serviceability.reason,
      message: serviceability.message,
      distanceKm: serviceability.distanceKm,
      maxDeliveryRadiusKm: serviceability.maxRadiusKm,
    };
  }

  // Validate Coupon / Auto-Apply Offer
  let discountApplied = 0;
  let freebieItem = null;
  let couponSnapshot = null;

  const now = new Date();
  const normalizedCode = couponCode ? String(couponCode).trim().toUpperCase() : null;

  const candidateCoupons = await Coupon.find({
    restaurantId,
    status: { $in: ["ACTIVE", "SCHEDULED"] },
    isActive: { $ne: false },
  }).populate("freebieItemId", "name price discountedPrice isAvailable isVeg restaurantId");

  const hasNewUserOffer = candidateCoupons.some((c) => c.targetAudience === "NEW_USERS");
  const pastOrdersCount =
    userId && hasNewUserOffer
      ? await Order.countDocuments({
          customerId: userId,
          restaurantId,
          status: { $nin: ["cancelled", "failed"] },
        })
      : 0;
  const isNewUser = pastOrdersCount === 0;

  let chosenCoupon = null;
  let chosenBenefit = { savings: 0, cashDiscount: 0, freebieValue: 0, freebieDoc: null };

  for (const c of candidateCoupons) {
    if (normalizedCode && c.code !== normalizedCode) continue;
    if (!normalizedCode && (couponOptOut || c.autoApply === false)) continue;

    const liveCheck = typeof c.getLiveCheckResult === "function" ? c.getLiveCheckResult(now) : { live: true };
    if (!liveCheck.live) {
      if (normalizedCode) {
        return { success: true, isValid: false, reason: liveCheck.reason, message: liveCheck.message };
      }
      continue;
    }

    if (c.targetAudience === "NEW_USERS" && !isNewUser) {
      if (normalizedCode) {
        return {
          success: true,
          isValid: false,
          reason: "NEW_USERS_ONLY",
          message: "This offer is valid for first-time restaurant orders only",
        };
      }
      continue;
    }

    if (userId && c.perUserLimit && c.perUserLimit > 0) {
      const usedByUser = await Order.countDocuments({
        customerId: userId,
        status: { $nin: ["cancelled", "failed"] },
        $or: [{ appliedOfferId: c._id }, { "coupon.couponId": c._id }],
      });
      if (usedByUser >= c.perUserLimit) {
        if (normalizedCode) {
          return {
            success: true,
            isValid: false,
            reason: "USER_LIMIT_EXCEEDED",
            message: "You have already reached the usage limit for this coupon",
          };
        }
        continue;
      }
    }

    if (eligibleSubtotal <= 0 || eligibleSubtotal < (c.minOrderAmount || 0)) {
      if (normalizedCode) {
        return {
          success: true,
          isValid: false,
          reason: eligibleSubtotal <= 0 ? "MRP_ITEMS_EXCLUDED" : "MIN_ORDER_NOT_MET",
          message:
            eligibleSubtotal <= 0
              ? "Offers are not applicable on MRP items"
              : `Minimum eligible order amount is ₹${c.minOrderAmount || 0}`,
        };
      }
      continue;
    }

    const isFreebie = c.offerType === "FREEBIE" || c.discountType === "freebie";
    let cashDiscount = 0;
    let freebieValue = 0;
    let freebieDoc = null;

    if (isFreebie) {
      freebieDoc = c.freebieItemId;
      if (
        !freebieDoc ||
        freebieDoc.isAvailable === false ||
        String(freebieDoc.restaurantId) !== String(restaurantId)
      ) {
        if (normalizedCode) {
          return {
            success: true,
            isValid: false,
            reason: "FREEBIE_UNAVAILABLE",
            message: "Freebie item is currently unavailable",
          };
        }
        continue;
      }
      const unitP = Number(freebieDoc.discountedPrice || freebieDoc.price || 0);
      freebieValue = roundCurrency(unitP * Math.max(1, Number(c.freebieQuantity || 1)));
    } else if (c.discountType === "percentage") {
      cashDiscount = (eligibleSubtotal * c.discountValue) / 100;
      if (c.maxDiscount) cashDiscount = Math.min(cashDiscount, c.maxDiscount);
      cashDiscount = roundCurrency(Math.min(eligibleSubtotal, Math.max(0, cashDiscount)));
    } else {
      cashDiscount = roundCurrency(Math.min(c.discountValue, eligibleSubtotal));
    }

    const savings = isFreebie ? freebieValue : cashDiscount;
    if (savings > chosenBenefit.savings) {
      chosenCoupon = c;
      chosenBenefit = { savings, cashDiscount, freebieValue, freebieDoc };
    }
  }

  if (normalizedCode && !chosenCoupon) {
    return {
      success: true,
      isValid: false,
      reason: "COUPON_NOT_FOUND",
      message: "Invalid or expired coupon",
    };
  }

  if (chosenCoupon) {
    const isFreebie = chosenCoupon.offerType === "FREEBIE" || chosenCoupon.discountType === "freebie";
    discountApplied = chosenBenefit.cashDiscount;
    if (isFreebie && chosenBenefit.freebieDoc) {
      freebieItem = {
        couponId: chosenCoupon._id,
        menuItemId: chosenBenefit.freebieDoc._id,
        name: chosenBenefit.freebieDoc.name,
        quantity: Math.max(1, Number(chosenCoupon.freebieQuantity || 1)),
        price: 0,
        originalPrice: Number(chosenBenefit.freebieDoc.discountedPrice || chosenBenefit.freebieDoc.price || 0),
        isVeg: chosenBenefit.freebieDoc.isVeg !== false,
        isFreebie: true,
      };
    }
    couponSnapshot = {
      couponId: chosenCoupon._id,
      code: chosenCoupon.code,
      offerType: isFreebie ? "FREEBIE" : "PROMO_CODE",
      discountType: chosenCoupon.discountType,
      discountValue: chosenCoupon.discountValue || 0,
      discountApplied,
      freebieItemId: freebieItem?.menuItemId || null,
      freebieName: freebieItem?.name || null,
      freebieQuantity: freebieItem?.quantity || 0,
      freebieValue: chosenBenefit.freebieValue,
      restaurantSharePercent: chosenCoupon.restaurantSharePercent ?? 100,
      platformSharePercent: chosenCoupon.platformSharePercent ?? 0,
      targetAudience: chosenCoupon.targetAudience || "ALL_USERS",
      perUserLimit: chosenCoupon.perUserLimit || null,
      title:
        typeof chosenCoupon.getDisplayTitle === "function"
          ? chosenCoupon.getDisplayTitle(freebieItem?.name)
          : chosenCoupon.code,
    };
  }

  const restCoords = resolveRestaurantCoordinates(restaurant);
  const distanceKm =
    restCoords && deliveryLocation
      ? calculateHaversineKm(restCoords.lat, restCoords.lng, deliveryLocation.lat, deliveryLocation.lng)
      : null;
  const deliveryPricing = computeCustomerDeliveryFee({
    subtotal: roundCurrency(subtotal),
    distanceKm,
    restaurant,
  });
  const pricingSummary = calculateRoundedBillTotals({
    subtotal: roundCurrency(subtotal),
    discountApplied: roundCurrency(discountApplied),
    customerDeliveryFee: deliveryPricing.customerDeliveryFee,
    taxRate: restaurant.taxRate !== undefined ? Number(restaurant.taxRate) : 5,
  });

  const restaurantSnapshot = {
    restaurantId: restaurant._id,
    nameSnapshot: restaurant.name,
    deliveryPricingMode: restaurant.deliveryPricingMode || "DISTANCE_SLAB",
    deliveryRadius: resolveMaxDeliveryRadiusKm(restaurant),
    configuredDeliveryFee: Math.max(0, Math.round(Number(restaurant.deliveryFee || 0))),
    deliveryFee: deliveryPricing.customerDeliveryFee,
    baseDeliveryFee: deliveryPricing.baseDeliveryFee,
    deliverySubsidyAmount: deliveryPricing.subsidyAmount,
    deliverySubsidyBearer: deliveryPricing.subsidyBearer,
    minOrderForFreeDelivery: deliveryPricing.freeDeliveryThreshold,
    freeDeliveryEnabled: restaurant.freeDeliveryEnabled !== false,
    freeDeliveryApplied: deliveryPricing.freeDeliveryApplied,
    distanceKm: deliveryPricing.distanceKm,
    taxRate: restaurant.taxRate !== undefined ? restaurant.taxRate : 5,
    minOrderAmount: restaurant.minOrderAmount || 0,
    deliveryTime: restaurant.deliveryTime || 30,
    address: restaurant.address,
    contact: restaurant.contact,
    coordinates: restCoords,
  };

  return {
    success: true,
    isValid: true,
    isOpen: restaurant.isOpen,
    subtotal: pricingSummary.subtotal,
    eligibleSubtotal: roundCurrency(eligibleSubtotal),
    discountApplied: pricingSummary.discount,
    pricingSummary: {
      ...pricingSummary,
      deliveryPricing,
    },
    verifiedItems,
    freebieItem,
    couponSnapshot,
    restaurantSnapshot,
    isFallback: true,
  };
};

/**
 * Validate Cart via Catalog Microservice with Local DB Fallback
 * Single Source of Truth for Checkout Pricing and Stock.
 */
const validateCart = async ({
  restaurantId,
  items,
  couponCode,
  userId = null,
  couponOptOut = false,
  deliveryLocation = null,
}) => {
  // Normalize items payload for Catalog Service (strip client-tagged freebies; authoritative freebie injected by engine)
  const normalizedItems = (items || [])
    .filter((item) => item && item.isFreebie !== true)
    .map((item) => {
      const varInput = item.variant ?? item.selectedVariant;
      const resolvedVarName =
        item.variantName ||
        (typeof varInput === "string"
          ? varInput
          : varInput && typeof varInput === "object"
            ? varInput.name || varInput.label || varInput.title
            : undefined);
      const rawAddonList = Array.isArray(item.addonNames)
        ? item.addonNames
        : Array.isArray(item.selectedAddons)
          ? item.selectedAddons
          : Array.isArray(item.addons)
            ? item.addons
            : [];
      const seenRemoteAddonKeys = new Set();
      const dedupedAddonNames = [];
      for (const rawAddon of rawAddonList) {
        const trimmed = String(typeof rawAddon === "string" ? rawAddon : rawAddon?.name || rawAddon?.title || rawAddon?.label || "").trim();
        if (!trimmed) continue;
        const lower = trimmed.toLowerCase();
        if (seenRemoteAddonKeys.has(lower)) continue;
        seenRemoteAddonKeys.add(lower);
        dedupedAddonNames.push(trimmed);
      }
      return {
        itemId: item.itemId || item.menuItemId || item._id,
        quantity: item.quantity,
        variantName: typeof resolvedVarName === "string" ? resolvedVarName.trim() : undefined,
        variantId: item.variantId || (varInput && typeof varInput === "object" ? varInput._id || varInput.id : undefined),
        addonNames: dedupedAddonNames,
        specialInstructions: item.specialInstructions || "",
      };
    });

  const targetUrl = `${CATALOG_SERVICE_URL.replace(/\/+$/, "")}/internal/v1/cart/validate`;

  try {
    const { status, data } = await postJson(
      targetUrl,
      {
        restaurantId,
        items: normalizedItems,
        couponCode,
        userId,
        couponOptOut,
        deliveryLocation,
      },
      getInternalSecretHeaders(),
      25000 // 25s timeout to comfortably absorb Render cold starts
    );

    if (status === 200 && data) {
      // Catalog service answered successfully
      return {
        ...data,
        isRemote: true,
      };
    }

    if (status === 400 && data && data.isValid === false) {
      // Legitimate business rejection from Catalog Service
      return data;
    }

    console.warn(`⚠️ [CatalogClient] Catalog service returned status ${status}. Triggering local fallback.`);
    return await localValidateCart({
      restaurantId,
      items: normalizedItems,
      couponCode,
      userId,
      couponOptOut,
      deliveryLocation,
    });
  } catch (err) {
    console.warn(`⚠️ [CatalogClient] Failed to reach Catalog Service at ${targetUrl}: ${err.message}. Triggering local fallback.`);
    return await localValidateCart({
      restaurantId,
      items: normalizedItems,
      couponCode,
      userId,
      couponOptOut,
      deliveryLocation,
    });
  }
};

/**
 * Fetch restaurant document by ownerId via Catalog internal endpoint (fallback to local DB).
 */
const getRestaurantByOwnerId = async (ownerId, phone, name) => {
  if (!ownerId && !phone) return null;
  const params = new URLSearchParams();
  if (phone) params.set("phone", String(phone).trim());
  if (name) params.set("name", String(name).trim());
  const qs = params.toString() ? `?${params.toString()}` : "";
  const lookupKey = ownerId || phone;
  const targetUrl = `${CATALOG_SERVICE_URL.replace(/\/+$/, "")}/internal/v1/restaurant/owner/${encodeURIComponent(String(lookupKey))}${qs}`;
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    const response = await fetch(targetUrl, {
      method: "GET",
      headers: getInternalSecretHeaders(),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    if (response.ok) {
      const json = await response.json();
      if (json?.success && json?.data) return json.data;
    }
  } catch (err) {
    console.warn(`⚠️ [CatalogClient] getRestaurantByOwnerId skipped (${err.message})`);
  }

  const cleanPhone = phone ? String(phone).replace(/^\+91/, '').trim() : null;
  return Restaurant.findOne({
    $or: [
      ...(ownerId ? [{ ownerId }, { createdBy: ownerId }] : []),
      ...(phone ? [
        { "contact.phone": phone },
        { "contact.phone": cleanPhone },
        { "contact.phone": `+91${cleanPhone}` }
      ] : []),
    ],
  }).lean();
};

/**
 * Sync customer review & rating to zewito-catalog-service so Restaurant Portal reflects live reviews.
 */
const syncRestaurantReview = async (restaurantId, reviewPayload) => {
  if (!restaurantId) return null;
  const targetUrl = `${CATALOG_SERVICE_URL.replace(/\/+$/, "")}/internal/v1/restaurant/${encodeURIComponent(String(restaurantId))}/review`;
  try {
    const { status, data } = await postJson(
      targetUrl,
      reviewPayload,
      getInternalSecretHeaders(),
      5000
    );
    return status >= 200 && status < 300 ? data : null;
  } catch (err) {
    console.warn(`⚠️ [CatalogClient] Review sync failed for restaurant ${restaurantId}: ${err.message}`);
    return null;
  }
};

/**
 * Retrieve user's active cart directly from Catalog Service via internal endpoint
 */
const getUserCart = async (userId) => {
  if (!userId) return null;
  const targetUrl = `${CATALOG_SERVICE_URL.replace(/\/+$/, "")}/internal/v1/cart/user/${encodeURIComponent(String(userId))}`;
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 6000);
    const response = await fetch(targetUrl, {
      method: "GET",
      headers: getInternalSecretHeaders(),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    if (!response.ok) return null;
    const body = await response.json();
    return body?.data || null;
  } catch (err) {
    console.warn(`⚠️ [CatalogClient] Failed to fetch cart for user ${userId}: ${err.message}`);
    return null;
  }
};

/**
 * Clear user's active cart in Catalog Service once Core Platform confirms checkout
 */
const clearUserCart = async (userId, expectedUpdatedAt) => {
  if (!userId) return null;
  const targetUrl = `${CATALOG_SERVICE_URL.replace(/\/+$/, "")}/internal/v1/cart/user/${encodeURIComponent(String(userId))}`;
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 6000);
    const response = await fetch(targetUrl, {
      method: "DELETE",
      headers: {
        "Content-Type": "application/json",
        ...getInternalSecretHeaders(),
      },
      body: expectedUpdatedAt ? JSON.stringify({ expectedUpdatedAt }) : undefined,
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    if (!response.ok) return false;
    const result = await response.json();
    return result?.cleared === true;
  } catch (err) {
    console.warn(`⚠️ [CatalogClient] Failed to clear cart for user ${userId}: ${err.message}`);
    return false;
  }
};

module.exports = {
  validateCart,
  localValidateCart,
  getRestaurantByOwnerId,
  syncRestaurantReview,
  getUserCart,
  clearUserCart,
};
