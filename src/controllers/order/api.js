import prisma from "../../config/prisma.js";
import { validatePaginationParams } from "../../utils/queryValidator.js";
import { parseOrderQuery } from "../../services/order-query.service.js";
import { csvDocument } from "../../services/csv.service.js";
import {
	statusNumberToEnum,
	statusEnumToNumber,
	statusNames,
} from "../../utils/orderStatus.js";
import {
	orderFromPrisma,
	orderHistoryFromPrisma,
	publicTrackingFromPrisma,
	resolveMerchantId,
	resolveDriverId,
	buildOrderCreateData,
	buildOrderUpdateData,
	findSettlementBlock,
} from "./mappers.js";
import { generateOrderId } from "../../services/order-id.service.js";
import { orderEvents } from "../../services/notification-events.service.js";
import { notifyOrdersChanged } from "../../services/merchant-webhook.service.js";
import { pickDeliveryCharge } from "../../services/store-order.service.js";
import { notifications } from "../../services/notification.service.js";
import { withCollectionStatusReopened } from "../../services/settlement.service.js";
import {
	OrderDeletionError,
	deleteOrderWithFinancialRecords,
} from "../../services/orderDeletion.service.js";
import {
	applyOrderCreationPolicy,
	buildOrderAccessWhere,
	cancellationAttribution,
	orderCancellationBlockReason,
	validateOrderTransition,
} from "../../services/order-policy.service.js";

async function getOrders(req, res, next) {
	try {
		let query;
		try { query = parseOrderQuery(req.query, req.user); }
		catch (error) { return res.status(400).json({ error: error.message }); }
		const { where, page, limit, skip, orderBy } = query;
		const totalPromise = prisma.order.count({ where });
		const ordersPromise = prisma.order.findMany({
			where,
			orderBy,
			skip,
			take: limit,
			include: {
				merchant: { select: { username: true } },
				driver: { select: { username: true } },
				collectionOrders: {
					orderBy: { createdAt: "desc" },
					include: { collection: { select: { number: true, amount: true, createdAt: true } } },
				},
			},
		});
		const [total, orders] = await Promise.all([totalPromise, ordersPromise]);

		res.json({
			data: orders.map((order) => orderFromPrisma(order)),
			pagination: {
				total,
				page,
				limit,
				pages: Math.ceil(total / limit),
				totalPages: Math.ceil(total / limit),
				hasNext: page * limit < total,
				hasPrevious: page > 1,
			},
		});
	} catch (error) {
		next(error);
	}
}

async function getOrderSummary(req, res, next) {
	try {
		let query;
		try { query = parseOrderQuery(req.query, req.user); }
		catch (error) { return res.status(400).json({ error: error.message }); }

		const grouped = await prisma.order.groupBy({
			by: ["status"],
			where: query.where,
			_count: { _all: true },
			_sum: { total: true, deliveryCharge: true },
		});

		const countsByStatus = Object.fromEntries(statusNumberToEnum.map((_, index) => [String(index), 0]));
		let total = 0;
		let totalRevenue = 0;
		let totalDeliveryCharge = 0;

		for (const group of grouped) {
			const status = statusEnumToNumber[group.status];
			if (status !== undefined) countsByStatus[String(status)] = group._count._all;
			total += group._count._all;
			totalRevenue += group._sum.total || 0;
			totalDeliveryCharge += group._sum.deliveryCharge || 0;
		}

		res.json({ total, countsByStatus, totalRevenue, totalDeliveryCharge });
	} catch (error) {
		next(error);
	}
}

async function getOrdersByCurrentMerchant(req, res, next) {
	try {
		if (req.user?.role !== "merchant") return res.status(403).json({ error: "Merchant only" });
		if (!req.user?.id) {
			return res.status(400).json({ error: "Invalid user" });
		}
		let query;
		try { query = parseOrderQuery(req.query, req.user); }
		catch (error) { return res.status(400).json({ error: error.message }); }
		const { where, page, limit, skip, orderBy } = query;
		const total = await prisma.order.count({ where });

		const orders = await prisma.order.findMany({
			where,
			orderBy,
			...(Object.keys(req.query).length && { skip, take: limit }),
			include: {
				merchant: { select: { username: true } },
				driver: { select: { username: true } },
				paymentOrders: {
					orderBy: { createdAt: "desc" },
					include: { payment: { select: { number: true, amount: true, createdAt: true } } },
				},
			},
		});

		const mapped = orders.map((order) => orderFromPrisma(order));
		if (!Object.keys(req.query).length) return res.json(mapped);
		res.json({ data: mapped, pagination: { total, page, limit, pages: Math.ceil(total / limit), totalPages: Math.ceil(total / limit), hasNext: page * limit < total, hasPrevious: page > 1 } });
	} catch (error) {
		next(error);
	}
}

