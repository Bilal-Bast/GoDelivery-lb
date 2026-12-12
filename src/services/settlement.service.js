import { Prisma } from "@prisma/client";
import { removeOrderFromCollectionHistory } from "./collection-history.service.js";
import { notifyOrdersChanged } from "./merchant-webhook.service.js";

class SettlementValidationError extends Error {
	constructor(message, statusCode = 400) {
		super(message);
		this.name = "SettlementValidationError";
		this.statusCode = statusCode;
	}
}

function calculatePrepaidBalance({ legacyBalance = 0, ordersValue = 0, paid = 0 }) {
	const entitled = legacyBalance + ordersValue;
	return { entitled, paid, balance: entitled - paid };
}

function normalizeOrderIds(value) {
	const values = typeof value === "string" ? value.split(",") : value;
	if (!Array.isArray(values)) {
		throw new SettlementValidationError("orderIds must be a non-empty array");
	}
	const ids = values.map((id) => String(id).trim()).filter(Boolean);
	if (ids.length === 0) {
		throw new SettlementValidationError("Select at least one order");
	}
	return [...new Set(ids)];
}

function collectionOrderDirection(order) {
	if (order.collectionWasMistaken) return 1;
	return (order.collectionOrders?.length ?? 0) % 2 === 1 ? -1 : 1;
}

async function withCollectionStatusReopened(prisma, orders) {
	const candidates = orders.filter((order) => {
		const eligibleStatus =
			order.status === "DELIVERED" ||
			(order.status === "Canceled" && ["customer", "merchant"].includes(order.cancelledBy));
		const collectionCount = order.collectionOrders?.length ?? 0;
		const collectionStateMismatch =
			(collectionCount === 0 && Boolean(order.collectedBack)) ||
			(collectionCount > 0 && Boolean(order.collectedBack) !== (collectionCount % 2 === 1));
		return eligibleStatus && (collectionCount > 0 || collectionStateMismatch);
	});
	if (candidates.length === 0 || !prisma.orderHistory?.findMany) {
		return orders.map((order) => ({
			...order,
			collectionStatusReopened: false,
			collectionWasMistaken: false,
		}));
	}

	const histories = await prisma.orderHistory.findMany({
		where: {
			orderId: { in: candidates.map((order) => order.id) },
			actionType: { in: ["status_change", "update"] },
		},
		select: { orderId: true, actionType: true, oldValue: true, newValue: true, createdAt: true },
	});
	const historiesByOrder = new Map();
	for (const entry of histories) {
		if (!historiesByOrder.has(entry.orderId)) historiesByOrder.set(entry.orderId, []);
		historiesByOrder.get(entry.orderId).push(entry);
	}
	const reopenedIds = new Set();
	const mistakenIds = new Set();
	for (const order of candidates) {
		const orderHistory = historiesByOrder.get(order.id) || [];
		const latestCollectionAt = Math.max(
			...(order.collectionOrders || []).map((link) => new Date(link.createdAt).getTime()),
		);
		const relevantHistory = (Number.isFinite(latestCollectionAt)
			? orderHistory.filter((entry) => new Date(entry.createdAt).getTime() >= latestCollectionAt)
			: orderHistory
		).sort((left, right) => new Date(left.createdAt) - new Date(right.createdAt));
		const isCollectedStatus = (value) => value === "COLLECTED" || Number(value) === 6;
		const isPickedUpStatus = (value) =>
			Number(value) === 2 || ["PICKED_UP", "PICKED UP"].includes(String(value ?? "").trim().toUpperCase());
		const hasNonCollectedStatus = (value) => value !== undefined && value !== null && !isCollectedStatus(value);
		let statusIsCollected = Number.isFinite(latestCollectionAt) || Boolean(order.collectedBack);
		for (const entry of relevantHistory) {
			const oldStatus = entry.oldValue?.status ?? entry.oldValue?.s;
			const newStatus = entry.newValue?.status ?? entry.newValue?.s ??
				(typeof entry.newValue === "number" || typeof entry.newValue === "string"
					? entry.newValue
					: undefined);
			if (isCollectedStatus(oldStatus)) statusIsCollected = true;
			if (isCollectedStatus(newStatus)) {
				statusIsCollected = true;
				continue;
			}
			// Some legacy histories include an intermediate manual Paid status
			// after the collection. If Edit Order then moves the order back to
			// Picked Up, treat the original collection as mistaken as well.
			if (entry.actionType === "update" && isPickedUpStatus(newStatus)) {
				reopenedIds.add(order.id);
				mistakenIds.add(order.id);
				statusIsCollected = false;
				continue;
			}
			if (hasNonCollectedStatus(newStatus) && statusIsCollected) {
				reopenedIds.add(order.id);
				if (entry.actionType === "update") mistakenIds.add(order.id);
				statusIsCollected = false;
			}
		}
	}
	return orders.map((order) => ({
		...order,
		collectionStatusReopened: reopenedIds.has(order.id),
		collectionWasMistaken: mistakenIds.has(order.id),
	}));
}

