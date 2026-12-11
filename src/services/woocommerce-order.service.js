import { importStoreOrder, joinAddress, money, text, verifyBase64Hmac } from "./store-order.service.js";

export const WOOCOMMERCE_SOURCE = "woocommerce";

// Verifies WooCommerce's X-WC-Webhook-Signature header against the raw body.
export const verifyWooSignature = verifyBase64Hmac;

// Normalizes a store URL to "https://host[/path]" (lowercase host, no trailing
// slash). Returns null when it is not a valid http(s) URL.
export function normalizeSiteUrl(value) {
	let raw = text(value);
	if (!raw) return null;
	if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
	let url;
	try {
		url = new URL(raw);
	} catch {
		return null;
	}
	if (!["http:", "https:"].includes(url.protocol) || !url.hostname.includes(".")) return null;
	const path = url.pathname.replace(/\/+$/, "");
	return `${url.protocol}//${url.host.toLowerCase()}${path}`;
}

// Host of a URL without "www.", for comparing X-WC-Webhook-Source to the saved site.
export function siteHost(value) {
	const normalized = normalizeSiteUrl(value);
	if (!normalized) return "";
	return new URL(normalized).hostname.replace(/^www\./, "");
}

// Statuses meaning the order is confirmed and needs delivery. "pending" is an
// unpaid online checkout that may never complete, so it is not imported yet;
// it arrives later through order.updated once it moves to "processing".
const IMPORT_STATUSES = new Set(["processing", "completed", "on-hold"]);

export function shouldImport(wooOrder) {
	return IMPORT_STATUSES.has(text(wooOrder?.status).toLowerCase());
}

// Cash the driver collects at the door: the full total for cash on delivery
// and unpaid methods (e.g. bank transfer), 0 when the customer paid online.
export function amountToCollect(wooOrder) {
	const total = money(wooOrder.total) ?? 0;
	if (text(wooOrder.payment_method).toLowerCase() === "cod") return total;
	if (wooOrder.date_paid || wooOrder.date_paid_gmt) return 0;
	return total;
}

// Maps a WooCommerce order (REST API v3 shape) to the legacy abbreviated order
// shape that buildOrderCreateData() accepts. Never throws for missing customer
// data: the order is always created and the admin can fix details afterwards.
export function mapWooOrder(wooOrder, { merchantUsername, id, deliveryCharge }) {
	const billing = wooOrder.billing || {};
	const shipping = wooOrder.shipping || {};
	// Use the shipping address when one was entered, otherwise billing.
	const place = text(shipping.address_1) || text(shipping.city) ? shipping : billing;

	const firstName = text(shipping.first_name) || text(billing.first_name) || "Website customer";
	const lastName = text(shipping.first_name) ? text(shipping.last_name) : text(billing.last_name);
	const phone = text(shipping.phone) || text(billing.phone) || "N/A";

	const city = text(place.city);
	const address = joinAddress(
		[place.address_1, place.address_2],
		city,
		`Address not provided (website order #${text(String(wooOrder.number ?? "")) || wooOrder.id})`,
	);

	return {
		id,
		m: merchantUsername,
		c: {
			f: firstName.slice(0, 100),
			l: lastName.slice(0, 100),
			p: phone,
			loc: { d: text(place.state), cty: city, a: address },
		},
		pr: { t: amountToCollect(wooOrder), d: deliveryCharge },
		s: 1,
		cb: WOOCOMMERCE_SOURCE,
	};
}

// Creates the GoDelivery order for a verified WooCommerce webhook.
export function createOrderFromWoo(connection, wooOrder) {
	const shipping = wooOrder?.shipping || {};
	const billing = wooOrder?.billing || {};
	return importStoreOrder({
		source: WOOCOMMERCE_SOURCE,
		label: "WooCommerce",
		merchantId: connection.merchantId,
		externalId: wooOrder?.id,
		regions: [shipping.city, shipping.state, billing.city, billing.state],
		mapOrder: (ctx) => mapWooOrder(wooOrder, ctx),
		historyMeta: {
			wooOrder: text(String(wooOrder?.number ?? "")) || String(wooOrder?.id ?? ""),
			wooStatus: text(wooOrder?.status) || null,
			paymentMethod: text(wooOrder?.payment_method_title) || text(wooOrder?.payment_method) || null,
			wooTotal: text(String(wooOrder?.total ?? "")) || null,
			customerNote: text(wooOrder?.customer_note).slice(0, 1000) || null,
		},
	});
}
