import { Router } from "express";
import authMiddleware, { authorize } from "../middleware/auth.middleware.js";
import asyncHandler from "../middleware/asyncHandler.js";
import {
	listCashEntries,
	createCashEntry,
	deleteCashEntry,
	expensesSummary,
	listExpenseCategories,
} from "../controllers/cash-entries.controller.js";

const router = Router();

router.use(authMiddleware, authorize("admin"));
router.get("/", asyncHandler(listCashEntries));
router.post("/", asyncHandler(createCashEntry));
router.get("/expense-categories", asyncHandler(listExpenseCategories));
router.get("/expenses/summary", asyncHandler(expensesSummary));
router.delete("/:id", asyncHandler(deleteCashEntry));

export default router;