function isCollectionOrderActionable(order) {
	const eligibleStatus =
		order.status === "DELIVERED" ||
		(order.status === "Canceled" && ["customer", "merchant"].includes(order.cancelledBy));
	if (!eligibleStatus) return false;
	const hasAnotherDriverCollection = order.driverId && order.collectionOrders?.some(
		(link) => link.collection?.driverId && link.collection.driverId !== order.driverId,
	);
	if (hasAnotherDriverCollection && !order.collectionWasMistaken) return false;

	// A reopened order remains linked to its historical collection. Manual
	// status changes use a signed adjustment; Edit Order reversals marked as a
	// mistake are recollected positively and reconciled at settlement time.
	const collectionCount = order.collectionOrders?.length ?? 0;
	const collectionStateMatchesHistory =
		collectionCount === 0
			? !order.collectedBack
			: Boolean(order.collectedBack) === (collectionCount % 2 === 1);
	return collectionStateMatchesHistory || Boolean(order.collectionStatusReopened);
}

function validateCollectionOrders({ orders, requestedIds, driverId }) {
	const byId = new Map(orders.map((order) => [order.id, order]));
	const missing = requestedIds.filter((id) => !byId.has(id));
	if (missing.length > 0) {
		throw new SettlementValidationError(
			`Orders not found: ${missing.join(", ")}`,
			404,
		);
	}

	let grossAmount = 0;
	let feeEarningCount = 0;
	for (const id of requestedIds) {
		const order = byId.get(id);
		if (order.driverId !== driverId) {
			throw new SettlementValidationError(
				`Order ${id} is not assigned to the selected driver`,
			);
		}
		const hasAnotherDriverCollection = order.collectionOrders?.some(
			(link) => link.collection?.driverId && link.collection.driverId !== driverId,
		);
		if (hasAnotherDriverCollection && !order.collectionWasMistaken) {
			throw new SettlementValidationError(
				`Order ${id} has a previous collection for a different driver`,
			);
		}
		const collectionCount = order.collectionOrders?.length ?? 0;
		const collectionStateMismatch =
			(collectionCount === 0 && order.collectedBack) ||
			(collectionCount > 0 && Boolean(order.collectedBack) !== (collectionCount % 2 === 1));
		if (
			order.status === "COLLECTED" ||
			order.status === "Paid" ||
			(collectionStateMismatch && !order.collectionStatusReopened)
		) {
			throw new SettlementValidationError(`Order ${id} is already collected`);
		}

		const direction = collectionOrderDirection(order);
		if (order.status === "DELIVERED") {
			grossAmount += direction * (order.total ?? 0);
			feeEarningCount += direction;
			continue;
		}

		if (order.status === "Canceled" && order.cancelledBy === "customer") {
			grossAmount += direction * (order.deliveryCharge ?? 0);
			feeEarningCount += direction;
			continue;
		}

		if (order.status === "Canceled" && order.cancelledBy === "merchant") {
			continue;
		}

		throw new SettlementValidationError(
			`Order ${id} is not eligible for collection`,
		);
	}

	return { grossAmount, feeEarningCount };
}