async function exportOrders(req, res, next) {
	try {
		const { ids, ...filters } = req.query;
		let query;
		try { query = parseOrderQuery(filters, req.user); }
		catch (error) { return res.status(400).json({ error: error.message }); }
		if (ids !== undefined) {
			if (typeof ids !== "string" || ids.length > 5000) return res.status(400).json({ error: "Invalid selected IDs" });
			const selected = ids.split(",").map((id) => id.trim());
			if (selected.length > 100 || selected.some((id) => !id || id.length > 50) || new Set(selected).size !== selected.length) return res.status(400).json({ error: "Invalid selected IDs" });
			query.where.id = { in: selected };
		}
		const orders = await prisma.order.findMany({
			where: query.where,
			orderBy: query.orderBy,
			take: 5001,
			select: {
				id: true, createdAt: true, status: true, merchant: { select: { username: true } },
				driver: { select: { username: true } }, customerFirstName: true,
				customerLastName: true, customerPhone: true, district: true, city: true,
				total: true, deliveryCharge: true, isExpress: true, expressNote: true,
				cancelledBy: true, collectedBack: true, returnedToMerchantAt: true,
			},
		});
		if (orders.length > 5000) return res.status(400).json({ error: "Export exceeds 5000 orders; narrow the filters" });
		const cell = (value, text = true) => ({ value, text });
		const rows = orders.map((order) => [
			cell(order.id), cell(order.createdAt.toISOString()), cell(order.status),
			cell(order.merchant?.username), cell(order.driver?.username),
			cell(order.customerFirstName), cell(order.customerLastName), cell(order.customerPhone),
			cell(order.district), cell(order.city), cell(order.total, false),
			cell(order.deliveryCharge, false), cell(order.isExpress), cell(order.expressNote),
			cell(order.cancelledBy), cell(order.collectedBack), cell(order.returnedToMerchantAt?.toISOString()),
		]);
		const csv = csvDocument(["orderId", "createdAt", "status", "merchant", "driver", "customerFirstName", "customerLastName", "customerPhone", "district", "city", "totalUSD", "deliveryChargeUSD", "isExpress", "expressNote", "cancelledBy", "collectedBack", "returnedToMerchantAt"], rows);
		res.set("Content-Type", "text/csv; charset=utf-8");
		res.set("Content-Disposition", `attachment; filename="GoDelivery-Orders-${new Date().toISOString().slice(0, 10)}.csv"`);
		res.send(csv);
	} catch (error) { next(error); }
}

async function previewOrderImport(req, res, next) {
	try {
		const rows = req.body?.rows;
		if (!Array.isArray(rows) || rows.length < 1 || rows.length > 200) return res.status(400).json({ error: "Import must contain 1–200 rows" });
		const ids = rows.map((row) => row?.order?.id);
		const duplicateIds = new Set(ids.filter((id, index) => ids.indexOf(id) !== index));
		const existing = await prisma.order.findMany({ where: { id: { in: ids.filter((id) => typeof id === "string") } }, select: { id: true } });
		const existingIds = new Set(existing.map((order) => order.id));
		const results = [];
		for (const row of rows) {
			const errors = [];
			const rowNumber = row?.rowNumber;
			const raw = row?.order;
			if (!Number.isInteger(rowNumber) || rowNumber < 2 || !raw || typeof raw !== "object") {
				results.push({ rowNumber, errors: ["Invalid row"] });
				continue;
			}
			if (typeof raw.id !== "string" || !raw.id.trim() || raw.id.length > 50) errors.push("Order ID must be 1–50 characters");
			if (duplicateIds.has(raw.id)) errors.push("Duplicate order ID in file");
			if (existingIds.has(raw.id)) errors.push("Order ID already exists");
			const orderData = applyOrderCreationPolicy(raw, req.user);
			if (req.user.role === "merchant") delete orderData.driver;
			const info = await buildOrderCreateData(orderData, req.user.role === "merchant"
				? { merchantId: req.user.id, status: "NEW", createdBy: req.user.username }
				: {});
			if (info.error) errors.push(info.error);
			if (info.data && (info.data.district || info.data.city)) {
				const city = await prisma.city.findFirst({ where: { nameEn: info.data.city, district: { nameEn: info.data.district } }, select: { id: true } });
				if (!city) errors.push("Invalid district/city combination");
			}
			results.push({ rowNumber, id: raw.id, merchant: req.user.role === "merchant" ? req.user.username : raw.m, driver: req.user.role === "merchant" ? null : raw.driver || null, district: info.data?.district, city: info.data?.city, errors });
		}
		res.json({ rows: results, valid: results.filter((row) => !row.errors.length).length, invalid: results.filter((row) => row.errors.length).length, mode: "sequential" });
	} catch (error) { next(error); }
}

// Moving a cancelled order back into the normal flow (re-opened, not settled)
// clears its cancellation so it is no longer treated as cancelled. Cancelled →
// Collected / Paid keep it: those are the "Cancelled Collected" / "Returned"
// settlements of a cancelled order.
const REOPEN_STATUSES = new Set(["WAREHOUSE", "NEW", "Picked_up", "DELIVERED"]);
function reopenedCancellationReset(previousStatus, nextStatus) {
	return previousStatus === "Canceled" && REOPEN_STATUSES.has(nextStatus)
		? { cancelledBy: null, cancelledFromStatus: null }
		: {};
}

