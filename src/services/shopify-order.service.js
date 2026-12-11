import { importStoreOrder, joinAddress, money, pickDeliveryCharge, text, verifyBase64Hmac } from "./store-order.service.js";

export { pickDeliveryCharge };

export const SHOPIFY_SOURCE = "shopify";
export const SHOP_DOMAIN_PATTERN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i;

// Verifies Shopify's X-Shopify-Hmac-Sha256 header against the raw request body.
export const verifyShopifyHmac = verifyBase64Hmac;

// Shopify financial statuses meaning the customer already paid online (or the
// card is authorized), so the driver must not collect the order total again.
const PREPAID_STATUSES = new Set(["paid", "authorized", "partially_refunded", "refunded"]);

// Cash the driver collects at the door: 0 for prepaid orders, the outstanding
// balance for partially paid ones, the full total for cash-on-delivery.
export function amountToCollect(shopifyOrder) {
	const status = text(shopifyOrder.financial_status).toLowerCase();
	if (PREPAID_STATUSES.has(status)) return 0;
	const outstanding = money(shopifyOrder.total_outstanding);
	if (outstanding !== null) return outstanding;
	return money(shopifyOrder.total_price) ?? 0;
}

// Maps a Shopify `orders/create` payload to the legacy abbreviated order shape
// that buildOrderCreateData() accepts. Never throws for missing customer data:
// the order is always created and the admin can fix details afterwards.
export function mapShopifyOrder(shopifyOrder, { merchantUsername, id, deliveryCharge }) {
	const ship = shopifyOrder.shipping_address || shopifyOrder.billing_address || {};
	const customer = shopifyOrder.customer || {};

	const firstName = text(ship.first_name) || text(customer.first_name) || text(ship.name) || "Shopify customer";
	const lastName = text(ship.last_name) || text(customer.last_name);
	const phone = text(ship.phone) || text(customer.phone) || text(shopifyOrder.phone) || "N/A";

	const city = text(ship.city);
	const address = joinAddress(
		[ship.address1, ship.address2],
		city,
		`Address not provided (Shopify ${text(shopifyOrder.name) || shopifyOrder.id})`,
	);

	return {
		id,
		m: merchantUsername,
		c: {
			f: firstName.slice(0, 100),
			l: lastName.slice(0, 100),
			p: phone,
			loc: { d: text(ship.province), cty: city, a: address },
		},
		pr: { t: amountToCollect(shopifyOrder), d: deliveryCharge },
		s: 1,
		cb: SHOPIFY_SOURCE,
	};
}

// Creates the GoDelivery order for a verified Shopify webhook. Returns
// { duplicate: true } when this Shopify order was already imported.
export function createOrderFromShopify(connection, shopifyOrder) {
	const ship = shopifyOrder?.shipping_address || {};
	return importStoreOrder({
		source: SHOPIFY_SOURCE,
		label: "Shopify",
		merchantId: connection.merchantId,
		externalId: shopifyOrder?.id,
		regions: [ship.city, ship.province],
		mapOrder: (ctx) => mapShopifyOrder(shopifyOrder, ctx),
		historyMeta: {
			shopifyOrder: text(shopifyOrder?.name) || String(shopifyOrder?.id ?? ""),
			financialStatus: text(shopifyOrder?.financial_status) || null,
			shopifyTotal: text(String(shopifyOrder?.total_price ?? "")) || null,
		},
	});
}
