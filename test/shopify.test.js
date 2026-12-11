import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
	amountToCollect,
	mapShopifyOrder,
	pickDeliveryCharge,
	verifyShopifyHmac,
} from "../src/services/shopify-order.service.js";

const sign = (body, secret) => crypto.createHmac("sha256", secret).update(body).digest("base64");

test("verifyShopifyHmac accepts a correct signature", () => {
	const body = Buffer.from('{"id":1}');
	assert.equal(verifyShopifyHmac(body, "s3cret", sign(body, "s3cret")), true);
});

test("verifyShopifyHmac rejects wrong secret, tampered body and missing header", () => {
	const body = Buffer.from('{"id":1}');
	assert.equal(verifyShopifyHmac(body, "other", sign(body, "s3cret")), false);
	assert.equal(verifyShopifyHmac(Buffer.from('{"id":2}'), "s3cret", sign(body, "s3cret")), false);
	assert.equal(verifyShopifyHmac(body, "s3cret", ""), false);
	assert.equal(verifyShopifyHmac(body, "s3cret", undefined), false);
	assert.equal(verifyShopifyHmac(undefined, "s3cret", sign(body, "s3cret")), false);
	assert.equal(verifyShopifyHmac(body, "s3cret", "not-base64-!!"), false);
});

test("pickDeliveryCharge matches regions ignoring case/spacing and falls back to 0", () => {
	const charges = [{ region: "Mount Lebanon", price: 4 }, { region: "Beirut", price: 3 }];
	assert.equal(pickDeliveryCharge(charges, "beirut"), 3);
	assert.equal(pickDeliveryCharge(charges, "Nowhere", "MountLebanon"), 4);
	assert.equal(pickDeliveryCharge(charges, "Nowhere"), 0);
	assert.equal(pickDeliveryCharge([], "Beirut"), 0);
});

test("mapShopifyOrder maps a normal order", () => {
	const out = mapShopifyOrder(
		{
			id: 99,
			name: "#1001",
			total_price: "45.50",
			shipping_address: { first_name: "Sara", last_name: "K", phone: "+96170123456", address1: "Main St", address2: "Bldg 4", city: "Beirut", province: "Beirut" },
		},
		{ merchantUsername: "shop1", id: "ad100", deliveryCharge: 3 },
	);
	assert.equal(out.id, "ad100");
	assert.equal(out.m, "shop1");
	assert.equal(out.c.f, "Sara");
	assert.equal(out.c.p, "+96170123456");
	assert.equal(out.c.loc.cty, "Beirut");
	assert.equal(out.c.loc.a, "Main St, Bldg 4, Beirut");
	assert.deepEqual(out.pr, { t: 45.5, d: 3 });
	assert.equal(out.cb, "shopify");
});

test("mapShopifyOrder still produces a usable order with missing phone, name and address", () => {
	const out = mapShopifyOrder({ id: 5, name: "#1002", total_price: "10" }, { merchantUsername: "shop1", id: "x1", deliveryCharge: 0 });
	assert.equal(out.c.f, "Shopify customer");
	assert.equal(out.c.p, "N/A");
	assert.match(out.c.loc.a, /#1002/);
	assert.equal(out.pr.t, 10);
});

test("mapShopifyOrder falls back to customer phone and tolerates a bad total", () => {
	const out = mapShopifyOrder(
		{ id: 6, total_price: "abc", customer: { first_name: "Ali", phone: "03111222" }, shipping_address: { address1: "X" } },
		{ merchantUsername: "m", id: "x2", deliveryCharge: 1 },
	);
	assert.equal(out.c.p, "03111222");
	assert.equal(out.c.f, "Ali");
	assert.equal(out.pr.t, 0);
});

test("amountToCollect is 0 for orders already paid online", () => {
	for (const financial_status of ["paid", "authorized", "partially_refunded", "refunded", "PAID"]) {
		assert.equal(amountToCollect({ financial_status, total_price: "45.50", total_outstanding: "45.50" }), 0, financial_status);
	}
});

test("amountToCollect collects the full total for cash on delivery", () => {
	assert.equal(amountToCollect({ financial_status: "pending", total_price: "45.50", total_outstanding: "45.50" }), 45.5);
	assert.equal(amountToCollect({ financial_status: "pending", total_price: "20" }), 20);
	assert.equal(amountToCollect({ total_price: "20" }), 20);
});

test("amountToCollect collects only the outstanding balance when partially paid", () => {
	assert.equal(amountToCollect({ financial_status: "partially_paid", total_price: "100", total_outstanding: "40" }), 40);
});

test("amountToCollect never returns a negative or invalid amount", () => {
	assert.equal(amountToCollect({ financial_status: "pending", total_price: "abc" }), 0);
	assert.equal(amountToCollect({ financial_status: "pending", total_price: "10", total_outstanding: "-5" }), 0);
});

test("mapShopifyOrder sets the collect amount to 0 for a prepaid order", () => {
	const out = mapShopifyOrder(
		{ id: 7, financial_status: "paid", total_price: "60", shipping_address: { first_name: "R", phone: "70111222", address1: "A" } },
		{ merchantUsername: "m", id: "x3", deliveryCharge: 3 },
	);
	assert.deepEqual(out.pr, { t: 0, d: 3 });
});