function validatePaymentOrders({ orders, requestedIds, merchantId }) {
	const byId = new Map(orders.map((order) => [order.id, order]));
	const missing = requestedIds.filter((id) => !byId.has(id));
	if (missing.length > 0) {
		throw new SettlementValidationError(
			`Orders not found: ${missing.join(", ")}`,
			404,
		);
	}

	let amount = 0;
	for (const id of requestedIds) {
		const order = byId.get(id);
		if (order.merchantId !== merchantId) {
			throw new SettlementValidationError(
				`Order ${id} does not belong to the selected merchant`,
			);
		}
		if (order.status === "Paid" || (order.paymentOrders?.length ?? 0) > 0) {
			throw new SettlementValidationError(`Order ${id} is already paid`);
		}
		if (order.status !== "COLLECTED" || order.cancelledBy != null) {
			throw new SettlementValidationError(
				`Order ${id} is not eligible for merchant payment`,
			);
		}
		amount += (order.total ?? 0) - (order.deliveryCharge ?? 0);
	}

	return { amount };
}

function assertReturnNotPreviouslyLinked(existingReturn) {
	if (existingReturn) {
		throw new SettlementValidationError(
			"One or more orders have already been returned",
			409,
		);
	}
}

function validateReturnOrders({ orders, requestedIds }) {
	if (orders.length === requestedIds.length) return;
	const eligible = new Set(orders.map((order) => order.id));
	const rejected = requestedIds.filter((id) => !eligible.has(id));
	throw new SettlementValidationError(
		`Not returnable for this merchant: ${rejected.join(", ")}`,
		409,
	);
}

function returnCloseOutIds({ orders, isPrepaid }) {
	if (isPrepaid) return [];
	return orders.filter((order) => order.cancelledBy).map((order) => order.id);
}

async function previewCollectionSettlement({ prisma, driver, orderIds }) {
	const requestedIds = normalizeOrderIds(orderIds);
	const ordersRaw = await prisma.order.findMany({
		where: { id: { in: requestedIds } },
		include: {
			collectionOrders: {
				select: { id: true, createdAt: true, collection: { select: { driverId: true } } },
			},
		},
	});
	const orders = await withCollectionStatusReopened(prisma, ordersRaw);
	const { grossAmount, feeEarningCount } = validateCollectionOrders({
		orders,
		requestedIds,
		driverId: driver.id,
	});
	const deliveryFeeTotal = (driver.deliveryFee ?? 0) * feeEarningCount;
	return {
		orderIds: requestedIds,
		sourceOrders: orders,
		orders: requestedIds.map((id) => {
			const order = orders.find((entry) => entry.id === id);
			const direction = collectionOrderDirection(order);
			const earnsFee =
				order.status === "DELIVERED" || order.cancelledBy === "customer";
			const baseCollectionValue =
				order.status === "DELIVERED"
					? order.total ?? 0
					: order.cancelledBy === "customer"
						? order.deliveryCharge ?? 0
						: 0;
			return {
				id: order.id,
				status: order.status,
				cancelledBy: order.cancelledBy,
				total: order.total ?? 0,
				deliveryCharge: order.deliveryCharge ?? 0,
				collectionValue: direction * baseCollectionValue,
				driverFee: earnsFee ? direction * (driver.deliveryFee ?? 0) : 0,
			};
		}),
		grossAmount,
		deliveryFeeTotal,
		netAmount: grossAmount - deliveryFeeTotal,
	};
}

