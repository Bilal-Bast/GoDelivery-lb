import prisma from "../config/prisma.js";
import { createKey, listKeys, revokeKey } from "../services/merchant-api-key.service.js";
import {
	newWebhookSecret,
	recentDeliveries,
	retryDelivery,
	sendTestPing,
	serializeWebhook,
	validateWebhookUrl,
} from "../services/merchant-webhook.service.js";

// Merchant "WordPress + API" settings: API keys and the order status webhook.
// Session (cookie) auth only — API keys themselves are refused here by
// authMiddleware, so a leaked key cannot mint more keys or move the webhook.

export async function getApiSettings(req, res) {
	const [keys, webhook] = await Promise.all([
		listKeys(req.user.id),
		prisma.merchantWebhook.findUnique({ where: { merchantId: req.user.id } }),
	]);
	res.json({ keys, webhook: serializeWebhook(webhook) });
}

export async function createApiKey(req, res) {
	const name = String(req.body?.name ?? "").trim().slice(0, 60) || "API key";
	try {
		const { key, plaintext } = await createKey(req.user.id, name);
		res.status(201).json({ key, apiKey: plaintext });
	} catch (error) {
		if (error.status === 400) return res.status(400).json({ error: error.message });
		throw error;
	}
}

export async function deleteApiKey(req, res) {
	const revoked = await revokeKey(req.user.id, String(req.params.id));
	if (!revoked) return res.status(404).json({ error: "API key not found" });
	res.json({ revoked: true });
}

export async function saveWebhook(req, res) {
	const { url, error } = validateWebhookUrl(req.body?.url);
	if (error) return res.status(400).json({ error });

	const data = { url };
	if (typeof req.body?.enabled === "boolean") data.enabled = req.body.enabled;

	const webhook = await prisma.merchantWebhook.upsert({
		where: { merchantId: req.user.id },
		update: data,
		create: { ...data, merchantId: req.user.id, secret: newWebhookSecret() },
	});
	res.json(serializeWebhook(webhook));
}

export async function regenerateWebhookSecret(req, res) {
	const existing = await prisma.merchantWebhook.findUnique({ where: { merchantId: req.user.id } });
	if (!existing) return res.status(404).json({ error: "Save a webhook URL first" });
	const webhook = await prisma.merchantWebhook.update({
		where: { merchantId: req.user.id },
		data: { secret: newWebhookSecret() },
	});
	res.json(serializeWebhook(webhook));
}

export async function deleteWebhook(req, res) {
	await prisma.merchantWebhook.deleteMany({ where: { merchantId: req.user.id } });
	res.json(serializeWebhook(null));
}

export async function testWebhook(req, res) {
	const result = await sendTestPing(req.user.id);
	res.json(result);
}

export async function listWebhookDeliveries(req, res) {
	res.json({ deliveries: await recentDeliveries(req.user.id) });
}

export async function retryWebhookDelivery(req, res) {
	const ok = await retryDelivery(req.user.id, String(req.params.id));
	if (!ok) return res.status(404).json({ error: "Only the latest failed delivery for an order can be retried" });
	res.json({ queued: true });
}
