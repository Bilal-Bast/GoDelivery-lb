import crypto from "node:crypto";
import prisma from "../config/prisma.js";
import {
	SHOP_DOMAIN_PATTERN,
	createOrderFromShopify,
	verifyShopifyHmac,
} from "../services/shopify-order.service.js";

function serialize(connection, req) {
	if (!connection) return { connected: false };
	return {
		connected: true,
		enabled: connection.enabled,
		shopDomain: connection.shopDomain,
		secretHint: connection.webhookSecret.slice(-4),
		webhookUrl: `${req.protocol}://${req.get("host")}/api/integrations/shopify/webhook/${connection.webhookToken}`,
	};
}

export async function getConnection(req, res) {
	const connection = await prisma.shopifyConnection.findUnique({ where: { merchantId: req.user.id } });
	res.json(serialize(connection, req));
}

export async function saveConnection(req, res) {
	const shopDomain = String(req.body?.shopDomain ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");
	const webhookSecret = String(req.body?.webhookSecret ?? "").trim();
	if (!SHOP_DOMAIN_PATTERN.test(shopDomain)) {
		return res.status(400).json({ error: "Shop domain must look like your-store.myshopify.com" });
	}
	if (webhookSecret.length > 200) return res.status(400).json({ error: "Webhook secret is too long" });

	const existing = await prisma.shopifyConnection.findUnique({ where: { merchantId: req.user.id } });
	if (!existing && !webhookSecret) return res.status(400).json({ error: "Webhook secret is required" });

	const data = { shopDomain };
	if (webhookSecret) data.webhookSecret = webhookSecret;
	if (typeof req.body?.enabled === "boolean") data.enabled = req.body.enabled;

	const connection = existing
		? await prisma.shopifyConnection.update({ where: { merchantId: req.user.id }, data })
		: await prisma.shopifyConnection.create({
				data: {
					...data,
					merchantId: req.user.id,
					webhookSecret,
					webhookToken: crypto.randomBytes(24).toString("hex"),
				},
			});
	res.json(serialize(connection, req));
}

export async function deleteConnection(req, res) {
	await prisma.shopifyConnection.deleteMany({ where: { merchantId: req.user.id } });
	res.json({ connected: false });
}

// Public, authenticated only by the HMAC signature. Shopify retries on any
// non-2xx response, so duplicates and ignored events must answer 200.
export async function handleWebhook(req, res) {
	const connection = await prisma.shopifyConnection.findUnique({ where: { webhookToken: req.params.token } });
	if (!connection || !connection.enabled) return res.status(404).json({ error: "Not found" });

	if (!verifyShopifyHmac(req.rawBody, connection.webhookSecret, req.get("x-shopify-hmac-sha256"))) {
		return res.status(401).json({ error: "Invalid signature" });
	}
	const shop = String(req.get("x-shopify-shop-domain") || "").toLowerCase();
	if (shop !== connection.shopDomain.toLowerCase()) {
		return res.status(401).json({ error: "Shop mismatch" });
	}
	if (req.get("x-shopify-topic") !== "orders/create") return res.status(200).json({ ignored: true });

	const result = await createOrderFromShopify(connection, req.body);
	return res.status(200).json(result);
}
