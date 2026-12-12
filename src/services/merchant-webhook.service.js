import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import prisma from "../config/prisma.js";
import { statusEnumToNumber, statusNames } from "../utils/orderStatus.js";
import { publicTrackingUrl } from "./communication/templates.js";

// Order status webhooks for a merchant's own system.
//
// Every status change writes a WebhookDelivery row (an outbox) and a worker
// POSTs it, retrying with backoff until the merchant answers 2xx. Rows are
// written after the order's own transaction commits, so a delivery never
// reports a change that was rolled back. Call notifyOrdersChanged(ids) after
// any write that may change an order's status; it compares against the last
// status sent, so calling it when nothing changed is harmless.

const EVENT_STATUS_CHANGED = "order.status_changed";
const EVENT_PING = "ping";

const REQUEST_TIMEOUT_MS = 10 * 1000;
const WORKER_INTERVAL_MS = 30 * 1000;
const BATCH_SIZE = 20;
const STUCK_SENDING_MS = 5 * 60 * 1000;
// Delay before attempt N+1, after attempt N failed. 8 attempts over ~1.5 days.
const RETRY_DELAYS_MS = [60e3, 5 * 60e3, 30 * 60e3, 2 * 3600e3, 6 * 3600e3, 12 * 3600e3, 24 * 3600e3];
const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

// Stable, lowercase names for the API. Index = legacy numeric status code.
const STATUS_SLUGS = {
	WAREHOUSE: "warehouse",
	NEW: "new",
	Picked_up: "picked_up",
	DELIVERED: "delivered",
	Canceled: "cancelled",
	Paid: "paid",
	COLLECTED: "collected",
};

// What the end customer should see. Collected/Paid are money moving between
// GoDelivery, the driver and the merchant: to the customer it is delivered.
const CUSTOMER_STATUS = {
	NEW: "order_received",
	WAREHOUSE: "at_warehouse",
	Picked_up: "out_for_delivery",
	DELIVERED: "delivered",
	COLLECTED: "delivered",
	Paid: "delivered",
	Canceled: "cancelled",
};

const isProduction = () => process.env.NODE_ENV === "production";

// ─── URL safety ─────────────────────────────────────────────────────────────
// The URL is chosen by the merchant, so never let it point at our own network.

const blockedV4 = new net.BlockList();
for (const [address, prefix] of [
	["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
	["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16],
	["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4],
]) blockedV4.addSubnet(address, prefix, "ipv4");

const blockedV6 = new net.BlockList();
for (const [address, prefix] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]]) {
	blockedV6.addSubnet(address, prefix, "ipv6");
}

function isBlockedAddress(address) {
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
	if (mapped) address = mapped[1];
	const family = net.isIP(address);
	if (family === 4) return blockedV4.check(address, "ipv4");
	if (family === 6) return blockedV6.check(address, "ipv6");
	return true;
}

// Returns { url } or { error } for a URL a merchant typed in.
function validateWebhookUrl(raw) {
	const value = String(raw ?? "").trim();
	if (!value || value.length > 500) return { error: "Enter the URL that should receive order updates" };
	let url;
	try {
		url = new URL(value);
	} catch {
		return { error: "That is not a valid URL" };
	}
	const allowHttp = !isProduction();
	if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) {
		return { error: "The webhook URL must start with https://" };
	}
	if (url.username || url.password) return { error: "The URL must not contain a username or password" };
	if (isProduction()) {
		const host = url.hostname.replace(/^\[|\]$/g, "");
		if (host === "localhost" || host.endsWith(".localhost") || (net.isIP(host) && isBlockedAddress(host))) {
			return { error: "The URL must be a public internet address" };
		}
	}
	url.hash = "";
	return { url: url.toString() };
}

// Checked on every send, because DNS can change after the URL was saved.
async function assertPublicDestination(url) {
	if (!isProduction()) return;
	const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
	const addresses = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
	if (!addresses.length || addresses.some(({ address }) => isBlockedAddress(address))) {
		throw new Error("URL resolves to a private network address");
	}
}

// ─── Payloads ───────────────────────────────────────────────────────────────

function orderStatusData(order) {
	const code = statusEnumToNumber[order.status];
	return {
		order_id: order.id,
		reference: order.externalId ?? null,
		status: STATUS_SLUGS[order.status] ?? String(order.status).toLowerCase(),
		status_code: code ?? null,
		status_label: statusNames[code] ?? order.status,
		customer_status: CUSTOMER_STATUS[order.status] ?? "order_received",
		status_updated_at: (order.statusUpdatedAt ?? new Date()).toISOString(),
		tracking_url: publicTrackingUrl(process.env.APP_URL, order.id),
	};
}

