const crypto = require("crypto");
const http = require("http");
const https = require("https");
const { URL } = require("url");
const { LOGISTICS_SERVICE_URL, INTERNAL_SERVICE_SECRET } = require("../config/config");
const { calculateDeliveryEarnings, calculateDistance } = require("./deliveryUtils");

const getInternalSecretHeaders = () =>
  INTERNAL_SERVICE_SECRET ? { "X-Internal-Secret": INTERNAL_SERVICE_SECRET } : {};

/**
 * Universal HTTP POST helper using built-in Node fetch or http/https
 */
const getJson = async (urlStr, headers = {}, timeoutMs = 1500) => {
  if (typeof globalThis.fetch === "function") {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(urlStr, {
        method: "GET",
        headers,
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      const data = await response.json().catch(() => null);
      return { status: response.status, data };
    } catch (err) {
      clearTimeout(timeoutId);
      throw err;
    }
  }

  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(urlStr);
    const transport = parsedUrl.protocol === "https:" ? https : http;
    const req = transport.request(parsedUrl, { method: "GET", headers, timeout: timeoutMs }, (res) => {
      let rawBody = "";
      res.on("data", (chunk) => (rawBody += chunk));
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(rawBody) });
        } catch {
          resolve({ status: res.statusCode, data: null });
        }
      });
    });
    req.on("timeout", () => {
      req.destroy();
      reject(new Error(`GET request to Logistics service timed out after ${timeoutMs}ms`));
    });
    req.on("error", (err) => reject(err));
    req.end();
  });
};

const postJson = async (urlStr, payload, headers = {}, timeoutMs = 4000) => {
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
            resolve({ status: res.statusCode, data: rawBody });
          }
        });
      }
    );

    req.on("timeout", () => {
      req.destroy();
      reject(new Error(`Request to Logistics service timed out after ${timeoutMs}ms`));
    });

    req.on("error", (err) => reject(err));
    req.write(postData);
    req.end();
  });
};

/**
 * Process Rider Delivery Payout via zewito-logistics-service
 *
 * 🛡️ Resilient Microservice Client:
 * 1. Calls zewito-logistics-service (/api/v1/payout/calculate)
const resolveValidCoordPair = (lat, lng) => {
  const nLat = Number(lat);
  const nLng = Number(lng);
  if (!Number.isFinite(nLat) || !Number.isFinite(nLng)) return null;
  if (Math.abs(nLat) <= 0.0001 && Math.abs(nLng) <= 0.0001) return null;
  return { lat: nLat, lng: nLng };
};

const extractOrderCoordinates = (order) => {
  const restCoords =
    resolveValidCoordPair(order?.restaurantId?.coordinates?.lat, order?.restaurantId?.coordinates?.lng) ||
    resolveValidCoordPair(
      order?.restaurantId?.address?.geolocation?.latitude,
      order?.restaurantId?.address?.geolocation?.longitude
    ) ||
    resolveValidCoordPair(order?.route?.restaurantLocation?.lat, order?.route?.restaurantLocation?.lng);

  const custCoords =
    resolveValidCoordPair(order?.deliveryAddress?.coordinates?.lat, order?.deliveryAddress?.coordinates?.lng) ||
    resolveValidCoordPair(order?.deliveryAddress?.latitude, order?.deliveryAddress?.longitude) ||
    resolveValidCoordPair(order?.route?.customerLocation?.lat, order?.route?.customerLocation?.lng);

  return { restCoords, custCoords };
};

const isCodMethod = (method) =>
  ["cod", "cash_on_delivery"].includes(String(method || "").trim().toLowerCase());

/**
 * Credits Delivery Partner Payout & (for COD) isolated COD cash-in-hand ledger via Logistics service
 */
