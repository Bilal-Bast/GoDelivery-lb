import prisma from "../../config/prisma.js";
import {
	statusNumberToEnum,
	statusEnumToNumber,
	legacyStatusMap,
} from "../../utils/orderStatus.js";
import { extractPhoneFromText } from "../../services/communication/phone-normalization.js";

const DEFAULT_COUNTRY_CODE = String(process.env.DEFAULT_PHONE_COUNTRY_CODE || "961").trim();

function orderFromPrisma(order, history) {
	const merchantUsername = order.merchant?.username || null;
	const driverUsername = order.driver?.username || null;

	const mapped = {
		id: order.id,
		m: merchantUsername,
		driver: driverUsername,
		c: {
			f: order.customerFirstName || "",
			l: order.customerLastName || "",
			p: order.customerPhone || "",
			loc: {
				d: order.district || "",
				cty: order.city || "",
				a: order.address || "",
			},
		},
		pr: {
			t: order.total ?? 0,
			d: order.deliveryCharge ?? 0,
		},
		cb: order.createdBy || "admin",
		ref: order.externalId ?? null,
		s: statusEnumToNumber[order.status] ?? 0,
		cancelledBy: order.cancelledBy || null,
		cancelledFromStatus: order.cancelledFromStatus || null,
		collectedBack: order.collectedBack ?? false,
		settlement: {
			collectionCount: order.collectionOrders?.length || 0,
			collectionStatusReopened: Boolean(order.collectionStatusReopened),
			collectionWasMistaken: Boolean(order.collectionWasMistaken),
			collectionDriverMismatch: Boolean(
				order.driverId && order.collectionOrders?.some(
					(link) => link.collection?.driverId && link.collection.driverId !== order.driverId,
				),
			),
			returnCount: order.returnOrders?.length || 0,
			transactionCount: order.transactions?.length || 0,
			collection: order.collectionOrders?.[0]?.collection
				? {
						number: order.collectionOrders[0].collection.number,
						amount: order.collectionOrders[0].collection.amount,
						createdAt: order.collectionOrders[0].collection.createdAt,
					}
				: null,
			paymentCount: order.paymentOrders?.length || 0,
			payment: order.paymentOrders?.[0]?.payment
				? {
						number: order.paymentOrders[0].payment.number,
						amount: order.paymentOrders[0].payment.amount,
						createdAt: order.paymentOrders[0].payment.createdAt,
					}
				: null,
		},
		// True when the order was picked up by a driver who is no longer the
		// one assigned (a handoff) — the newly assigned driver has to pick it
		// up themselves before they can mark it Delivered.
		needsPickup: Boolean(
			order.pickedUpByDriverId && order.pickedUpByDriverId !== order.driverId,
		),
		statusUpdatedAt: order.statusUpdatedAt,
		e: order.isExpress ?? false,
		eN: order.expressNote || "",
		createdAt: order.createdAt,
		updatedAt: order.updatedAt,
	};

	if (history !== undefined) {
		mapped.history = history;
	}

	return mapped;
}

function orderHistoryFromPrisma(entry) {
	return {
		id: entry.id,
		order_id: entry.orderId,
		action_type: entry.actionType,
		old_value: entry.oldValue,
		new_value: entry.newValue,
		performed_by: entry.performedBy,
		location: entry.location,
		metadata: entry.metadata,
		created_at: entry.createdAt,
	};
}

// Public tracking deliberately omits merchant identity, finance/settlement
// data, internal notes, actors, locations and audit metadata.
// The public tracking endpoint needs no login and order IDs are sequential, so
// anyone can walk through them. Never return a full customer name or phone
// there: only enough for the customer to recognize their own order.
function maskLastName(lastName) {
	const initial = String(lastName || "").trim().charAt(0);
	return initial ? `${initial.toUpperCase()}.` : "";
}

function maskPhone(phone) {
	const digits = String(phone || "").replace(/\D/g, "");
	if (digits.length < 4) return "";
	return `•••• ${digits.slice(-2)}`;
}