function signPayload(secret, timestamp, body) {
	return crypto.createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

// ─── Enqueue ────────────────────────────────────────────────────────────────

async function enqueueStatusChanges(orderIds) {
	const ids = [...new Set(orderIds.filter(Boolean).map(String))];
	if (!ids.length) return;

	const orders = await prisma.order.findMany({
		where: { id: { in: ids }, merchant: { merchantWebhook: { enabled: true } } },
		select: { id: true, merchantId: true, status: true, statusUpdatedAt: true, externalId: true },
	});
	if (!orders.length) return;

	let queued = 0;
	for (const order of orders) {
		const last = await prisma.webhookDelivery.findFirst({
			where: { orderId: order.id, event: EVENT_STATUS_CHANGED },
			orderBy: { createdAt: "desc" },
			select: { orderStatus: true },
		});
		if (last?.orderStatus === order.status) continue;

		const id = crypto.randomUUID();
		await prisma.$transaction([
			// Only the newest status matters; don't deliver a stale one after it.
			prisma.webhookDelivery.updateMany({
				where: { orderId: order.id, event: EVENT_STATUS_CHANGED, status: "PENDING" },
				data: { status: "SUPERSEDED" },
			}),
			prisma.webhookDelivery.create({
				data: {
					id,
					merchantId: order.merchantId,
					orderId: order.id,
					event: EVENT_STATUS_CHANGED,
					orderStatus: order.status,
					payload: {
						id,
						event: EVENT_STATUS_CHANGED,
						created_at: new Date().toISOString(),
						data: orderStatusData(order),
					},
				},
			}),
		]);
		queued += 1;
	}
	if (queued) kickWorker();
}

// Fire-and-forget: a webhook problem must never fail the order request.
function notifyOrdersChanged(orderIds) {
	const ids = Array.isArray(orderIds) ? orderIds : [orderIds];
	void enqueueStatusChanges(ids).catch((error) => {
		console.error("merchant webhook enqueue failed", { message: error?.message });
	});
}

// ─── Delivery ───────────────────────────────────────────────────────────────

// POSTs one payload. Returns { ok, statusCode, error }.
async function postWebhook(webhook, payload) {
	const body = JSON.stringify(payload);
	const timestamp = Math.floor(Date.now() / 1000);
	try {
		await assertPublicDestination(webhook.url);
		const res = await fetch(webhook.url, {
			method: "POST",
			redirect: "manual",
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			headers: {
				"Content-Type": "application/json",
				"User-Agent": "GoDelivery-Webhooks/1.0",
				"X-GoDelivery-Event": payload.event,
				"X-GoDelivery-Delivery": payload.id,
				"X-GoDelivery-Timestamp": String(timestamp),
				"X-GoDelivery-Signature": `sha256=${signPayload(webhook.secret, timestamp, body)}`,
			},
			body,
		});
		await res.body?.cancel().catch(() => {});
		if (res.status >= 200 && res.status < 300) return { ok: true, statusCode: res.status };
		return { ok: false, statusCode: res.status, error: `HTTP ${res.status}` };
	} catch (error) {
		const message = error?.name === "TimeoutError" ? "Timed out after 10 seconds" : error?.message || "Request failed";
		return { ok: false, statusCode: null, error: message.slice(0, 300) };
	}
}

async function deliver(delivery) {
	const webhook = await prisma.merchantWebhook.findUnique({ where: { merchantId: delivery.merchantId } });
	if (!webhook || !webhook.enabled) {
		await prisma.webhookDelivery.update({
			where: { id: delivery.id },
			data: { status: "FAILED", lastError: "Webhook removed or paused" },
		});
		return;
	}

	const result = await postWebhook(webhook, delivery.payload);
	const attempts = delivery.attempts + 1;
	if (result.ok) {
		await prisma.webhookDelivery.update({
			where: { id: delivery.id },
			data: { status: "SUCCEEDED", attempts, lastStatusCode: result.statusCode, lastError: null, deliveredAt: new Date() },
		});
		return;
	}
	const giveUp = attempts >= MAX_ATTEMPTS;
	await prisma.webhookDelivery.update({
		where: { id: delivery.id },
		data: {
			status: giveUp ? "FAILED" : "PENDING",
			attempts,
			lastStatusCode: result.statusCode,
			lastError: result.error,
			nextAttemptAt: giveUp ? undefined : new Date(Date.now() + RETRY_DELAYS_MS[attempts - 1]),
		},
	});
}

let running = false;
let rerun = false;

async function processDueDeliveries() {
	if (running) {
		rerun = true;
		return;
	}
	running = true;
	try {
		do {
			rerun = false;
			// A crash mid-send leaves rows in SENDING; put them back in the queue.
			await prisma.webhookDelivery.updateMany({
				where: { status: "SENDING", updatedAt: { lt: new Date(Date.now() - STUCK_SENDING_MS) } },
				data: { status: "PENDING" },
			});
			const due = await prisma.webhookDelivery.findMany({
				where: { status: "PENDING", nextAttemptAt: { lte: new Date() } },
				orderBy: { createdAt: "asc" },
				take: BATCH_SIZE,
			});
			for (const delivery of due) {
				// Claim it, so a second app instance can't send the same row.
				const claimed = await prisma.webhookDelivery.updateMany({
					where: { id: delivery.id, status: "PENDING" },
					data: { status: "SENDING" },
				});
				if (!claimed.count) continue;
				await deliver(delivery).catch((error) => {
					console.error("merchant webhook delivery failed", { id: delivery.id, message: error?.message });
				});
			}
			if (due.length === BATCH_SIZE) rerun = true;
		} while (rerun);
	} catch (error) {
		console.error("merchant webhook worker failed", { message: error?.message });
	} finally {
		running = false;
	}
}

function kickWorker() {
	void processDueDeliveries();
}

let workerTimer = null;
function startWebhookWorker() {
	if (workerTimer) return;
	workerTimer = setInterval(kickWorker, WORKER_INTERVAL_MS);
	workerTimer.unref?.();
	kickWorker();
}

// ─── Merchant settings ──────────────────────────────────────────────────────

const newWebhookSecret = () => `whsec_${crypto.randomBytes(24).toString("hex")}`;

function serializeWebhook(webhook) {
	if (!webhook) return { configured: false };
	return { configured: true, url: webhook.url, secret: webhook.secret, enabled: webhook.enabled };
}

// Sends a signed "ping" right away so the merchant can check their endpoint.
async function sendTestPing(merchantId) {
	const webhook = await prisma.merchantWebhook.findUnique({ where: { merchantId } });
	if (!webhook) return { ok: false, error: "Save a webhook URL first" };
	const id = crypto.randomUUID();
	return postWebhook(webhook, {
		id,
		event: EVENT_PING,
		created_at: new Date().toISOString(),
		data: { message: "Test delivery from GoDelivery" },
	});
}

async function recentDeliveries(merchantId, limit = 20) {
	const rows = await prisma.webhookDelivery.findMany({
		where: { merchantId },
		orderBy: { createdAt: "desc" },
		take: limit,
		select: {
			id: true, orderId: true, event: true, orderStatus: true, status: true, attempts: true,
			lastStatusCode: true, lastError: true, nextAttemptAt: true, deliveredAt: true, createdAt: true,
		},
	});
	return rows.map((row) => ({ ...row, orderStatus: STATUS_SLUGS[row.orderStatus] ?? row.orderStatus }));
}

// Puts a failed delivery back in the queue (e.g. after the merchant fixed their server).
async function retryDelivery(merchantId, deliveryId) {
	// Never resend an old status once a newer one exists for the same order.
	const delivery = await prisma.webhookDelivery.findFirst({ where: { id: deliveryId, merchantId } });
	if (delivery?.orderId) {
		const newer = await prisma.webhookDelivery.count({
			where: { orderId: delivery.orderId, event: delivery.event, createdAt: { gt: delivery.createdAt } },
		});
		if (newer) return false;
	}
	const result = await prisma.webhookDelivery.updateMany({
		where: { id: deliveryId, merchantId, status: "FAILED" },
		data: { status: "PENDING", attempts: 0, nextAttemptAt: new Date() },
	});
	if (result.count) kickWorker();
	return result.count > 0;
}

export {
	STATUS_SLUGS,
	CUSTOMER_STATUS,
	validateWebhookUrl,
	isBlockedAddress,
	signPayload,
	orderStatusData,
	notifyOrdersChanged,
	processDueDeliveries,
	startWebhookWorker,
	newWebhookSecret,
	serializeWebhook,
	sendTestPing,
	recentDeliveries,
	retryDelivery,
};