const processOrderDeliveryPayout = async (order, rider) => {
  const { restCoords, custCoords } = extractOrderCoordinates(order);
  try {
    // 1. Resolve aerial delivery distance using canonical Order coordinate shapes
    let distanceKm = parseFloat(order.deliveryInfo?.distance);
    if (!Number.isFinite(distanceKm) || distanceKm <= 0) {
      if (restCoords && custCoords) {
        distanceKm = calculateDistance(restCoords.lat, restCoords.lng, custCoords.lat, custCoords.lng);
      } else {
        distanceKm = 2.0; // Safe operational default when coordinates were missing at order creation
      }
    }

    // 2. Calculate waiting minutes at restaurant
    let waitingMinutes = 0;
    if (order.deliveryInfo?.arrivedAt && order.deliveryInfo?.pickedUpAt) {
      const arrivedTime = new Date(order.deliveryInfo.arrivedAt).getTime();
      const pickedUpTime = new Date(order.deliveryInfo.pickedUpAt).getTime();
      waitingMinutes = Math.max(0, Math.floor((pickedUpTime - arrivedTime) / 60000));
    } else if (order.deliveryInfo?.waitingTime) {
      waitingMinutes = parseInt(order.deliveryInfo.waitingTime, 10) || 0;
    }

    // 3. Generate HMAC service authentication token
    const serviceToken = crypto
      .createHmac("sha256", INTERNAL_SERVICE_SECRET)
      .update("zewito-inter-service-comm")
      .digest("hex");

    const codCollectedAmount = isCodMethod(order.paymentMethod)
      ? Math.round((Number(order.finalAmount || 0)) * 100) / 100
      : 0;

    const payload = {
      orderId: order.orderId || String(order._id),
      partnerId: String(rider._id || rider),
      distanceKm: parseFloat(distanceKm.toFixed(2)),
      waitingMinutes,
      demandCondition: "NORMAL",
      customerTip: parseFloat(order.tip || 0),
      orderIncentive: 0,
      paymentMethod: order.paymentMethod || null,
      codCollectedAmount,
      orderDate:
        order.pickedUpAt ||
        order.deliveryInfo?.pickedUpAt ||
        order.createdAt ||
        undefined,
      pickupLocation: restCoords
        ? { latitude: restCoords.lat, longitude: restCoords.lng }
        : undefined,
      deliveryLocation: custCoords
        ? { latitude: custCoords.lat, longitude: custCoords.lng }
        : undefined,
    };

    const targetUrl = `${LOGISTICS_SERVICE_URL.replace(/\/$/, "")}/api/v1/payout/calculate`;

    console.log(`🏍️ [LogisticsClient] Requesting payout calculation for Order ${order.orderId} at ${targetUrl}...`);

    const response = await postJson(
      targetUrl,
      payload,
      {
        "x-internal-service-token": serviceToken,
        "x-internal-secret": INTERNAL_SERVICE_SECRET,
      },
      4500 // 4.5s timeout
    );

    if (response.status === 200 && response.data && response.data.success) {
      const payoutData = response.data.data || {};
      const resolvedTotalPayout = Number(
        payoutData.total_payout ?? payoutData.totalPayout ?? 0
      );
      console.log(`✅ [LogisticsClient] Payout calculated & wallet credited: ₹${resolvedTotalPayout} for Rider ${rider._id || rider}`);
      return {
        success: true,
        totalPayout: resolvedTotalPayout,
        codCollectedAmount: Number(payoutData.cod_collected_amount ?? codCollectedAmount),
        codLedgerSynced: Boolean(payoutData.cod_ledger_id || response.data.codLedger),
        payoutBreakdown: payoutData,
        source: "zewito-logistics-service",
      };
    }

    console.warn(`⚠️ [LogisticsClient] Unexpected response from logistics (${response.status}):`, response.data);
    throw new Error("Logistics service returned non-200 status");
  } catch (err) {
    console.warn(`⚠️ [LogisticsClient] Microservice call failed (${err.message}). Using resilient local payout engine...`);

    // Resilient Fallback to local official slabs (Never crash order delivery flow!)
    let fallbackDist = parseFloat(order.deliveryInfo?.distance);
    if (!Number.isFinite(fallbackDist) || fallbackDist <= 0) {
      fallbackDist = restCoords && custCoords
        ? calculateDistance(restCoords.lat, restCoords.lng, custCoords.lat, custCoords.lng)
        : 2.0;
    }
    const fallbackEarnings = calculateDeliveryEarnings(fallbackDist, order.finalAmount);

    return {
      success: true,
      totalPayout: fallbackEarnings,
      codCollectedAmount: isCodMethod(order.paymentMethod) ? Number(order.finalAmount || 0) : 0,
      codLedgerSynced: false,
      payoutBreakdown: {
        totalPayout: fallbackEarnings,
        baseFare: 25,
        isFallback: true,
      },
      source: "local-fallback",
    };
  }
};

const forwardGeoping = async ({
  riderId,
  lat,
  lng,
  address = "",
  orderId,
  riderName = "",
  status = "online",
  accuracy,
  accuracyMeters,
  locationConfidence,
}) => {
  if (!LOGISTICS_SERVICE_URL || !riderId) return null;
  const targetUrl = `${LOGISTICS_SERVICE_URL.replace(/\/+$/, "")}/api/v1/tracking/geoping`;
  const resolvedAccuracy = accuracyMeters !== undefined ? accuracyMeters : accuracy;
  try {
    const { status: httpStatus, data } = await postJson(
      targetUrl,
      {
        riderId: String(riderId),
        lat,
        lng,
        address,
        ...(orderId ? { orderId: String(orderId) } : {}),
        ...(resolvedAccuracy !== undefined && resolvedAccuracy !== null
          ? { accuracyMeters: resolvedAccuracy }
          : {}),
        ...(locationConfidence ? { locationConfidence } : {}),
        riderName,
        status,
      },
      getInternalSecretHeaders(),
      2500
    );
    return httpStatus >= 200 && httpStatus < 300 ? data : null;
  } catch (err) {
    console.warn(`⚠️ [LogisticsClient] Geoping forward skipped: ${err.message}`);
    return null;
  }
};

