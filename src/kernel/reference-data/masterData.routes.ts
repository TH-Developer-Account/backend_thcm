import { Router } from "express";

import asyncHandler from "@shared/middleware/async.middleware";
import { requireAuth, requireSuperAdmin } from "@kernel/auth/auth.middleware";

import {
  getBudgetSummary,
  getMasterData,
  getProductsByType,
  manageMasterData,
} from "./masterData.controller";

const router = Router();

// Dropdown data is read by every app's forms, so any signed-in user may read
// it; only a super admin may change it.
router.use(requireAuth);

router.get("/", asyncHandler(getMasterData));
router.get("/products", asyncHandler(getProductsByType));
// getBudgetSummary (MAP-calculated available/allotted amounts) replaces the
// old live SAP OData lookup (getBudgetOData) — see masterData.controller.ts.
router.get("/budget", asyncHandler(getBudgetSummary));
router.post("/manage", requireSuperAdmin, asyncHandler(manageMasterData));

export default router;