async function getOrderById(req, res, next) {
	try {
		if (!req.params.id || req.params.id.length > 50) {
			return res.status(400).json({ error: "Invalid order ID" });
		}

		const order = await prisma.order.findFirst({
			where: buildOrderAccessWhere(req.user, req.params.id),
			include: {
				merchant: { select: { username: true } },
				driver: { select: { username: true } },
				collectionOrders: {
					orderBy: { createdAt: "desc" },
					include: { collection: { select: { number: true, amount: true, createdAt: true } } },
				},
				paymentOrders: {
					orderBy: { createdAt: "desc" },
					include: { payment: { select: { number: true, amount: true, createdAt: true } } },
				},
				returnOrders: { select: { id: true } },
				transactions: { select: { id: true } },
			},
		});

		if (!order) return res.status(404).json({ error: "Order not found" });

		const history = await prisma.orderHistory.findMany({
			where: { orderId: order.id },
			orderBy: { createdAt: "asc" },
		});

		res.json(orderFromPrisma(order, history.map(orderHistoryFromPrisma)));
	} catch (error) {
		next(error);
	}
}

// Diagnostic: reports whether an order has a lingering DriverCollection /
// MerchantPayment association and whether that association still matches
// the order's current status — the class of desync that made this order
// look "available" again on the Collect/Pay pages while the backend still
// rejected it as already collected/paid.
async function getOrderSettlementInfo(req, res, next) {
	try {
		const order = await prisma.order.findUnique({
			where: { id: req.params.id },
			select: { id: true, status: true, collectedBack: true },
		});
		if (!order) return res.status(404).json({ error: "Order not found" });

		const collectionLink = await prisma.collectionOrder.findFirst({
			where: { orderId: order.id },
			include: { collection: { select: { number: true, amount: true, createdAt: true } } },
		});
		const paymentLink = await prisma.paymentOrder.findFirst({
			where: { orderId: order.id },
			include: { payment: { select: { number: true, amount: true, createdAt: true } } },
		});

		const mismatch =
			(!!collectionLink && order.status !== "COLLECTED" && order.status !== "Paid") ||
			(!!paymentLink && order.status !== "Paid");

		res.json({
			id: order.id,
			status: order.status,
			collectedBack: order.collectedBack,
			collection: collectionLink
				? { number: collectionLink.collection.number, amount: collectionLink.collection.amount, createdAt: collectionLink.collection.createdAt }
				: null,
			payment: paymentLink
				? { number: paymentLink.payment.number, amount: paymentLink.payment.amount, createdAt: paymentLink.payment.createdAt }
				: null,
			mismatch,
		});
	} catch (error) {
		next(error);
	}
}

async function getOrdersByDriver(req, res, next) {
	try {
		const ordersRaw = await prisma.order.findMany({
			where: {
				driver: { username: req.params.driverUsername },
			},
			orderBy: { createdAt: "desc" },
			include: {
				merchant: { select: { username: true } },
				driver: { select: { username: true } },
				collectionOrders: {
					orderBy: { createdAt: "desc" },
					include: {
						collection: {
							select: { number: true, amount: true, createdAt: true, driverId: true },
						},
					},
				},
				paymentOrders: {
					orderBy: { createdAt: "desc" },
					include: { payment: { select: { number: true, amount: true, createdAt: true } } },
				},
			},
		});
		const orders = await withCollectionStatusReopened(prisma, ordersRaw);
		res.json(orders.map((order) => orderFromPrisma(order)));
	} catch (error) {
		next(error);
	}
}

async function getOrdersByMerchant(req, res, next) {
	try {
		if (req.user.role === "merchant" && req.user.username !== req.params.merchantName) {
			return res.status(403).json({ error: "Forbidden" });
		}
		const orders = await prisma.order.findMany({
			where: {
				merchant: { username: req.params.merchantName },
			},
			orderBy: { createdAt: "desc" },
			include: {
				merchant: { select: { username: true } },
				driver: { select: { username: true } },
			},
		});
		res.json(orders.map((order) => orderFromPrisma(order)));
	} catch (error) {
		next(error);
	}
}

