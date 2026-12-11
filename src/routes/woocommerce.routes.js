import { Router } from "express";
import rateLimit from "express-rate-limit";
import authMiddleware, { authorize } from "../middleware/auth.middleware.js";
import asyncHandler from "../middleware/asyncHandler.js";
import {
	deleteConnection,
	getConnection,
	handleWebhook,
	regenerateSecret,
	saveConnection,
} from "../controllers/woocommerce.controller.js";

// Webhook: public + HMAC-authenticated. Mounted before the JSON sanitizer so
// WooCommerce's top-level `id` is not stripped.
export const wooWebhookRouter = Router();
wooWebhookRouter.post(
	"/webhook/:token",
	rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false, message: { error: "Too many requests" } }),
	asyncHandler(handleWebhook),
);

// Merchant-managed connection settings.
export const wooConnectionRouter = Router();
wooConnectionRouter.use(authMiddleware, authorize("merchant"));
wooConnectionRouter.get("/", asyncHandler(getConnection));
wooConnectionRouter.put("/", asyncHandler(saveConnection));
wooConnectionRouter.post("/regenerate-secret", asyncHandler(regenerateSecret));
wooConnectionRouter.delete("/", asyncHandler(deleteConnection));