function publicTrackingFromPrisma(order, history = []) {
	return {
		id: order.id,
		s: statusEnumToNumber[order.status] ?? 0,
		c: {
			f: order.customerFirstName || "",
			l: maskLastName(order.customerLastName),
			p: maskPhone(order.customerPhone),
			loc: { d: order.district || "", cty: order.city || "" },
		},
		pr: { t: order.total ?? 0 },
		driver: order.driver?.username || "Not assigned",
		isExpress: order.isExpress ?? false,
		createdAt: order.createdAt,
		statusUpdatedAt: order.statusUpdatedAt,
		history: history
			.filter((entry) => ["creation", "status_change"].includes(entry.actionType))
			.map((entry) => ({
				action_type: entry.actionType,
				new_value:
					entry.actionType === "status_change"
						? statusEnumToNumber[entry.newValue?.status] ?? entry.newValue?.s ?? entry.newValue
						: null,
				created_at: entry.createdAt,
			})),
	};
}

function normalizeOrderPayload(orderData) {
	if (!orderData) return null;
	let payload = orderData;

	if (payload.merchant && !payload.m) {
		const status = legacyStatusMap[payload.status];
		if (status === undefined) {
			return null;
		}

		payload = {
			id: payload.id,
			m: payload.merchant,
			c: {
				f: payload.customer?.firstName,
				l: payload.customer?.lastName,
				p: payload.customer?.phone,
				loc: {
					d: payload.customer?.location?.district,
					cty: payload.customer?.location?.city,
					a: payload.customer?.location?.address,
				},
			},
			pr: {
				t: payload.pricing?.totalPrice,
				d: payload.pricing?.deliveryCharge,
			},
			s: status,
			e: payload.e === true,
			eN: payload.eN || "",
			cb: payload.createdBy || "admin",
		};
	}

	return {
		id: payload.id,
		merchantUsername: payload.m,
		driverUsername: payload.driver || null,
		customerFirstName: payload.c?.f,
		customerLastName: payload.c?.l || "",
		customerPhone: payload.c?.p,
		district: payload.c?.loc?.d,
		city: payload.c?.loc?.cty,
		address: typeof payload.c?.loc?.a === "string" ? payload.c.loc.a.trim() : "",
		total: payload.pr?.t,
		deliveryCharge: payload.pr?.d,
		status: Number.isFinite(Number(payload.s))
			? Number(payload.s)
			: legacyStatusMap[payload.status] ?? undefined,
		isExpress: payload.e === true,
		expressNote: payload.eN || "",
	};
}

async function resolveMerchantId(username) {
	if (!username) return null;
	const merchant = await prisma.user.findFirst({
		where: { username, role: "MERCHANT" },
	});
	return merchant?.id || null;
}

async function resolveDriverId(username) {
	if (!username) return null;
	const driver = await prisma.user.findFirst({
		where: { username, role: "DRIVER" },
	});
	return driver?.id || null;
}

// Historical collection/payment links stay in place for receipts and audit.
// If a collected or paid status is undone, the next collect/pay action handles
// that old link as a financial adjustment instead of rejecting the status move.
async function findSettlementBlock(orderId, newStatusEnum) {
	// Historical collection/payment links are kept for receipts and audit. If a
	// collected or paid status is undone, the next collect/pay session records a
	// negative adjustment for that linked order instead of blocking the status.
	return null;
}