async function createOrder(req, res, next) {
	try {
		let orderData = applyOrderCreationPolicy(req.body, req.user);
		if (req.user.role === "admin" && orderData.m) {
			const target = await prisma.user.findFirst({ where: { username: orderData.m, role: "MERCHANT" }, select: { blocked: true } });
			if (!target || target.blocked) return res.status(400).json({ error: "Merchant is unavailable" });
		}
		if (req.user.role === "merchant") delete orderData.driver;
		if (req.user.role === "merchant" && !String(orderData.id ?? "").trim()) {
			orderData = { ...orderData, id: await generateOrderId(req.user.id) };
		}
		// API clients may leave the delivery charge out: use the merchant's own
		// price for the order's district/city, as store imports do.
		if (req.user.role === "merchant" && orderData.pr && (orderData.pr.d === undefined || orderData.pr.d === null || orderData.pr.d === "")) {
			const charges = await prisma.deliveryCharge.findMany({
				where: { userId: req.user.id },
				select: { region: true, price: true },
			});
			orderData = {
				...orderData,
				pr: { ...orderData.pr, d: pickDeliveryCharge(charges, orderData.c?.loc?.d, orderData.c?.loc?.cty) },
			};
		}

		const createInfo = await buildOrderCreateData(orderData, {
			...(req.user.role === "merchant" ? { merchantId: req.user.id } : {}),
			...(req.user.role === "merchant" ? { status: "NEW" } : {}),
			...(req.user.role === "merchant"
				? { createdBy: req.user.username }
				: {}),
		});
		if (createInfo.error) {
			return res.status(400).json({ error: createInfo.error });
		}

		// The merchant's own order number. Unique per source, so retrying the
		// same create (e.g. after a timeout) cannot make a second delivery.
		// externalSource is per merchant because (externalSource, externalId) is
		// unique across all orders, and two shops may both have an order "1001".
		const ref = req.user.role === "merchant" && typeof req.body.ref === "string" ? req.body.ref.trim() : "";
		if (ref) {
			const externalSource = apiOrderSource(req.user.id);
			const existing = await prisma.order.findUnique({
				where: { externalSource_externalId: { externalSource, externalId: ref } },
				select: { id: true },
			});
			if (existing) {
				return res.status(409).json({ error: "An order with this ref already exists", order_id: existing.id });
			}
			createInfo.data.externalSource = externalSource;
			createInfo.data.externalId = ref;
		}

		const historyEntry = {
			orderId: createInfo.data.id,
			actionType: "creation",
			newValue: orderData,
			performedBy: createInfo.data.createdBy,
			metadata: { message: "Order created" },
		};

		const [order] = await prisma.$transaction([
			prisma.order.create({
				data: createInfo.data,
				include: {
					merchant: { select: { username: true } },
					driver: { select: { username: true } },
				},
			}),
			prisma.orderHistory.create({ data: historyEntry }),
		]);


		notifications.afterCommit(orderEvents(null, order, { createdByMerchant: req.user.role === "merchant" }));
		notifyOrdersChanged(order.id);
		res.status(201).json({
			message: "Order created successfully",
			order: orderFromPrisma(order, [historyEntry]),
		});
	} catch (error) {
		if (error.code === "P2002") {
			if (typeof req.body?.ref === "string" && req.body.ref.trim()) {
				return res.status(409).json({ error: "An order with this ID or ref already exists" });
			}
			return res.status(400).json({ error: "Order with this ID already exists" });
		}
		next(error);
	}
}

// Orders a merchant created through the API with their own order number.
const apiOrderSource = (merchantId) => `api:${merchantId}`;

async function getOrderByRef(req, res, next) {
	try {
		const ref = String(req.params.ref || "").trim();
		if (!ref || ref.length > 100) return res.status(400).json({ error: "Invalid ref" });
		const order = await prisma.order.findUnique({
			where: { externalSource_externalId: { externalSource: apiOrderSource(req.user.id), externalId: ref } },
			include: {
				merchant: { select: { username: true } },
				driver: { select: { username: true } },
			},
		});
		if (!order) return res.status(404).json({ error: "Order not found" });
		res.json(orderFromPrisma(order));
	} catch (error) {
		next(error);
	}
}

