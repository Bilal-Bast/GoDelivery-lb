// Pure helpers for the admin cash ledger: input validation, list filters and
// expense reports. All "days" are the admin's local calendar days, converted
// with the browser's timezone offset (minutes, as Date#getTimezoneOffset).

export const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const TYPES = ["CASH_IN", "CASH_OUT"];
export const METHODS = ["CASH", "WISH"];
export const BUILT_IN_CATEGORIES = ["salary", "fuel", "wifi", "rent"];
const DAY_MS = 86400000;
const MAX_BUCKETS = 400;

export function parseTz(value) {
	const tz = Number.parseInt(value, 10);
	return Number.isFinite(tz) && Math.abs(tz) <= 840 ? tz : 0;
}

function isRealDay(day) {
	if (!DAY_RE.test(day)) return false;
	const [y, m, d] = day.split("-").map(Number);
	const date = new Date(Date.UTC(y, m - 1, d));
	return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

// UTC instant at which local day `day` starts.
export function localDayStart(day, tzOffset) {
	const [y, m, d] = day.split("-").map(Number);
	return new Date(Date.UTC(y, m - 1, d) + tzOffset * 60000);
}

// Local calendar day (YYYY-MM-DD) of a UTC instant.
export function localDayOf(date, tzOffset) {
	return new Date(date.getTime() - tzOffset * 60000).toISOString().slice(0, 10);
}

// "Salary" / " salary " -> "salary"; any other text is a custom expense name.
export function normalizeCategory(value) {
	const raw = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
	if (!raw) return "";
	const lower = raw.toLowerCase();
	return BUILT_IN_CATEGORIES.includes(lower) ? lower : raw.slice(0, 60);
}

// Validates a new entry. Returns { error } or { data } ready for Prisma.
//   kind: "CASH_IN" | "CASH_OUT" | "EXPENSE"
//   date: YYYY-MM-DD (local), optional = today; never in the future
export function parseEntryInput(body, { tzOffset = 0, now = new Date() } = {}) {
	const kind = body?.kind ?? body?.type;
	const isExpense = kind === "EXPENSE";
	if (!isExpense && !TYPES.includes(kind)) return { error: "Choose cash in, cash out or expense" };

	const category = isExpense ? normalizeCategory(body?.category) : "";
	if (isExpense && !category) return { error: "Choose the expense type" };

	const name = typeof body?.name === "string" ? body.name.trim() : "";
	if (!isExpense && !name) return { error: "Name is required (max 120 characters)" };
	if (name.length > 120) return { error: "Name is required (max 120 characters)" };

	const method = body?.method;
	if (!METHODS.includes(method)) return { error: "method must be CASH or WISH" };

	const amount = Number(body?.amount);
	if (!Number.isFinite(amount) || amount <= 0 || amount > 1e12) {
		return { error: "amount must be a number greater than 0" };
	}

	const today = localDayOf(now, tzOffset);
	const date = typeof body?.date === "string" && body.date ? body.date : today;
	if (!isRealDay(date)) return { error: "date must be YYYY-MM-DD" };
	if (date > today) return { error: "The date cannot be in the future" };
	if (date < "2000-01-01") return { error: "The date is too far in the past" };

	// Today keeps the real time; an earlier day is stored at local noon so it
	// never slides into a neighbouring day.
	const occurredAt = date === today ? now : new Date(localDayStart(date, tzOffset).getTime() + DAY_MS / 2);

	return {
		data: {
			name,
			type: isExpense ? "CASH_OUT" : kind,
			category: isExpense ? category : null,
			method,
			amount: Math.round(amount * 100) / 100,
			occurredAt,
		},
	};
}

// A search that is just a number ("50", "$1,250.5") also matches the amount.
export function parseAmountQuery(q) {
	const cleaned = String(q || "").replace(/[$,\s]/g, "");
	if (!/^\d+(\.\d+)?$/.test(cleaned)) return null;
	const n = Number(cleaned);
	return Number.isFinite(n) ? n : null;
}

// Prisma `where` for the ledger list.
//   q:    name / expense type, or an amount
//   kind: "" (all) | "CASH_IN" | "CASH_OUT" (includes expenses) | "EXPENSE"
export function buildListWhere({ q = "", kind = "", from = "", to = "", tzOffset = 0 } = {}) {
	if ((from && !isRealDay(from)) || (to && !isRealDay(to))) return { error: "from/to must be YYYY-MM-DD" };
	if (kind && !["CASH_IN", "CASH_OUT", "EXPENSE"].includes(kind)) return { error: "Unknown entry type filter" };

	const where = {};
	if (kind === "EXPENSE") where.category = { not: null };
	else if (kind) where.type = kind;

	if (q) {
		const contains = { contains: q, mode: "insensitive" };
		const or = [{ name: contains }, { category: contains }];
		const amount = parseAmountQuery(q);
		if (amount !== null) or.push({ amount: { gte: amount - 0.005, lte: amount + 0.005 } });
		where.OR = or;
	}
	if (from || to) {
		where.occurredAt = {};
		if (from) where.occurredAt.gte = localDayStart(from, tzOffset);
		if (to) where.occurredAt.lt = new Date(localDayStart(to, tzOffset).getTime() + DAY_MS);
	}
	return { where };
}

// ---- Expense report ---------------------------------------------------------

const GROUPS = ["day", "week", "month"];

function addDays(day, n) {
	return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

// Key of the bucket a local day belongs to: the day itself, the Monday of its
// week, or the first of its month.
export function bucketKey(day, group) {
	if (group === "month") return `${day.slice(0, 7)}-01`;
	if (group === "week") {
		const weekday = new Date(`${day}T00:00:00Z`).getUTCDay(); // 0 = Sunday
		return addDays(day, -((weekday + 6) % 7));
	}
	return day;
}

function nextBucket(key, group) {
	if (group === "day") return addDays(key, 1);
	if (group === "week") return addDays(key, 7);
	const [y, m] = key.split("-").map(Number);
	return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
}

// Default window when the admin has not picked dates: the last 30 days, 12
// weeks or 12 months, ending today.
export function defaultRange(group, today) {
	if (group === "month") {
		const [y, m] = today.split("-").map(Number);
		return { from: new Date(Date.UTC(y, m - 12, 1)).toISOString().slice(0, 10), to: today };
	}
	if (group === "week") return { from: bucketKey(addDays(today, -7 * 11), "week"), to: today };
	return { from: addDays(today, -29), to: today };
}

export function parseSummaryQuery(query, { now = new Date() } = {}) {
	const group = GROUPS.includes(query?.group) ? query.group : "day";
	const tzOffset = parseTz(query?.tz);
	const today = localDayOf(now, tzOffset);
	const range = defaultRange(group, today);
	const from = query?.from || range.from;
	const to = query?.to || range.to;
	if (!isRealDay(from) || !isRealDay(to)) return { error: "from/to must be YYYY-MM-DD" };
	if (from > to) return { error: "from must be before to" };

	let buckets = 0;
	for (let key = bucketKey(from, group); key <= to && buckets <= MAX_BUCKETS; key = nextBucket(key, group)) buckets++;
	if (buckets > MAX_BUCKETS) return { error: "Date range is too long for this view" };
	return { group, tzOffset, from, to };
}

// Totals per period and per expense type. Every period in the range is
// returned, including empty ones, so the admin sees days with no expenses.
export function summarizeExpenses(entries, { group, from, to, tzOffset }) {
	const periods = new Map();
	for (let key = bucketKey(from, group); key <= to; key = nextBucket(key, group)) {
		periods.set(key, { key, total: 0, byCategory: {} });
	}

	const categoryTotals = new Map();
	const labels = new Map(); // lowercase key -> label as first typed
	for (const entry of entries) {
		const day = localDayOf(new Date(entry.occurredAt), tzOffset);
		if (day < from || day > to) continue;
		const period = periods.get(bucketKey(day, group));
		if (!period) continue;
		const raw = normalizeCategory(entry.category) || "other";
		const key = raw.toLowerCase();
		if (!labels.has(key)) labels.set(key, raw);
		const amount = Number(entry.amount) || 0;
		period.total += amount;
		period.byCategory[key] = (period.byCategory[key] || 0) + amount;
		categoryTotals.set(key, (categoryTotals.get(key) || 0) + amount);
	}

	const round = (n) => Math.round(n * 100) / 100;
	// Built-in types first (always shown), then custom ones by total spent.
	const custom = [...categoryTotals.keys()]
		.filter((k) => !BUILT_IN_CATEGORIES.includes(k))
		.sort((a, b) => categoryTotals.get(b) - categoryTotals.get(a));
	const categories = [...BUILT_IN_CATEGORIES, ...custom].map((key) => ({
		key,
		label: labels.get(key) || key,
		builtIn: BUILT_IN_CATEGORIES.includes(key),
		total: round(categoryTotals.get(key) || 0),
	}));

	const list = [...periods.values()].map((p) => ({
		key: p.key,
		total: round(p.total),
		byCategory: Object.fromEntries(Object.entries(p.byCategory).map(([k, v]) => [k, round(v)])),
	}));
	return {
		group,
		from,
		to,
		categories,
		periods: list.reverse(), // newest first
		total: round(list.reduce((sum, p) => sum + p.total, 0)),
	};
}
