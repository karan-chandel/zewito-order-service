const { test } = require("node:test");
const assert = require("node:assert/strict");
const catalogClient = require("../src/utils/catalogClient");
const { buildOrderItems } = require("../src/services/orderPricingService");

test("order snapshot uses the catalog-verified isVeg value, not the client value", async (context) => {
  const originalFetch = global.fetch;
  let checkoutPayload;
  context.after(() => {
    global.fetch = originalFetch;
  });

  global.fetch = async (_url, options) => {
    checkoutPayload = JSON.parse(options.body);
    return {
      status: 200,
      json: async () => ({
        success: true,
        isValid: true,
        subtotal: 100,
        eligibleSubtotal: 100,
        discountApplied: 0,
        verifiedItems: [
          {
            itemId: "menu-item-id",
            nameSnapshot: "Verified menu item",
            isVeg: false,
            finalUnitTotal: 100,
            quantity: 1,
            itemLineTotal: 100,
          },
        ],
        restaurantSnapshot: { deliveryFee: 0, taxRate: 0 },
      }),
    };
  };

  const validation = await catalogClient.validateCart({
    restaurantId: "restaurant-id",
    items: [
      {
        itemId: "menu-item-id",
        quantity: 1,
        isVeg: true,
        selectedVariant: { label: " Large " },
        selectedAddons: [{ title: " Extra Cheese " }],
      },
    ],
  });
  const orderItems = buildOrderItems(validation.verifiedItems);

  assert.equal(Object.prototype.hasOwnProperty.call(checkoutPayload.items[0], "isVeg"), false);
  assert.equal(checkoutPayload.items[0].variantName, "Large");
  assert.deepEqual(checkoutPayload.items[0].addonNames, ["Extra Cheese"]);
  assert.equal(orderItems[0].isVeg, false);
});