async function updateOrder(req, res, next) {
	try {
		const order = await prisma.order.findUnique({
			where: { id: req.params.id },
		});
		if (!order) return res.status(404).json({ error: "Order not found" });

		const updateData = buildOrderUpdateData(req.body);
		if (req.user.role === "admin" && updateData.driverUsername) {
			const target = await prisma.user.findFirst({ where: { username: updateData.driverUsername, role: "DRIVER" }, select: { blocked: true } });
			if (!target || target.blocked) return res.status(400).json({ error: "Driver is unavailable" });
		}

		if (Object.prototype.hasOwnProperty.call(updateData, "id")) {
			if (!updateData.id || updateData.id.length > 50) {
				return res.status(400).json({ error: "Invalid order ID" });
			}
			if (updateData.id !== req.params.id) {
				const existingOrder = await prisma.order.findUnique({
					where: { id: updateData.id },
					select: { id: true },
				});
				if (existingOrder) {
					return res.status(409).json({ error: "Order ID is already in use" });
				}
			}
		}

		// Same rule as updateOrderStatus: an update that moves the order to
		// Cancelled must record who cancelled so finance can attribute the
		// delivery charge. Explicit body value wins; otherwise default by
		// role (merchant cancelling their own order → "merchant", everyone
		// else acting on a customer's refusal → "customer").
		if (updateData.status === "Canceled" && order.status !== "Canceled") {
			const bodyCancelledBy = ["merchant", "customer"].includes(req.body.cancelledBy)
				? req.body.cancelledBy
				: null;
			updateData.cancelledBy =
				bodyCancelledBy ||
				(req.user.role === "merchant" ? "merchant" : "customer");
			updateData.cancelledFromStatus = order.status;
		}
		Object.assign(updateData, reopenedCancellationReset(order.status, updateData.status));

		const relations = {};
		let resolvedDriverId = order.driverId;
		if (updateData.merchantUsername) {
			const merchantId = await resolveMerchantId(updateData.merchantUsername);
			if (!merchantId) {
				return res.status(400).json({ error: "Invalid merchant username" });
			}
			relations.merchant = { connect: { id: merchantId } };
			delete updateData.merchantUsername;
		}
		if (Object.prototype.hasOwnProperty.call(updateData, "driverUsername")) {
			const driverId = updateData.driverUsername
				? await resolveDriverId(updateData.driverUsername)
				: null;
			if (updateData.driverUsername && !driverId) {
				return res.status(400).json({ error: "Invalid driver username" });
			}
			relations.driver = driverId ? { connect: { id: driverId } } : { disconnect: true };
			resolvedDriverId = driverId;
			delete updateData.driverUsername;
		}

		if (Object.keys(updateData).length === 0 && Object.keys(relations).length === 0) {
			return res.status(400).json({ error: "No valid fields to update" });
		}

		if (updateData.status && updateData.status !== order.status) {
			const transitionError = validateOrderTransition({
				role: req.user.role,
				currentStatus: order.status,
				nextStatus: updateData.status,
			});
			if (transitionError) {
				return res.status(409).json({ error: transitionError });
			}
			const blockReason = await findSettlementBlock(req.params.id, updateData.status);
			if (blockReason) {
				return res.status(409).json({ error: blockReason });
			}
			if (order.status === "COLLECTED") {
				// Preserve the history until the next collection action can reconcile
				// the old session. Edit Order reversals are treated as mistakes there;
				// direct status actions continue to use signed adjustments.
				const collectionCount = await prisma.collectionOrder.count({
					where: { orderId: order.id },
				});
				updateData.collectedBack = collectionCount % 2 === 1;
			}
		}

		// A driver handoff (order reassigned after one driver already picked
		// it up) can't skip straight to Delivered — the new driver has to
		// pick it up themselves first, which records them as the pickup
		// driver below.
		if (
			updateData.status === "DELIVERED" &&
			order.status !== "DELIVERED" &&
			order.pickedUpByDriverId &&
			order.pickedUpByDriverId !== resolvedDriverId
		) {
			return res.status(409).json({
				error: "This order was picked up by a different driver. It must be marked Picked Up by the currently assigned driver before it can be marked Delivered.",
			});
		}
		if (updateData.status === "Picked_up") {
			updateData.pickedUpByDriverId = resolvedDriverId;
		}

		// Snapshot the pre-update value of every field this request touches, so
		// POST /:id/undo can put them back. Stored under Prisma field names
		// because the undo handler feeds them straight into order.update().
		const oldValue = {};
		for (const field of Object.keys(updateData)) {
			if (Object.prototype.hasOwnProperty.call(order, field)) {
				oldValue[field] = order[field];
			}
		}
		if (relations.merchant) oldValue.merchantId = order.merchantId;
		if (relations.driver) oldValue.driverId = order.driverId;
		if (updateData.status !== undefined) {
			oldValue.statusUpdatedAt = order.statusUpdatedAt;
		}

		const finalOrderId = updateData.id || req.params.id;
		const historyEntry = {
			orderId: finalOrderId,
			actionType: "update",
			oldValue,
			newValue: req.body,
			performedBy: req.user.username,
		};

		const updateWhere = req.dispatchAssignmentGuard
			? {
				id: req.params.id,
				updatedAt: req.dispatchAssignmentGuard.expectedUpdatedAt,
				status: req.dispatchAssignmentGuard.expectedStatus,
				driverId: null,
			}
			: { id: req.params.id };
		const [updatedOrder] = await prisma.$transaction([
			prisma.order.update({
				where: updateWhere,
				data: { ...updateData, ...relations },
				include: {
					merchant: { select: { username: true } },
					driver: { select: { username: true } },
				},
			}),
			prisma.orderHistory.create({ data: historyEntry }),
		]);

		notifications.afterCommit(orderEvents(order, updatedOrder));
		notifyOrdersChanged(updatedOrder.id);
		const fullHistory = await prisma.orderHistory.findMany({
			where: { orderId: finalOrderId },
			orderBy: { createdAt: "asc" },
		});

		res.json({
			message: "Order updated successfully",
			order: orderFromPrisma(updatedOrder, fullHistory.map(orderHistoryFromPrisma)),
		});
	} catch (error) {
		if (req.dispatchAssignmentGuard && error.code === "P2025") {
			return res.status(409).json({ error: "Order changed before assignment could be saved. Refresh the board." });
		}
		next(error);
	}
}