async function previewPaymentSettlement({ prisma, merchant, orderIds }) {
	if (merchant.accountType === "PREPAID") {
		throw new SettlementValidationError(
			"This merchant is prepaid — use the prepaid advance workflow instead",
		);
	}
	const requestedIds = normalizeOrderIds(orderIds);
	const orders = await prisma.order.findMany({
		where: { id: { in: requestedIds } },
		include: { paymentOrders: { select: { id: true } } },
	});
	const { amount } = validatePaymentOrders({
		orders,
		requestedIds,
		merchantId: merchant.id,
	});
	const grossAmount = orders.reduce((sum, order) => sum + (order.total ?? 0), 0);
	const deliveryCharges = orders.reduce(
		(sum, order) => sum + (order.deliveryCharge ?? 0),
		0,
	);
	return {
		orderIds: requestedIds,
		sourceOrders: orders,
		orders: requestedIds.map((id) => {
			const order = orders.find((entry) => entry.id === id);
			return {
				id: order.id,
				total: order.total ?? 0,
				deliveryCharge: order.deliveryCharge ?? 0,
				payable: (order.total ?? 0) - (order.deliveryCharge ?? 0),
			};
		}),
		grossAmount,
		deliveryCharges,
		amount,
	};
}

async function runSerializableWithRetry(prisma, operation, maxAttempts = 3) {
	for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
		try {
			return await prisma.$transaction(operation, {
				isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
				 maxWait: 5000,
				 timeout: 20000,
			});
		} catch (error) {
			const retryable = error?.code === "P2034" || error?.code === "P2002";
			if (!retryable || attempt === maxAttempts) throw error;
		}
	}
	throw new Error("Settlement transaction retry limit reached");
}

async function createCollectionSettlement({
	prisma,
	driver,
	admin,
	orderIds,
	notes = "",
	paymentMethod = "CASH",
}) {
	const requestedIds = normalizeOrderIds(orderIds);
	const result = await runSerializableWithRetry(prisma, async (tx) => {
		const preview = await previewCollectionSettlement({
			prisma: tx,
			driver,
			orderIds: requestedIds,
		});
		const { grossAmount, deliveryFeeTotal, netAmount } = preview;
		const orders = preview.sourceOrders;
		for (const order of orders) {
			if (order.collectionWasMistaken) {
				await removeOrderFromCollectionHistory(tx, order.id);
			}
		}
		const last = await tx.driverCollection.findFirst({
			orderBy: { number: "desc" },
			select: { number: true },
		});
		const number = (last?.number ?? 0) + 1;
		const statusUpdatedAt = new Date();

		const collection = await tx.driverCollection.create({
			data: {
				number,
				driverId: driver.id,
				adminId: admin.id,
				amount: grossAmount,
				deliveryFee: deliveryFeeTotal,
				orders: {
					create: requestedIds.map((orderId) => ({ orderId })),
				},
			},
			include: {
				driver: true,
				admin: true,
				orders: { include: { order: { include: { merchant: true } } } },
			},
		});

		await tx.order.updateMany({
			where: { id: { in: requestedIds } },
			data: { status: "COLLECTED", collectedBack: true, statusUpdatedAt },
		});
		await tx.orderHistory.createMany({
			data: orders.map((order) => ({
				orderId: order.id,
				actionType: "status_change",
				oldValue: {
					status: order.status,
					statusUpdatedAt: order.statusUpdatedAt,
					collectedBack: order.collectedBack,
				},
				newValue: 6,
				performedBy: admin.username,
				metadata: {
					status_text: "Collected",
					collectionNumber: number,
					driverUsername: driver.username,
					note: notes,
				},
			})),
		});
		const transaction = await tx.financeTransaction.create({
			data: {
				type: "DRIVER_COLLECTION",
				amount: netAmount,
				paymentMethod,
				status: "DELIVERED",
				driverId: driver.id,
				adminId: admin.id,
				description: `Collection #${number} from driver ${driver.username}`,
				notes,
				date: new Date(),
			},
			include: {
				driver: { select: { username: true } },
				merchant: { select: { username: true } },
				admin: { select: { username: true } },
			},
		});
		await tx.financeAudit.create({
			data: {
				userId: admin.id,
				action: "Driver Collection",
				description: `Collected ${netAmount} from driver ${driver.username} (${requestedIds.length} orders)`,
				ip: "",
			},
		});

		return {
			collection,
			transaction,
			orderIds: requestedIds,
			grossAmount,
			deliveryFeeTotal,
			netAmount,
		};
	});
	// Orders are now COLLECTED; tell merchants who subscribed to status webhooks.
	notifyOrdersChanged(result.orderIds);
	return result;
}

