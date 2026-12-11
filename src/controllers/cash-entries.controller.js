import prisma from "../config/prisma.js";
import {
	BUILT_IN_CATEGORIES,
	buildListWhere,
	localDayStart,
	parseEntryInput,
	parseSummaryQuery,
	parseTz,
	summarizeExpenses,
} from "../services/cash-ledger.service.js";

function toDto(entry) {
	return {
		id: entry.id,
		name: entry.name,
		type: entry.type,
		category: entry.category || null,
		method: entry.method,
		amount: entry.amount,
		occurredAt: entry.occurredAt.toISOString(),
		createdAt: entry.createdAt.toISOString(),
		createdBy: entry.createdBy?.username || "",
	};
}

// GET /api/cash-entries?q=&kind=&from=YYYY-MM-DD&to=YYYY-MM-DD&tz=<offset minutes>
//   kind: CASH_IN | CASH_OUT (includes expenses) | EXPENSE, empty = all
export async function listCashEntries(req, res) {
	const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
	const { where, error } = buildListWhere({
		q: str(req.query.q, 120),
		kind: str(req.query.kind, 20),
		from: str(req.query.from, 10),
		to: str(req.query.to, 10),
		tzOffset: parseTz(req.query.tz),
	});
	if (error) return res.status(400).json({ error });

	const entries = await prisma.cashEntry.findMany({
		where,
		orderBy: [{ occurredAt: "desc" }, { createdAt: "desc" }],
		take: 5000,
		include: { createdBy: { select: { username: true } } },
	});
	res.json({ entries: entries.map(toDto) });
}

// POST /api/cash-entries
//   { kind: CASH_IN|CASH_OUT|EXPENSE, name, category?, method, amount, date?, tz? }
export async function createCashEntry(req, res) {
	const { data, error } = parseEntryInput(req.body, { tzOffset: parseTz(req.body?.tz) });
	if (error) return res.status(400).json({ error });

	const entry = await prisma.cashEntry.create({
		data: {
			...data,
			createdBy: req.user?.id ? { connect: { id: req.user.id } } : undefined,
		},
		include: { createdBy: { select: { username: true } } },
	});
	res.status(201).json({ entry: toDto(entry) });
}

// GET /api/cash-entries/expense-categories -> custom expense types used before
export async function listExpenseCategories(_req, res) {
	const rows = await prisma.cashEntry.groupBy({
		by: ["category"],
		where: { category: { not: null, notIn: BUILT_IN_CATEGORIES } },
		_count: { _all: true },
		orderBy: { _count: { category: "desc" } },
		take: 100,
	});
	// Merge spellings that differ only by case ("Generator" / "generator").
	const seen = new Map();
	for (const row of rows) {
		const key = row.category.toLowerCase();
		if (!seen.has(key)) seen.set(key, row.category);
	}
	res.json({ builtIn: BUILT_IN_CATEGORIES, custom: [...seen.values()] });
}

// GET /api/cash-entries/expenses/summary?group=day|week|month&from=&to=&tz=
export async function expensesSummary(req, res) {
	const parsed = parseSummaryQuery(req.query);
	if (parsed.error) return res.status(400).json({ error: parsed.error });
	const { from, to, tzOffset } = parsed;

	const entries = await prisma.cashEntry.findMany({
		where: {
			category: { not: null },
			occurredAt: {
				gte: localDayStart(from, tzOffset),
				lt: new Date(localDayStart(to, tzOffset).getTime() + 86400000),
			},
		},
		select: { occurredAt: true, amount: true, category: true },
	});
	res.json(summarizeExpenses(entries, parsed));
}

// DELETE /api/cash-entries/:id
export async function deleteCashEntry(req, res) {
	const { count } = await prisma.cashEntry.deleteMany({ where: { id: String(req.params.id) } });
	if (!count) return res.status(404).json({ error: "Entry not found" });
	res.json({ success: true });
}