async function updateOrderStatus(req, res, next) {
	try {
		const { s, note } = req.body;
		const validStatuses = [0, 1, 2, 3, 4, 5, 6];

		if (s === undefined || !validStatuses.includes(Number(s))) {
			return res
				.status(400)
				.json({ error: "Invalid status. Must be a number 0-6." });
		}

		const numericStatus = Number(s);
		const historyEntry = {
			orderId: req.params.id,
			actionType: "status_change",
			newValue: numericStatus,
			performedBy: req.user.username,
			metadata: {
				status_text: statusNames[numericStatus],
				note: note || "",
			},
		};

		const query = {
			id: req.params.id,
		};
		if (req.user.role === "driver") {
			query.driverId = req.user.id;
		}

		const order = await prisma.order.findFirst({
			where: query,
		});
		if (!order) return res.status(404).json({ error: "Order not found" });

		// Pre-change snapshot for POST /:id/undo. Fields that this request
		// leaves alone are still recorded — restoring an unchanged value is a
		// no-op, and it keeps the undo complete when they do change below.
		historyEntry.oldValue = {
			status: order.status,
			statusUpdatedAt: order.statusUpdatedAt,
			pickedUpByDriverId: order.pickedUpByDriverId,
			cancelledBy: order.cancelledBy,
			cancelledFromStatus: order.cancelledFromStatus,
			expressNote: order.expressNote,
			collectedBack: order.collectedBack,
		};

		const targetStatus = statusNumberToEnum[numericStatus];
		if (targetStatus !== order.status) {
			const transitionError = validateOrderTransition({
				role: req.user.role,
				currentStatus: order.status,
				nextStatus: targetStatus,
			});
			if (transitionError) {
				return res.status(409).json({ error: transitionError });
			}
			const blockReason = await findSettlementBlock(req.params.id, targetStatus);
			if (blockReason) {
				return res.status(409).json({ error: blockReason });
			}
		}
		let collectionStateUpdate = {};
		if (order.status === "COLLECTED" && targetStatus !== "COLLECTED") {
			const collectionCount = await prisma.collectionOrder.count({
				where: { orderId: order.id },
			});
			collectionStateUpdate = { collectedBack: collectionCount % 2 === 1 };
		}

		// A driver handoff (order reassigned after one driver already picked
		// it up) can't skip straight to Delivered — the new driver has to
		// pick it up themselves first, which records them as the pickup
		// driver below.
		if (
			numericStatus === 3 &&
			order.status !== "DELIVERED" &&
			order.pickedUpByDriverId &&
			order.pickedUpByDriverId !== order.driverId
		) {
			return res.status(409).json({
				error: "This order was picked up by a different driver. Mark it Picked Up yourself before marking it Delivered.",
			});
		}

		// When cancelling through this generic status endpoint, still record
		// who cancelled so finance can attribute the delivery charge. Use the
		// explicit body value if given, otherwise default by role: a driver
		// cancels because the customer refused at the door → "customer";
		// a merchant cancelling their own order → "merchant"; admin acting on
		// a customer's request → "customer". (The dedicated /cancel endpoint
		// remains the precise path.)
		let cancellationData = {};
		if (numericStatus === 4 && order.status !== "Canceled") {
			const cancelledBy = cancellationAttribution(
				req.user.role,
				req.body.cancelledBy,
			);
			cancellationData = {
				cancelledBy,
				cancelledFromStatus: order.status,
			};
			historyEntry.metadata.cancelledBy = cancelledBy;
			historyEntry.metadata.cancelledFromStatus = order.status;
		}
		Object.assign(cancellationData, reopenedCancellationReset(order.status, statusNumberToEnum[numericStatus]));

		const [updatedOrder] = await prisma.$transaction([
			prisma.order.update({
				where: { id: req.params.id },
				data: {
					status: statusNumberToEnum[numericStatus],
					statusUpdatedAt: new Date(),
					expressNote: note || undefined,
					...collectionStateUpdate,
					...(numericStatus === 2 ? { pickedUpByDriverId: order.driverId } : {}),
					...cancellationData,
				},
				include: {
					merchant: { select: { username: true } },
					driver: { select: { username: true } },
				},
			}),
			prisma.orderHistory.create({ data: historyEntry }),
		]);

		notifications.afterCommit(orderEvents(order, updatedOrder));
		notifyOrdersChanged(updatedOrder.id);
		res.json({
			message: "Order status updated successfully",
			order: orderFromPrisma(updatedOrder),
		});
	} catch (error) {
		next(error);
	}
}

async function deleteOrder(req, res, next) {
	try {
		const order = await deleteOrderWithFinancialRecords({
			prisma,
			orderId: req.params.id,
			// Merchants can only delete their own orders while still NEW.
			...(req.user.role === "merchant"
				? { merchantId: req.user.id, requiredStatus: "NEW" }
				: {}),
		});
		if (!order) return res.status(404).json({ error: "Order not found" });

		res.json({
			message: "Order and its financial records deleted successfully",
			order: orderFromPrisma(order),
		});
	} catch (error) {
		if (error instanceof OrderDeletionError) {
			return res.status(error.statusCode).json({ error: error.message });
		}
		next(error);
	}
}