async function buildOrderCreateData(orderData, options = {}) {
	const payload = normalizeOrderPayload(orderData);
	if (!payload) {
		return { error: "Invalid order payload" };
	}

	const merchantId =
		options.merchantId || (await resolveMerchantId(payload.merchantUsername));
	if (!merchantId) {
		return { error: "Invalid merchant username" };
	}
	const driverId = payload.driverUsername
		? await resolveDriverId(payload.driverUsername)
		: null;
	if (payload.driverUsername && !driverId) {
		return { error: "Invalid driver username" };
	}

	// Merchants may type the phone inside the address box: pull it out so it is
	// stored in its own column. An explicit phone (admin form / API) wins.
	if (!String(payload.customerPhone || "").trim() && payload.address) {
		const extracted = extractPhoneFromText(payload.address, {
			defaultCountryCode: DEFAULT_COUNTRY_CODE,
		});
		if (!extracted.phone) {
			return { error: "Phone number not found in address" };
		}
		payload.customerPhone = extracted.phone;
		payload.address = extracted.address;
	}

	// ✅ FIXED: Allow 0 and negative prices - only check if they're null/undefined
	if (
		!payload.customerFirstName ||
		!payload.customerPhone ||
		payload.total == null ||  // ← Changed: allows 0, rejects null/undefined
		payload.deliveryCharge == null
	) {
		return { error: "Missing required customer or pricing fields" };
	}

	// A free-text address, a district+city location, or both must be provided.
	if (!payload.address && !(payload.district && payload.city)) {
		return { error: "Address or location is required" };
	}
	if (payload.address.length > 500) {
		return { error: "Address must be 500 characters or fewer" };
	}

	// ✅ Validate that prices are actual numbers (not NaN)
	if (!Number.isFinite(Number(payload.total))) {
		return { error: "Total price must be a valid number" };
	}
	if (!Number.isFinite(Number(payload.deliveryCharge))) {
		return { error: "Delivery charge must be a valid number" };
	}

	return {
		data: {
			id: payload.id,
			merchantId,
			driverId,
			customerFirstName: payload.customerFirstName,
			customerLastName: payload.customerLastName || "",
			customerPhone: payload.customerPhone,
			district: payload.district || "",
			city: payload.city || "",
			address: payload.address || "",
			total: Number(payload.total),
			deliveryCharge: Number(payload.deliveryCharge),
			createdBy: options.createdBy || payload.createdBy || "admin",
			status:
				options.status ||
				(Number.isFinite(payload.status) &&
				payload.status >= 0 &&
				payload.status <= 6
					? statusNumberToEnum[payload.status]
					: "WAREHOUSE"),
			statusUpdatedAt: new Date(),
			isExpress: Boolean(payload.isExpress),
			expressNote: payload.expressNote || "",
		},
	};
}

function buildOrderUpdateData(body) {
	const data = {};

	if (body.id !== undefined) {
		data.id = String(body.id).trim();
	}
	if (body.m) {
		data.merchantUsername = body.m;
	}
	if (body.driver !== undefined) {
		data.driverUsername = body.driver || null;
	}
	if (body.c) {
		if (body.c.f !== undefined) data.customerFirstName = body.c.f;
		if (body.c.l !== undefined) data.customerLastName = body.c.l;
		if (body.c.p !== undefined) data.customerPhone = body.c.p;
		if (body.c.loc) {
			if (body.c.loc.d !== undefined) data.district = body.c.loc.d;
			if (body.c.loc.cty !== undefined) data.city = body.c.loc.cty;
			if (body.c.loc.a !== undefined) data.address = String(body.c.loc.a ?? "").trim().slice(0, 500);
		}
	}
	if (body.pr) {
		if (body.pr.t !== undefined) data.total = Number(body.pr.t);
		if (body.pr.d !== undefined) data.deliveryCharge = Number(body.pr.d);
	}
	if (body.cb !== undefined) data.createdBy = body.cb;
	if (body.s !== undefined && Number.isFinite(Number(body.s))) {
		const numeric = Number(body.s);
		if (numeric >= 0 && numeric <= 6) {
			data.status = statusNumberToEnum[numeric];
		}
	}
	if (body.e !== undefined) data.isExpress = Boolean(body.e);
	if (body.eN !== undefined) data.expressNote = body.eN;

	return data;
}

export {
	orderFromPrisma,
	orderHistoryFromPrisma,
	publicTrackingFromPrisma,
	normalizeOrderPayload,
	resolveMerchantId,
	resolveDriverId,
	buildOrderCreateData,
	buildOrderUpdateData,
	findSettlementBlock,
};
