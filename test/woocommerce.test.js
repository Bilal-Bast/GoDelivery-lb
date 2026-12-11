import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
	amountToCollect,
	mapWooOrder,
	normalizeSiteUrl,
	shouldImport,
	siteHost,
	verifyWooSignature,
} from "../src/services/woocommerce-order.service.js";

const sign = (body, secret) => crypto.createHmac("sha256", secret).update(body).digest("base64");
const ctx = { merchantUsername: "shop1", id: "ad200", deliveryCharge: 3 };

test("verifyWooSignature accepts a correct signature and rejects bad ones", () => {
	const body = Buffer.from('{"id":1}');
	assert.equal(verifyWooSignature(body, "s3cret", sign(body, "s3cret")), true);
	assert.equal(verifyWooSignature(body, "other", sign(body, "s3cret")), false);
	assert.equal(verifyWooSignature(Buffer.from('{"id":2}'), "s3cret", sign(body, "s3cret")), false);
	assert.equal(verifyWooSignature(body, "s3cret", undefined), false);
});

test("normalizeSiteUrl and siteHost", () => {
	assert.equal(normalizeSiteUrl("My-Store.com/"), "https://my-store.com");
	assert.equal(normalizeSiteUrl("http://Shop.example.com/store/"), "http://shop.example.com/store");
	assert.equal(normalizeSiteUrl("not a url"), null);
	assert.equal(normalizeSiteUrl("localhost"), null);
	assert.equal(normalizeSiteUrl("ftp://x.com"), null);
	assert.equal(siteHost("https://www.my-store.com/"), "my-store.com");
	assert.equal(siteHost("https://my-store.com"), siteHost("https://www.My-Store.com/"));
});

test("shouldImport only confirmed orders", () => {
	for (const status of ["processing", "completed", "on-hold"]) assert.equal(shouldImport({ status }), true, status);
	for (const status of ["pending", "failed", "cancelled", "refunded", "checkout-draft", "", undefined]) {
		assert.equal(shouldImport({ status }), false, String(status));
	}
});

test("amountToCollect: cash on delivery, paid online, unpaid bank transfer", () => {
	assert.equal(amountToCollect({ payment_method: "cod", total: "45.50", date_paid: null }), 45.5);
	// COD orders marked completed get a date_paid, but cash is still collected.
	assert.equal(amountToCollect({ payment_method: "cod", total: "20", date_paid: "2026-12-11T10:00:00" }), 20);
	assert.equal(amountToCollect({ payment_method: "stripe", total: "60", date_paid: "2026-12-11T10:00:00" }), 0);
	assert.equal(amountToCollect({ payment_method: "bacs", total: "30", date_paid: null }), 30);
	assert.equal(amountToCollect({ payment_method: "cod", total: "abc" }), 0);
});

test("mapWooOrder maps a full order using the shipping address", () => {
	const out = mapWooOrder(
		{
			id: 501,
			number: "501",
			total: "45.50",
			payment_method: "cod",
			billing: { first_name: "Billy", last_name: "B", phone: "70111222", address_1: "Bill St", city: "Tripoli" },
			shipping: { first_name: "Sara", last_name: "K", phone: "+96170123456", address_1: "Main St", address_2: "Bldg 4", city: "Beirut", state: "Beirut" },
		},
		ctx,
	);
	assert.equal(out.id, "ad200");
	assert.equal(out.m, "shop1");
	assert.equal(out.c.f, "Sara");
	assert.equal(out.c.l, "K");
	assert.equal(out.c.p, "+96170123456");
	assert.equal(out.c.loc.a, "Main St, Bldg 4, Beirut");
	assert.equal(out.c.loc.cty, "Beirut");
	assert.deepEqual(out.pr, { t: 45.5, d: 3 });
	assert.equal(out.cb, "woocommerce");
});

test("mapWooOrder falls back to billing when no shipping address was entered", () => {
	const out = mapWooOrder(
		{
			id: 502,
			total: "10",
			payment_method: "cod",
			billing: { first_name: "Ali", last_name: "H", phone: "03111222", address_1: "Hamra", city: "Beirut", state: "Beirut" },
			shipping: { first_name: "", last_name: "", address_1: "", city: "" },
		},
		ctx,
	);
	assert.equal(out.c.f, "Ali");
	assert.equal(out.c.l, "H");
	assert.equal(out.c.p, "03111222");
	assert.equal(out.c.loc.a, "Hamra, Beirut");
});

test("mapWooOrder still produces a usable order with missing name, phone and address", () => {
	const out = mapWooOrder({ id: 503, number: "503", total: "5", payment_method: "cod" }, ctx);
	assert.equal(out.c.f, "Website customer");
	assert.equal(out.c.p, "N/A");
	assert.match(out.c.loc.a, /#503/);
	assert.equal(out.pr.t, 5);
});

test("mapWooOrder collects nothing for an order paid online", () => {
	const out = mapWooOrder(
		{ id: 504, total: "60", payment_method: "stripe", date_paid: "2026-12-11T10:00:00", billing: { first_name: "R", phone: "70111222", address_1: "A" } },
		ctx,
	);
	assert.deepEqual(out.pr, { t: 0, d: 3 });
});