async function createPaymentSettlement({
	prisma,
	merchant,
	admin,
	orderIds,
	notes = "",
	paymentMethod = "CASH",
}) {
	if (merchant.accountType === "PREPAID") {
		throw new SettlementValidationError(
			"This merchant is prepaid — pay them from the Finance page instead",
		);
	}
	const requestedIds = normalizeOrderIds(orderIds);
	const result = await runSerializableWithRetry(prisma, async (tx) => {
		const preview = await previewPaymentSettlement({
			prisma: tx,
			merchant,
			orderIds: requestedIds,
		});
		const { amount } = preview;
		const orders = preview.sourceOrders;
		const last = await tx.merchantPayment.findFirst({
			orderBy: { number: "desc" },
			select: { number: true },
		});
		const number = (last?.number ?? 0) + 1;
		const statusUpdatedAt = new Date();

		const payment = await tx.merchantPayment.create({
			data: {
				number,
				merchantId: merchant.id,
				adminId: admin.id,
				amount,
				notes,
				orders: { create: requestedIds.map((orderId) => ({ orderId })) },
			},
			include: {
				merchant: true,
				admin: true,
				orders: { include: { order: { include: { merchant: true } } } },
			},
		});
		await tx.order.updateMany({
			where: { id: { in: requestedIds } },
			data: { status: "Paid", statusUpdatedAt },
		});
		await tx.orderHistory.createMany({
			data: orders.map((order) => ({
				orderId: order.id,
				actionType: "status_change",
				oldValue: { status: order.status, statusUpdatedAt: order.statusUpdatedAt },
				newValue: 5,
				performedBy: admin.username,
				metadata: {
					status_text: "Paid",
					paymentNumber: number,
					merchantUsername: merchant.username,
					note: notes,
				},
			})),
		});

		let transaction = null;
		if (amount !== 0) {
			transaction = await tx.financeTransaction.create({
				data: {
					type: amount >= 0 ? "MERCHANT_PAYMENT" : "CASH_IN",
					amount: Math.abs(amount),
					paymentMethod,
					status: "DELIVERED",
					merchantId: merchant.id,
					adminId: admin.id,
					description: `Payment #${number} to merchant ${merchant.username}`,
					notes,
					date: new Date(),
				},
				include: {
					driver: { select: { username: true } },
					merchant: { select: { username: true } },
					admin: { select: { username: true } },
				},
			});
		}
		await tx.financeAudit.create({
			data: {
				userId: admin.id,
				action: "Merchant Payment",
				description: `Paid merchant ${merchant.username} for ${requestedIds.length} orders`,
				ip: "",
			},
		});

		return { payment, transaction, orderIds: requestedIds, amount };
	});
	// Orders are now Paid; tell merchants who subscribed to status webhooks.
	notifyOrdersChanged(result.orderIds);
	return result;
}

function assertSettlementCanBeDeleted(kind, linkedOrderCount) {
	if (linkedOrderCount > 0) {
		throw new SettlementValidationError(
			`Cannot delete ${kind} with linked orders because a safe automatic reversal is not defined`,
			409,
		);
	}
}

export {
	SettlementValidationError,
	assertReturnNotPreviouslyLinked,
	assertSettlementCanBeDeleted,
	calculatePrepaidBalance,
	collectionOrderDirection,
	createCollectionSettlement,
	createPaymentSettlement,
	isCollectionOrderActionable,
	normalizeOrderIds,
	previewCollectionSettlement,
	previewPaymentSettlement,
	runSerializableWithRetry,
	returnCloseOutIds,
	validateCollectionOrders,
	validatePaymentOrders,
	validateReturnOrders,
	withCollectionStatusReopened,
};