async function getOrderHistory(req, res, next) {
	try {
		const order = await prisma.order.findFirst({
			where: buildOrderAccessWhere(req.user, req.params.id),
			select: { id: true },
		});
		if (!order) return res.status(404).json({ error: "Order not found" });
		const history = await prisma.orderHistory.findMany({
			where: { orderId: req.params.id },
			orderBy: { createdAt: "asc" },
		});
		res.json(history.map(orderHistoryFromPrisma));
	} catch (error) {
		next(error);
	}
}

async function getCustomerByPhone(req, res, next) {
	try {
		const order = await prisma.order.findFirst({
			where: {
				...(req.user.role === "merchant" ? { merchantId: req.user.id } : {}),
				customerPhone: {
					contains: req.params.phone,
					mode: "insensitive",
				},
			},
			orderBy: { createdAt: "desc" },
			select: {
				customerFirstName: true,
				customerLastName: true,
				customerPhone: true,
				district: true,
				city: true,
			},
		});

		if (!order) return res.status(404).json({ error: "Customer not found" });
		res.json({
			f: order.customerFirstName,
			l: order.customerLastName,
			p: order.customerPhone,
			loc: { d: order.district, cty: order.city },
		});
	} catch (error) {
		next(error);
	}
}

async function trackOrder(req, res, next) {
	try {
		const order = await prisma.order.findUnique({
			where: { id: req.params.id },
			include: {
				merchant: { select: { username: true } },
				driver: { select: { username: true } },
			},
		});
		if (!order) return res.status(404).json({ error: "Order not found" });

		const history = await prisma.orderHistory.findMany({
			where: { orderId: order.id },
			orderBy: { createdAt: "asc" },
		});

		res.json(publicTrackingFromPrisma(order, history));
	} catch (error) {
		next(error);
	}
}

async function cancelOrder(req, res, next) {
	try {
		const { cancelledBy } = req.body;
 
		if (!cancelledBy || !["merchant", "customer"].includes(cancelledBy)) {
			return res.status(400).json({ error: "cancelledBy must be 'merchant' or 'customer'" });
		}
 
		const order = await prisma.order.findUnique({
			where: { id: req.params.id },
			include: {
				merchant: { select: { username: true } },
				driver: { select: { username: true } },
				_count: {
					select: { collectionOrders: true, paymentOrders: true },
				},
			},
		});
 
		if (!order) return res.status(404).json({ error: "Order not found" });
		if (order.status === "Canceled") {
			return res.status(400).json({ error: "Order is already cancelled" });
		}
		const cancellationBlock = orderCancellationBlockReason(order);
		if (cancellationBlock) {
			return res.status(409).json({
				error: cancellationBlock,
			});
		}
		const cancelledFromStatus = order.status;
 
		// Merchant owes the delivery charge whenever the CUSTOMER cancels
		// (pickup status no longer matters). Merchant cancellations are free.
		// The charge is only settled once the goods are collected back from
		// the driver — that's enforced in the finance queries.
		const deliveryChargeOwed =
			cancelledBy === "customer" ? order.deliveryCharge : 0;

		const historyEntry = {
			orderId: req.params.id,
			actionType: "cancellation",
			// Pre-change snapshot for POST /:id/undo.
			oldValue: {
				status: order.status,
				statusUpdatedAt: order.statusUpdatedAt,
				cancelledBy: order.cancelledBy,
				cancelledFromStatus: order.cancelledFromStatus,
			},
			newValue: { status: "Canceled", cancelledBy, cancelledFromStatus },
			performedBy: req.user.username,
			metadata: {
				cancelledBy,
				cancelledFromStatus,
				deliveryChargeOwed,
				note:
					cancelledBy === "merchant"
						? "Cancelled by merchant — no charges"
						: `Cancelled by customer — merchant owes delivery charge of $${deliveryChargeOwed} (settled once collected back)`,
			},
		};
 
		const [updatedOrder] = await prisma.$transaction([
			prisma.order.update({
				where: { id: req.params.id },
				data: {
					status: "Canceled",
					cancelledBy,
					cancelledFromStatus,
					statusUpdatedAt: new Date(),
				},
				include: {
					merchant: { select: { username: true } },
					driver: { select: { username: true } },
				},
			}),
			prisma.orderHistory.create({ data: historyEntry }),
		]);
 
		notifications.afterCommit(orderEvents(order, updatedOrder));
		notifyOrdersChanged(updatedOrder.id);
		return res.json({
			message: "Order cancelled successfully",
			order: orderFromPrisma(updatedOrder),
			deliveryChargeOwed,
		});
	} catch (error) {
		next(error);
	}
}

async function validateOrderId(req, res, next) {
	try {
		const { orderId, currentOrderId } = req.body;

		if (!orderId || orderId.trim() === "") {
			return res.status(400).json({
				exists: null,
				error: "Order ID is required",
			});
		}

		// Uses your Prisma setup
		const normalizedOrderId = String(orderId).trim();
		const normalizedCurrentOrderId = currentOrderId
			? String(currentOrderId).trim()
			: null;
		if (normalizedOrderId.length > 50) {
			return res.status(400).json({
				exists: null,
				error: "Order ID must be 50 characters or fewer",
			});
		}

		const existingOrder = await prisma.order.findUnique({
			where: { id: normalizedOrderId },
		});
		const exists = existingOrder !== null && existingOrder.id !== normalizedCurrentOrderId;

		res.status(200).json({
			exists,
			message: exists 
				? `Order ID "${normalizedOrderId}" already exists`
				: `Order ID "${normalizedOrderId}" is available`,
		});
	} catch (error) {
		console.error("Order ID validation error:", error);
		res.status(500).json({
			exists: null,
			error: "Failed to validate Order ID",
		});
	}
}

