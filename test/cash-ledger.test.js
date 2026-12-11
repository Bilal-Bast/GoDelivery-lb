import test from "node:test";
import assert from "node:assert/strict";
import {
	bucketKey,
	buildListWhere,
	defaultRange,
	normalizeCategory,
	parseAmountQuery,
	parseEntryInput,
	parseSummaryQuery,
	summarizeExpenses,
} from "../src/services/cash-ledger.service.js";

// Beirut winter time is UTC+2 -> getTimezoneOffset() = -120.
const TZ = -120;
const NOW = new Date("2026-12-11T08:30:00Z"); // 10:30 local, Friday 11 Dec 2026

test("cash in/out entries need a name; today keeps the real time", () => {
	const ok = parseEntryInput({ kind: "CASH_IN", name: " Ali ", method: "CASH", amount: "50" }, { tzOffset: TZ, now: NOW });
	assert.deepEqual(ok.data, { name: "Ali", type: "CASH_IN", category: null, method: "CASH", amount: 50, occurredAt: NOW });
	assert.match(parseEntryInput({ kind: "CASH_OUT", name: "", method: "CASH", amount: 5 }, { now: NOW }).error, /Name/);
	// Old clients still send `type`.
	assert.equal(parseEntryInput({ type: "CASH_OUT", name: "x", method: "WISH", amount: 1 }, { now: NOW }).data.type, "CASH_OUT");
});

test("expenses are cash out with a category; name is optional", () => {
	const salary = parseEntryInput({ kind: "EXPENSE", category: "Salary", name: "Hassan", method: "CASH", amount: 400 }, { tzOffset: TZ, now: NOW });
	assert.equal(salary.data.type, "CASH_OUT");
	assert.equal(salary.data.category, "salary");
	assert.equal(salary.data.name, "Hassan");
	const custom = parseEntryInput({ kind: "EXPENSE", category: "  Generator   subscription ", method: "WISH", amount: 25 }, { tzOffset: TZ, now: NOW });
	assert.equal(custom.data.category, "Generator subscription");
	assert.equal(custom.data.name, "");
	assert.match(parseEntryInput({ kind: "EXPENSE", category: "", method: "CASH", amount: 5 }, { now: NOW }).error, /expense type/);
});

test("entries can be backdated, never future-dated, and land on the right local day", () => {
	const past = parseEntryInput({ kind: "EXPENSE", category: "rent", method: "CASH", amount: 300, date: "2026-12-01" }, { tzOffset: TZ, now: NOW });
	// Stored at local noon -> 10:00 UTC on 1 Dec.
	assert.equal(past.data.occurredAt.toISOString(), "2026-12-01T10:00:00.000Z");
	assert.equal(parseEntryInput({ kind: "CASH_IN", name: "x", method: "CASH", amount: 1, date: "2026-12-11" }, { tzOffset: TZ, now: NOW }).data.occurredAt, NOW);
	assert.match(parseEntryInput({ kind: "CASH_IN", name: "x", method: "CASH", amount: 1, date: "2026-12-12" }, { tzOffset: TZ, now: NOW }).error, /future/);
	assert.match(parseEntryInput({ kind: "CASH_IN", name: "x", method: "CASH", amount: 1, date: "2026-02-30" }, { now: NOW }).error, /YYYY-MM-DD/);
	// Late evening local time: "today" is already the next UTC day's date locally.
	const lateNight = new Date("2026-12-11T22:30:00Z"); // 00:30 on 12 Dec in Beirut
	assert.ok(parseEntryInput({ kind: "CASH_IN", name: "x", method: "CASH", amount: 1, date: "2026-12-12" }, { tzOffset: TZ, now: lateNight }).data);
});

test("entry validation rejects bad kind, method and amounts", () => {
	const base = { name: "x", method: "CASH", amount: 1 };
	assert.ok(parseEntryInput({ ...base, kind: "LOAN" }, { now: NOW }).error);
	assert.ok(parseEntryInput({ ...base, kind: "CASH_IN", method: "CARD" }, { now: NOW }).error);
	for (const amount of [0, -5, "abc", 1e13]) assert.ok(parseEntryInput({ ...base, kind: "CASH_IN", amount }, { now: NOW }).error, String(amount));
	assert.equal(parseEntryInput({ ...base, kind: "CASH_IN", amount: "12.345" }, { now: NOW }).data.amount, 12.35);
});

test("normalizeCategory maps built-in names and keeps custom ones", () => {
	assert.equal(normalizeCategory("WIFI"), "wifi");
	assert.equal(normalizeCategory(" Fuel "), "fuel");
	assert.equal(normalizeCategory("Electricity"), "Electricity");
	assert.equal(normalizeCategory(""), "");
	assert.equal(normalizeCategory(null), "");
});

