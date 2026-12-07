import { Router } from "express";
import authMiddleware, { authorize } from "../middleware/auth.middleware.js";
import asyncHandler from "../middleware/asyncHandler.js";
import {
	listCashEntries,
	createCashEntry,
	deleteCashEntry,
} from "../controllers/cash-entries.controller.js";

const router = Router();

router.get("/", authMiddleware, authorize("admin"), asyncHandler(listCashEntries));
router.post("/", authMiddleware, authorize("admin"), asyncHandler(createCashEntry));
router.delete("/:id", authMiddleware, authorize("admin"), asyncHandler(deleteCashEntry));

export default router;