const isNonZeroCoord = (loc) => {
  if (!loc) return false;
  const lat = Number(loc.lat);
  const lng = Number(loc.lng);
  return Number.isFinite(lat) && Number.isFinite(lng) && (Math.abs(lat) > 0.0001 || Math.abs(lng) > 0.0001);
};

const getOrderLiveTracking = async ({ orderId, orderMongoId, riderId } = {}) => {
  if (!LOGISTICS_SERVICE_URL) return null;
  const baseUrl = LOGISTICS_SERVICE_URL.replace(/\/+$/, "");
  const headers = getInternalSecretHeaders();

  const urls = [];
  if (orderId) urls.push(`${baseUrl}/api/v1/tracking/order/${encodeURIComponent(String(orderId))}`);
  if (orderMongoId && String(orderMongoId) !== String(orderId)) {
    urls.push(`${baseUrl}/api/v1/tracking/order/${encodeURIComponent(String(orderMongoId))}`);
  }
  if (riderId) urls.push(`${baseUrl}/api/v1/tracking/rider/${encodeURIComponent(String(riderId))}`);
  if (urls.length === 0) return null;

  const results = await Promise.allSettled(
    urls.map((u) => getJson(u, headers, 1200))
  );

  let best = null;
  let bestTs = -1;
  for (const res of results) {
    if (res.status !== "fulfilled") continue;
    const payload = res.value?.data?.data;
    if (res.value?.status === 200 && isNonZeroCoord(payload)) {
      const ts = payload.updatedAt ? new Date(payload.updatedAt).getTime() : 0;
      if (!best || ts > bestTs) {
        best = {
          lat: Number(payload.lat),
          lng: Number(payload.lng),
          address: payload.address || "",
          updatedAt: payload.updatedAt || new Date().toISOString(),
        };
        bestTs = Number.isFinite(ts) ? ts : 0;
      }
    }
  }
  return best;
};

/**
 * Fetches nearby active riders from zewito-logistics-service within `radiusKm`.
 * Best-effort helper with a 1200ms timeout; returns [] on any failure.
 */
const getNearbyRiders = async ({ lat, lng, radiusKm = 5 } = {}) => {
  if (!LOGISTICS_SERVICE_URL) return [];
  const numericLat = Number(lat);
  const numericLng = Number(lng);
  if (!Number.isFinite(numericLat) || !Number.isFinite(numericLng)) return [];
  if (Math.abs(numericLat) <= 0.0001 && Math.abs(numericLng) <= 0.0001) return [];

  const radius = Number.isFinite(Number(radiusKm)) && Number(radiusKm) > 0 ? Number(radiusKm) : 5;
  const baseUrl = LOGISTICS_SERVICE_URL.replace(/\/+$/, "");
  const targetUrl = `${baseUrl}/api/v1/tracking/nearby-riders?lat=${encodeURIComponent(numericLat)}&lng=${encodeURIComponent(numericLng)}&radiusKm=${encodeURIComponent(radius)}`;

  try {
    if (typeof globalThis.fetch === "function") {
      const response = await fetch(targetUrl, {
        method: "GET",
        headers: getInternalSecretHeaders(),
        signal: AbortSignal.timeout(1200),
      });
      if (!response.ok) return [];
      const data = await response.json().catch(() => null);
      return Array.isArray(data?.riders)
        ? data.riders
        : Array.isArray(data?.data)
          ? data.data
          : [];
    }

    const { status: httpStatus, data } = await getJson(targetUrl, getInternalSecretHeaders(), 1200);
    if (httpStatus < 200 || httpStatus >= 300) return [];
    return Array.isArray(data?.riders)
      ? data.riders
      : Array.isArray(data?.data)
        ? data.data
        : [];
  } catch (err) {
    console.warn(`⚠️ [LogisticsClient] getNearbyRiders failed: ${err.message}`);
    return [];
  }
};

module.exports = {
  processOrderDeliveryPayout,
  forwardGeoping,
  getOrderLiveTracking,
  getNearbyRiders,
};