test("search matches names and expense types, and numbers also match the amount", () => {
	assert.equal(parseAmountQuery("50"), 50);
	assert.equal(parseAmountQuery("$1,250.5"), 1250.5);
	assert.equal(parseAmountQuery("Ali"), null);
	assert.equal(parseAmountQuery("50 fuel"), null);

	const byNumber = buildListWhere({ q: "50" }).where;
	assert.equal(byNumber.OR.length, 3);
	assert.deepEqual(byNumber.OR[2], { amount: { gte: 49.995, lte: 50.005 } });
	const byText = buildListWhere({ q: "fuel" }).where;
	assert.deepEqual(byText.OR.map((c) => Object.keys(c)[0]), ["name", "category"]);
});

test("type filter: cash in, cash out (incl. expenses), expenses only, or both", () => {
	assert.equal(buildListWhere({}).where.type, undefined);
	assert.equal(buildListWhere({ kind: "CASH_IN" }).where.type, "CASH_IN");
	assert.equal(buildListWhere({ kind: "CASH_OUT" }).where.type, "CASH_OUT");
	assert.deepEqual(buildListWhere({ kind: "EXPENSE" }).where.category, { not: null });
	assert.ok(buildListWhere({ kind: "nope" }).error);
});

test("date filter uses the local day on occurredAt", () => {
	const { where } = buildListWhere({ from: "2026-12-01", to: "2026-12-11", tzOffset: TZ });
	assert.equal(where.occurredAt.gte.toISOString(), "2026-11-30T22:00:00.000Z");
	assert.equal(where.occurredAt.lt.toISOString(), "2026-12-11T22:00:00.000Z");
	assert.ok(buildListWhere({ from: "11/12/2026" }).error);
});

test("bucketKey groups by day, Monday-start week and month", () => {
	assert.equal(bucketKey("2026-12-11", "day"), "2026-12-11");
	assert.equal(bucketKey("2026-12-11", "week"), "2026-12-07"); // Friday -> Monday
	assert.equal(bucketKey("2026-12-07", "week"), "2026-12-07");
	assert.equal(bucketKey("2026-12-13", "week"), "2026-12-07"); // Sunday -> previous Monday
	assert.equal(bucketKey("2026-12-11", "month"), "2026-12-01");
});

test("default report windows: 30 days, 12 weeks, 12 months", () => {
	assert.deepEqual(defaultRange("day", "2026-12-11"), { from: "2026-11-12", to: "2026-12-11" });
	assert.deepEqual(defaultRange("week", "2026-12-11"), { from: "2026-09-21", to: "2026-12-11" });
	assert.deepEqual(defaultRange("month", "2026-12-11"), { from: "2026-01-01", to: "2026-12-11" });
	assert.ok(parseSummaryQuery({ group: "day", from: "2020-01-01", to: "2026-12-11" }, { now: NOW }).error);
	assert.ok(parseSummaryQuery({ group: "month", from: "2020-01-01", to: "2026-12-11" }, { now: NOW }).from);
	assert.ok(parseSummaryQuery({ from: "2026-12-11", to: "2026-12-01" }, { now: NOW }).error);
});

test("summarizeExpenses totals per period and per expense type", () => {
	const at = (day, hourUtc = 10) => `${day}T${String(hourUtc).padStart(2, "0")}:00:00.000Z`;
	const entries = [
		{ occurredAt: at("2026-12-01"), amount: 300, category: "rent" },
		{ occurredAt: at("2026-12-02"), amount: 20, category: "fuel" },
		{ occurredAt: at("2026-12-08"), amount: 15.5, category: "fuel" },
		{ occurredAt: at("2026-12-08"), amount: 400, category: "salary" },
		{ occurredAt: at("2026-12-09"), amount: 30, category: "Generator" },
		{ occurredAt: at("2026-12-10"), amount: 10, category: "generator" },
		// 23:30 UTC on 10 Dec is 01:30 on 11 Dec in Beirut.
		{ occurredAt: "2026-12-10T23:30:00.000Z", amount: 5, category: "wifi" },
	];
	const week = summarizeExpenses(entries, { group: "week", from: "2026-11-30", to: "2026-12-13", tzOffset: TZ });
	assert.equal(week.total, 780.5);
	assert.deepEqual(week.periods.map((p) => [p.key, p.total]), [["2026-12-07", 460.5], ["2026-11-30", 320]]);
	assert.deepEqual(week.periods[0].byCategory, { fuel: 15.5, salary: 400, generator: 40, wifi: 5 });
	// Built-ins first, then custom; the two "Generator" spellings are merged.
	assert.deepEqual(week.categories.map((c) => [c.key, c.label, c.total]), [
		["salary", "salary", 400], ["fuel", "fuel", 35.5], ["wifi", "wifi", 5], ["rent", "rent", 300], ["generator", "Generator", 40],
	]);

	const day = summarizeExpenses(entries, { group: "day", from: "2026-12-09", to: "2026-12-11", tzOffset: TZ });
	assert.deepEqual(day.periods.map((p) => [p.key, p.total]), [["2026-12-11", 5], ["2026-12-10", 10], ["2026-12-09", 30]]);

	const month = summarizeExpenses(entries, { group: "month", from: "2026-11-01", to: "2026-12-11", tzOffset: TZ });
	assert.deepEqual(month.periods.map((p) => [p.key, p.total]), [["2026-12-01", 780.5], ["2026-11-01", 0]]);
});
