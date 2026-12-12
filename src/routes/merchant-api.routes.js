import { Router } from "express";
import authMiddleware, { authorize } from "../middleware/auth.middleware.js";
import asyncHandler from "../middleware/asyncHandler.js";
import {
	createApiKey,
	deleteApiKey,
	deleteWebhook,
	getApiSettings,
	listWebhookDeliveries,
	regenerateWebhookSecret,
	retryWebhookDelivery,
	saveWebhook,
	testWebhook,
} from "../controllers/merchant-api.controller.js";

// Mounted at /api/integrations/developer. Merchant dashboard only.
const router = Router();
router.use(authMiddleware, authorize("merchant"));

router.get("/", asyncHandler(getApiSettings));
router.post("/keys", asyncHandler(createApiKey));
router.delete("/keys/:id", asyncHandler(deleteApiKey));
router.put("/webhook", asyncHandler(saveWebhook));
router.delete("/webhook", asyncHandler(deleteWebhook));
router.post("/webhook/regenerate-secret", asyncHandler(regenerateWebhookSecret));
router.post("/webhook/test", asyncHandler(testWebhook));
router.get("/webhook/deliveries", asyncHandler(listWebhookDeliveries));
router.post("/webhook/deliveries/:id/retry", asyncHandler(retryWebhookDelivery));

export default router;
