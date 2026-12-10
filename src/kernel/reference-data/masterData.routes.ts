import { Router } from "express";

import asyncHandler from "@shared/middleware/async.middleware";
import { requireAuth, requireSuperAdmin } from "@kernel/auth/auth.middleware";

import {
  getBudgetSummary,
  getMasterData,
  getProductsByType,
  manageMasterData,
  postBudgetSapSync,
} from "./masterData.controller";

const router = Router();

// Dropdown data is read by every app's forms, so any signed-in user may read
// it; only a super admin may change it.
router.use(requireAuth);

router.get("/", asyncHandler(getMasterData));
router.get("/products", asyncHandler(getProductsByType));
// MAP's own calculated figures for one budget (EPF/Handout "Budget Summary"
// panels) — NOT the old live SAP pull. That function (getBudgetOData) was
// removed from masterData.controller.ts; this route previously still
// pointed at it, which no longer compiles since it isn't exported. See
// getBudgetSummary's own doc comment in masterData.controller.ts.
router.get("/budget", asyncHandler(getBudgetSummary));
// Manual annual SAP pull for ONE budget, triggered from the Masters admin
// screen's Budget Master detail header ("Pull from SAP") — admin-gated,
// same as /manage, since it's an admin-only action that overwrites the
// sap*Amount snapshot columns. See budgetSapSync.service.ts.
router.post(
  "/budget/:budgetMasterId/sap-sync",
  requireSuperAdmin,
  asyncHandler(postBudgetSapSync),
);
router.post("/manage", requireSuperAdmin, asyncHandler(manageMasterData));

export default router;
