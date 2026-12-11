import crypto from "node:crypto";
import prisma from "../config/prisma.js";
import { buildOrderCreateData } from "../controllers/order/mappers.js";
import { generateOrderId } from "./order-id.service.js";
import { orderEvents } from "./notification-events.service.js";
import { notifications } from "./notification.service.js";

export const SHOPIFY_SOURCE = "shopify";
export const SHOP_DOMAIN_PATTERN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i;

// Verifies Shopify's X-Shopify-Hmac-Sha256 header against the raw request body.
export function verifyShopifyHmac(rawBody, secret, headerValue) {
	if (!rawBody || !secret || typeof headerValue !== "string" || !headerValue) return false;
	const expected = crypto.createHmac("sha256", secret).update(rawBody).digest();
	let received;
	try {
		received = Buffer.from(headerValue, "base64");
	} catch {
		return false;
	}
	return received.length === expected.length && crypto.timingSafeEqual(received, expected);
}

const text = (value) => (typeof value === "string" ? value.trim() : "");

function regionKey(value) {
	return text(value).toLowerCase().replace(/[^a-z0-9\u0600-\u06ff]/g, "");
}

// Delivery charge comes from the merchant's own configured regions, never from
// Shopify's shipping line. Unknown region -> 0 (the order is still created).
export function pickDeliveryCharge(charges, ...candidates) {
	const byRegion = new Map(charges.map((c) => [regionKey(c.region), Number(c.price) || 0]));
	for (const candidate of candidates) {
		const key = regionKey(candidate);
		if (key && byRegion.has(key)) return byRegion.get(key);
	}
	return 0;
}

// Shopify financial statuses meaning the customer already paid online (or the
// card is authorized), so the driver must not collect the order total again.
const PREPAID_STATUSES = new Set(["paid", "authorized", "partially_refunded", "refunded"]);

const money = (value) => {
	const n = Number(value);
	return Number.isFinite(n) ? Math.max(0, n) : null;
};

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
	const province = text(ship.province);
	let address = [text(ship.address1), text(ship.address2)].filter(Boolean).join(", ");
	if (city && !address.toLowerCase().includes(city.toLowerCase())) address = [address, city].filter(Boolean).join(", ");
	if (!address) address = `Address not provided (Shopify ${text(shopifyOrder.name) || shopifyOrder.id})`;

	const total = amountToCollect(shopifyOrder);

	return {
		id,
		m: merchantUsername,
		c: {
			f: firstName.slice(0, 100),
			l: lastName.slice(0, 100),
			p: phone,
			loc: { d: province, cty: city, a: address.slice(0, 500) },
		},
		pr: { t: total, d: deliveryCharge },
		s: 1,
		cb: "shopify",
	};
}

// Creates the GoDelivery order for a verified Shopify webhook. Returns
// { duplicate: true } when this Shopify order was already imported.
export async function createOrderFromShopify(connection, shopifyOrder) {
	const externalId = String(shopifyOrder?.id ?? "");
	if (!externalId) return { skipped: "missing order id" };

	const existing = await prisma.order.findUnique({
		where: { externalSource_externalId: { externalSource: SHOPIFY_SOURCE, externalId } },
		select: { id: true },
	});
	if (existing) return { duplicate: true, orderId: existing.id };

	const merchant = await prisma.user.findUnique({
		where: { id: connection.merchantId },
		select: { username: true, blocked: true, deliveryCharges: { select: { region: true, price: true } } },
	});
	if (!merchant || merchant.blocked) return { skipped: "merchant unavailable" };

	const ship = shopifyOrder.shipping_address || {};
	const deliveryCharge = pickDeliveryCharge(merchant.deliveryCharges, ship.city, ship.province);
	const id = await generateOrderId(connection.merchantId);
	const orderData = mapShopifyOrder(shopifyOrder, { merchantUsername: merchant.username, id, deliveryCharge });

	const createInfo = await buildOrderCreateData(orderData, {
		merchantId: connection.merchantId,
		status: "NEW",
		createdBy: "shopify",
	});
	if (createInfo.error) return { skipped: createInfo.error };

	const historyEntry = {
		orderId: id,
		actionType: "creation",
		newValue: orderData,
		performedBy: "shopify",
		metadata: {
			message: "Order imported from Shopify",
			shopifyOrder: text(shopifyOrder.name) || externalId,
			financialStatus: text(shopifyOrder.financial_status) || null,
			shopifyTotal: text(String(shopifyOrder.total_price ?? "")) || null,
		},
	};

	try {
		const [order] = await prisma.$transaction([
			prisma.order.create({
				data: { ...createInfo.data, externalSource: SHOPIFY_SOURCE, externalId },
			}),
			prisma.orderHistory.create({ data: historyEntry }),
		]);
		notifications.afterCommit(orderEvents(null, order, { createdByMerchant: true }));
		return { created: true, orderId: order.id };
	} catch (error) {
		// A concurrent retry of the same webhook won the race.
		if (error.code === "P2002") return { duplicate: true };
		throw error;
	}
}
