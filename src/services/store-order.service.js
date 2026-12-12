import crypto from "node:crypto";
import prisma from "../config/prisma.js";
import { buildOrderCreateData } from "../controllers/order/mappers.js";
import { generateOrderId } from "./order-id.service.js";
import { orderEvents } from "./notification-events.service.js";
import { notifyOrdersChanged } from "./merchant-webhook.service.js";
import { notifications } from "./notification.service.js";

// Shared pieces of the online-store integrations (Shopify, WooCommerce).

export const text = (value) => (typeof value === "string" ? value.trim() : "");

export const money = (value) => {
	if (value === null || value === undefined || value === "") return null;
	const n = Number(value);
	return Number.isFinite(n) ? Math.max(0, n) : null;
};

// Verifies a base64 HMAC-SHA256 signature of the raw request body. Shopify
// (X-Shopify-Hmac-Sha256) and WooCommerce (X-WC-Webhook-Signature) both use it.
export function verifyBase64Hmac(rawBody, secret, headerValue) {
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

function regionKey(value) {
	return text(value).toLowerCase().replace(/[^a-z0-9؀-ۿ]/g, "");
}

// Delivery charge comes from the merchant's own configured regions, never from
// the store's shipping line. Unknown region -> 0 (the order is still created).
export function pickDeliveryCharge(charges, ...candidates) {
	const byRegion = new Map(charges.map((c) => [regionKey(c.region), Number(c.price) || 0]));
	for (const candidate of candidates) {
		const key = regionKey(candidate);
		if (key && byRegion.has(key)) return byRegion.get(key);
	}
	return 0;
}

// Joins address lines and appends the city when it is not already in them.
// Falls back to a placeholder so the order is still created.
export function joinAddress(lines, city, placeholder) {
	let address = lines.map(text).filter(Boolean).join(", ");
	const c = text(city);
	if (c && !address.toLowerCase().includes(c.toLowerCase())) address = [address, c].filter(Boolean).join(", ");
	return (address || placeholder).slice(0, 500);
}

// Creates the GoDelivery order for a verified store webhook.
//   source:       "shopify" | "woocommerce" (stored as Order.externalSource)
//   externalId:   the store's own order id (dedupe key)
//   regions:      candidate region names used to pick the delivery charge
//   mapOrder:     ({ merchantUsername, id, deliveryCharge }) -> legacy order shape
//   historyMeta:  extra metadata saved on the creation history entry
// Returns { created }, { duplicate } or { skipped }.
export async function importStoreOrder({ source, label, merchantId, externalId, regions, mapOrder, historyMeta }) {
	externalId = String(externalId ?? "");
	if (!externalId) return { skipped: "missing order id" };

	const existing = await prisma.order.findUnique({
		where: { externalSource_externalId: { externalSource: source, externalId } },
		select: { id: true },
	});
	if (existing) return { duplicate: true, orderId: existing.id };

	const merchant = await prisma.user.findUnique({
		where: { id: merchantId },
		select: { username: true, blocked: true, deliveryCharges: { select: { region: true, price: true } } },
	});
	if (!merchant || merchant.blocked) return { skipped: "merchant unavailable" };

	const deliveryCharge = pickDeliveryCharge(merchant.deliveryCharges, ...regions);
	const id = await generateOrderId(merchantId);
	const orderData = mapOrder({ merchantUsername: merchant.username, id, deliveryCharge });

	const createInfo = await buildOrderCreateData(orderData, { merchantId, status: "NEW", createdBy: source });
	if (createInfo.error) return { skipped: createInfo.error };

	const historyEntry = {
		orderId: id,
		actionType: "creation",
		newValue: orderData,
		performedBy: source,
		metadata: { message: `Order imported from ${label}`, ...historyMeta },
	};

	try {
		const [order] = await prisma.$transaction([
			prisma.order.create({ data: { ...createInfo.data, externalSource: source, externalId } }),
			prisma.orderHistory.create({ data: historyEntry }),
		]);
		notifications.afterCommit(orderEvents(null, order, { createdByMerchant: true }));
		notifyOrdersChanged(order.id);
		return { created: true, orderId: order.id };
	} catch (error) {
		// A concurrent retry of the same webhook won the race.
		if (error.code === "P2002") return { duplicate: true };
		throw error;
	}
}
