import prisma from "../config/prisma.js";

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const TYPES = ["CASH_IN", "CASH_OUT"];
const METHODS = ["CASH", "WISH"];

// Converts a local calendar day (YYYY-MM-DD) to a UTC Date using the client's
// timezone offset (minutes, as returned by Date#getTimezoneOffset).
function localDayStart(day, tzOffset) {
	const [y, m, d] = day.split("-").map(Number);
	return new Date(Date.UTC(y, m - 1, d) + tzOffset * 60000);
}

function toDto(entry) {
	return {
		id: entry.id,
		name: entry.name,
		type: entry.type,
		method: entry.method,
		amount: entry.amount,
		createdAt: entry.createdAt.toISOString(),
		createdBy: entry.createdBy?.username || "",
	};
}

// GET /api/cash-entries?q=&from=YYYY-MM-DD&to=YYYY-MM-DD&tz=<offset minutes>
export async function listCashEntries(req, res) {
	const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 120) : "";
	const from = typeof req.query.from === "string" ? req.query.from : "";
	const to = typeof req.query.to === "string" ? req.query.to : "";
	const tz = Number.parseInt(req.query.tz, 10);
	const tzOffset = Number.isFinite(tz) && Math.abs(tz) <= 840 ? tz : 0;

	if ((from && !DAY_RE.test(from)) || (to && !DAY_RE.test(to))) {
		return res.status(400).json({ error: "from/to must be YYYY-MM-DD" });
	}

	const where = {};
	if (q) where.name = { contains: q, mode: "insensitive" };
	if (from || to) {
		where.createdAt = {};
		if (from) where.createdAt.gte = localDayStart(from, tzOffset);
		if (to) where.createdAt.lt = new Date(localDayStart(to, tzOffset).getTime() + 86400000);
	}

	const entries = await prisma.cashEntry.findMany({
		where,
		orderBy: { createdAt: "desc" },
		take: 5000,
		include: { createdBy: { select: { username: true } } },
	});
	res.json({ entries: entries.map(toDto) });
}

// POST /api/cash-entries
export async function createCashEntry(req, res) {
	const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
	const { type, method } = req.body || {};
	const amount = Number(req.body?.amount);

	if (!name || name.length > 120) return res.status(400).json({ error: "Name is required (max 120 characters)" });
	if (!TYPES.includes(type)) return res.status(400).json({ error: "type must be CASH_IN or CASH_OUT" });
	if (!METHODS.includes(method)) return res.status(400).json({ error: "method must be CASH or WISH" });
	if (!Number.isFinite(amount) || amount <= 0 || amount > 1e12) {
		return res.status(400).json({ error: "amount must be a number greater than 0" });
	}

	const entry = await prisma.cashEntry.create({
		data: {
			name,
			type,
			method,
			amount,
			createdBy: req.user?.id ? { connect: { id: req.user.id } } : undefined,
		},
		include: { createdBy: { select: { username: true } } },
	});
	res.status(201).json({ entry: toDto(entry) });
}

// DELETE /api/cash-entries/:id
export async function deleteCashEntry(req, res) {
	const { count } = await prisma.cashEntry.deleteMany({ where: { id: String(req.params.id) } });
	if (!count) return res.status(404).json({ error: "Entry not found" });
	res.json({ success: true });
}
