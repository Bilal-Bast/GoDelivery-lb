import crypto from "node:crypto";
import prisma from "../config/prisma.js";

// Merchant API keys: "gd_live_" + 43 url-safe random characters (32 bytes).
// Only a SHA-256 hash is stored, so a leaked database does not leak keys.
// A fast hash is fine here: the key itself is long and random, not a password.
const KEY_PREFIX = "gd_live_";
const MAX_ACTIVE_KEYS = 5;
const LAST_USED_WRITE_INTERVAL_MS = 60 * 1000;

const hashKey = (key) => crypto.createHash("sha256").update(key).digest("hex");

function looksLikeApiKey(token) {
	return typeof token === "string" && token.startsWith(KEY_PREFIX);
}

function serializeKey(key) {
	return {
		id: key.id,
		name: key.name,
		prefix: key.prefix,
		createdAt: key.createdAt,
		lastUsedAt: key.lastUsedAt,
	};
}

async function listKeys(merchantId) {
	const keys = await prisma.merchantApiKey.findMany({
		where: { merchantId, revokedAt: null },
		orderBy: { createdAt: "desc" },
	});
	return keys.map(serializeKey);
}

// Returns { key, plaintext } — the plaintext is never retrievable again.
async function createKey(merchantId, name) {
	const active = await prisma.merchantApiKey.count({ where: { merchantId, revokedAt: null } });
	if (active >= MAX_ACTIVE_KEYS) {
		const error = new Error(`You can have at most ${MAX_ACTIVE_KEYS} active API keys. Revoke one first.`);
		error.status = 400;
		throw error;
	}
	const plaintext = KEY_PREFIX + crypto.randomBytes(32).toString("base64url");
	const key = await prisma.merchantApiKey.create({
		data: {
			merchantId,
			name,
			prefix: plaintext.slice(0, KEY_PREFIX.length + 6),
			keyHash: hashKey(plaintext),
		},
	});
	return { key: serializeKey(key), plaintext };
}

async function revokeKey(merchantId, keyId) {
	const result = await prisma.merchantApiKey.updateMany({
		where: { id: keyId, merchantId, revokedAt: null },
		data: { revokedAt: new Date() },
	});
	return result.count > 0;
}

// Resolves a key to the same user shape a JWT carries, or null when the key is
// unknown, revoked, or belongs to a blocked or non-merchant account.
async function authenticateApiKey(plaintext) {
	const key = await prisma.merchantApiKey.findUnique({
		where: { keyHash: hashKey(plaintext) },
		include: { merchant: { select: { id: true, username: true, role: true, blocked: true } } },
	});
	if (!key || key.revokedAt) return { user: null };
	if (key.merchant.role !== "MERCHANT" || key.merchant.blocked) return { user: null, blocked: true };

	if (!key.lastUsedAt || Date.now() - key.lastUsedAt.getTime() > LAST_USED_WRITE_INTERVAL_MS) {
		void prisma.merchantApiKey
			.update({ where: { id: key.id }, data: { lastUsedAt: new Date() } })
			.catch(() => {});
	}

	return {
		user: {
			id: key.merchant.id,
			username: key.merchant.username,
			role: "merchant",
			apiKeyId: key.id,
		},
	};
}

export { looksLikeApiKey, listKeys, createKey, revokeKey, authenticateApiKey, MAX_ACTIVE_KEYS };
