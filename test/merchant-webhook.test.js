import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
	CUSTOMER_STATUS,
	STATUS_SLUGS,
	isBlockedAddress,
	orderStatusData,
	signPayload,
	validateWebhookUrl,
} from "../src/services/merchant-webhook.service.js";
import { statusNumberToEnum } from "../src/utils/orderStatus.js";

function withEnv(name, value, fn) {
	const previous = process.env[name];
	process.env[name] = value;
	try {
		return fn();
	} finally {
		if (previous === undefined) delete process.env[name];
		else process.env[name] = previous;
	}
}

test("every order status has an API slug and a customer status", () => {
	for (const status of statusNumberToEnum) {
		assert.ok(STATUS_SLUGS[status], `missing slug for ${status}`);
		assert.ok(CUSTOMER_STATUS[status], `missing customer status for ${status}`);
	}
});

test("orderStatusData builds the documented payload", () => {
	const data = withEnv("APP_URL", "https://app.example.com", () =>
		orderStatusData({
			id: "abc1052",
			status: "Picked_up",
			statusUpdatedAt: new Date("2026-12-12T10:00:00Z"),
			externalId: "WEB-1001",
		}),
	);
	assert.deepEqual(data, {
		order_id: "abc1052",
		reference: "WEB-1001",
		status: "picked_up",
		status_code: 2,
		status_label: "Picked Up",
		customer_status: "out_for_delivery",
		status_updated_at: "2026-12-12T10:00:00.000Z",
		tracking_url: "https://app.example.com/track?id=abc1052",
	});
});

test("settlement statuses look delivered to the customer", () => {
	assert.equal(CUSTOMER_STATUS.COLLECTED, "delivered");
	assert.equal(CUSTOMER_STATUS.Paid, "delivered");
});

test("signPayload is HMAC-SHA256 over timestamp.body", () => {
	const body = JSON.stringify({ hello: "world" });
	const expected = crypto.createHmac("sha256", "whsec_x").update(`1700000000.${body}`).digest("hex");
	assert.equal(signPayload("whsec_x", 1700000000, body), expected);
});

test("private, loopback and link-local addresses are blocked", () => {
	for (const address of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "0.0.0.0", "::1", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "not-an-ip"]) {
		assert.equal(isBlockedAddress(address), true, address);
	}
	for (const address of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) {
		assert.equal(isBlockedAddress(address), false, address);
	}
});

test("webhook URLs must be public https in production", () => {
	withEnv("NODE_ENV", "production", () => {
		assert.equal(validateWebhookUrl("https://shop.example.com/hooks/godelivery").url, "https://shop.example.com/hooks/godelivery");
		assert.ok(validateWebhookUrl("http://shop.example.com/hook").error);
		assert.ok(validateWebhookUrl("https://localhost/hook").error);
		assert.ok(validateWebhookUrl("https://127.0.0.1/hook").error);
		assert.ok(validateWebhookUrl("https://[::1]/hook").error);
		assert.ok(validateWebhookUrl("https://user:pass@shop.example.com/hook").error);
		assert.ok(validateWebhookUrl("not a url").error);
		assert.ok(validateWebhookUrl("").error);
	});
});

test("http and localhost are allowed outside production for testing", () => {
	withEnv("NODE_ENV", "development", () => {
		assert.equal(validateWebhookUrl("http://localhost:4000/hook").url, "http://localhost:4000/hook");
	});
});