async function undoLastChange(req, res, next) {
	
	try {
		const { id: orderId } = req.params;

		// Get the latest history record for this order
		const lastChange = await prisma.orderHistory.findFirst({
			where: {
				orderId: String(orderId),
				actionType: {
					not: "undo",
				},
			},
			orderBy: {
				createdAt: "desc",
			},
		});

		if (!lastChange) {
			return res.status(400).json({
				error: "No previous change to undo",
			});
		}

		// Get current order
		const order = await prisma.order.findUnique({
			where: {
				id: String(orderId),
			},
		});

		if (!order) {
			return res.status(404).json({
				error: "Order not found",
			});
		}

		const oldValue = lastChange.oldValue;

		if (!oldValue || typeof oldValue !== "object") {
			return res.status(400).json({
				error: "Previous order values are unavailable",
			});
		}

		// ----------------------------------------
		// Which actions can be reversed
		// ----------------------------------------
		const UNDOABLE_ACTIONS = ["update", "status_change", "cancellation"];

		if (!UNDOABLE_ACTIONS.includes(lastChange.actionType)) {
			return res.status(400).json({
				error: `Cannot undo action: ${lastChange.actionType}`,
			});
		}

		// Only these columns are ever written back — a history record can't be
		// used to set anything the writing endpoints don't own.
		const RESTORABLE_FIELDS = [
			"id",
			"merchantId",
			"driverId",
			"pickedUpByDriverId",
			"customerFirstName",
			"customerLastName",
			"customerPhone",
			"district",
			"city",
			"total",
			"deliveryCharge",
			"createdBy",
			"status",
			"statusUpdatedAt",
			"isExpress",
			"expressNote",
			"cancelledBy",
			"cancelledFromStatus",
			"collectedBack",
			"whatsappSent",
			"whatsappSentAt",
			"whatsappMessageId",
		];

		const revertData = {};
		for (const field of RESTORABLE_FIELDS) {
			if (Object.prototype.hasOwnProperty.call(oldValue, field)) {
				revertData[field] = oldValue[field];
			}
		}

		// A status change or cancellation is only meaningfully reversible if we
		// know what the status was beforehand.
		if (
			lastChange.actionType !== "update" &&
			(revertData.status === undefined || revertData.status === null)
		) {
			return res.status(400).json({
				error: "Previous status is unavailable",
			});
		}

		// The revert is itself a status change, so stamp it as of now rather
		// than restoring the old timestamp.
		if (revertData.status !== undefined) {
			revertData.statusUpdatedAt = new Date();
		}

		// Make sure there is something to revert
		if (Object.keys(revertData).length === 0) {
			return res.status(400).json({
				error: "No reversible changes found",
			});
		}

		// ----------------------------------------
		// Update order
		// ----------------------------------------
		const finalOrderId = revertData.id || String(orderId);
		const [updatedOrder] = await prisma.$transaction([
			prisma.order.update({
				where: {
					id: String(orderId),
				},
				data: revertData,
				include: {
					merchant: { select: { username: true } },
					driver: { select: { username: true } },
				},
			}),
			// Record the undo itself. actionType "undo" is excluded from the
			// lookup above, so undoing again steps back to the change before
			// the one just reversed rather than bouncing between two states.
			prisma.orderHistory.create({
				data: {
					orderId: finalOrderId,
					actionType: "undo",
					oldValue: order,
					newValue: revertData,
					performedBy: req.user?.username || "admin",
					metadata: {
						undoOf: lastChange.id,
						undoneAction: lastChange.actionType,
					},
				},
			}),
		]);
		notifyOrdersChanged(updatedOrder.id);

		const previousStatusLabel =
			statusNames[statusEnumToNumber[updatedOrder.status]] ||
			updatedOrder.status ||
			"Previous";

		return res.json({
			success: true,
			order: orderFromPrisma(updatedOrder),
			undoneAction: lastChange.actionType,
			previousStatusLabel,
		});
	} catch (error) {
		console.error("Undo order error:", error);

		return res.status(500).json({
			error: error.message,
		});
	}
}
 
export {
	validateOrderId,
	getOrders,
	getOrderSummary,
	exportOrders,
	previewOrderImport,
	getOrderById,
	getOrderSettlementInfo,
	getOrdersByMerchant,
	getOrdersByCurrentMerchant,
	getOrdersByDriver,
	createOrder,
	updateOrder,
	updateOrderStatus,
	deleteOrder,
	getOrderHistory,
	getCustomerByPhone,
	trackOrder,
	getOrderByRef,
	cancelOrder,
	undoLastChange,
};
