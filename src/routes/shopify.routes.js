import { Router } from "express";
import rateLimit from "express-rate-limit";
import authMiddleware, { authorize } from "../middleware/auth.middleware.js";
import asyncHandler from "../middleware/asyncHandler.js";
import {
	deleteConnection,
	getConnection,
	handleWebhook,
	saveConnection,
} from "../controllers/shopify.controller.js";

// Webhook: public + HMAC-authenticated. Mounted before the JSON sanitizer so
// Shopify's top-level `id` is not stripped.
export const shopifyWebhookRouter = Router();
shopifyWebhookRouter.post(
	"/webhook/:token",
	rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false, message: { error: "Too many requests" } }),
	asyncHandler(handleWebhook),
);

// Merchant-managed connection settings.
export const shopifyConnectionRouter = Router();
shopifyConnectionRouter.use(authMiddleware, authorize("merchant"));
shopifyConnectionRouter.get("/", asyncHandler(getConnection));
shopifyConnectionRouter.put("/", asyncHandler(saveConnection));
shopifyConnectionRouter.delete("/", asyncHandler(deleteConnection));
