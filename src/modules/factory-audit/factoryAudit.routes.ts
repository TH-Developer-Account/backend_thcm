import { Router, type RequestHandler } from "express";
import multer from "multer";
import asyncHandler from "@shared/middleware/async.middleware";
import ApiError from "@shared/utils/apiError";
import {
  requireAuth,
  authorize,
  getAuthenticatedUser,
} from "@kernel/auth/auth.middleware";
import { hasModulePermission } from "@rbac/profile/accessPolicy";
import type { PermissionActionValue } from "@rbac/profile/access.types";
import {
  // ── Templates (Admin) ──
  createFactoryAuditTemplate,
  listFactoryAuditTemplates,
  getFactoryAuditTemplateById,
  updateFactoryAuditTemplateDraft,
  createFactoryAuditTemplateDraftVersion,
  publishFactoryAuditTemplate,

  // ── Instance scheduling + listing (Admin) ──
  scheduleFactoryAuditInstance,
  listFactoryAuditInstances,
  getFactoryAuditInstanceById,

  // ── Auditor surface: own assignment only ──
  saveFactoryAuditCheckpointScores,
  submitFactoryAuditAssignment,
  reviseFactoryAuditCheckpointScore,
  listMyFactoryAuditAssignments,
  getFactoryAuditAssignmentChecklist,
  uploadFactoryAuditEvidence,

  // ── Reassignment (Admin) ──
  reassignFactoryAuditAuditor,

  // ── Reviewer surface ──
  getFactoryAuditRoundProgress,
  getFactoryAuditRoundScoreComparison,
  finalizeFactoryAuditRoundScoring,
  submitFactoryAuditForApproval,
  flagFactoryAuditCheckpointForImprovement,
  unflagFactoryAuditCheckpoint,
  reopenFactoryAuditInstance,
  createFactoryAuditSubAudit,
} from "./factoryAudit.controller";

const router = Router();
export const APP_KEY = "FACTORY_AUDIT";
const MODULE_ADMIN = "FACTORY_AUDIT_ADMIN";
const MODULE_AUDITOR = "FACTORY_AUDIT_AUDITOR";
const MODULE_REVIEW = "FACTORY_AUDIT_REVIEW";

/**
 * OR-across-modules gate, scoped to Factory Audit only — not a change to
 * the shared authorize() middleware, which only checks a single module
 * key (see auth.middleware.ts: authorize(appKey, moduleKey, action)).
 * Admits a user who holds either the Admin or the Review module grant for
 * the given action.
 *
 * Closes the gap documented in factory-audit.permissions.ts's canReview
 * comment: the progress/comparison reads below used to authorize against
 * MODULE_ADMIN alone, so a Reviewer-only user (Review grant, no Admin
 * grant) could see the instance detail page's action buttons but 403 on
 * the very data those actions need.
 */
function authorizeAdminOrReview(action: PermissionActionValue): RequestHandler {
  return (request, _response, next) => {
    try {
      const actor = getAuthenticatedUser(request);
      const allowed =
        hasModulePermission(actor, action, APP_KEY, MODULE_ADMIN) ||
        hasModulePermission(actor, action, APP_KEY, MODULE_REVIEW);
      if (!allowed) {
        throw new ApiError(403, "You do not have access to this module");
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}

// memoryStorage, same as Dealer Audit's evidence upload (dealerAudit.routes.ts)
// — files are small photos streamed straight to S3, never written to disk.
const upload = multer({ storage: multer.memoryStorage() });

// ── Templates (Admin) ──

router.post(
  "/templates",
  requireAuth,
  authorize(APP_KEY, MODULE_ADMIN, "write"),
  asyncHandler(createFactoryAuditTemplate),
);
router.get(
  "/templates",
  requireAuth,
  authorize(APP_KEY, MODULE_ADMIN, "read"),
  asyncHandler(listFactoryAuditTemplates),
);
router.get(
  "/templates/:id",
  requireAuth,
  authorize(APP_KEY, MODULE_ADMIN, "read"),
  asyncHandler(getFactoryAuditTemplateById),
);
router.patch(
  "/templates/:id",
  requireAuth,
  authorize(APP_KEY, MODULE_ADMIN, "write"),
  asyncHandler(updateFactoryAuditTemplateDraft),
);
router.post(
  "/templates/:id/new-draft",
  requireAuth,
  authorize(APP_KEY, MODULE_ADMIN, "write"),
  asyncHandler(createFactoryAuditTemplateDraftVersion),
);
router.post(
  "/templates/:id/publish",
  requireAuth,
  authorize(APP_KEY, MODULE_ADMIN, "write"),
  asyncHandler(publishFactoryAuditTemplate),
);

// ── Instance scheduling + listing (Admin) ──

router.post(
  "/instances",
  requireAuth,
  authorize(APP_KEY, MODULE_ADMIN, "write"),
  asyncHandler(scheduleFactoryAuditInstance),
);
router.get(
  "/instances",
  requireAuth,
  authorize(APP_KEY, MODULE_ADMIN, "read"),
  asyncHandler(listFactoryAuditInstances),
);
router.get(
  "/instances/:id",
  requireAuth,
  authorize(APP_KEY, MODULE_ADMIN, "read"),
  asyncHandler(getFactoryAuditInstanceById),
);

// ── Auditor surface (own assignment only) ──
//
// Ownership is enforced inside the service (getOwnAssignmentOrThrow) —
// authorize() here only gates "does this user hold Factory Audit auditor
// access at all," same two-layer pattern Dealer Audit's "mine" routes use.

router.patch(
  "/assignments/:assignmentId/scores",
  requireAuth,
  authorize(APP_KEY, MODULE_AUDITOR, "write"),
  asyncHandler(saveFactoryAuditCheckpointScores),
);
router.post(
  "/assignments/:assignmentId/submit",
  requireAuth,
  authorize(APP_KEY, MODULE_AUDITOR, "write"),
  asyncHandler(submitFactoryAuditAssignment),
);
router.patch(
  "/assignments/:assignmentId/revise",
  requireAuth,
  authorize(APP_KEY, MODULE_AUDITOR, "write"),
  asyncHandler(reviseFactoryAuditCheckpointScore),
);
router.get(
  "/assignments/mine",
  requireAuth,
  authorize(APP_KEY, MODULE_AUDITOR, "read"),
  asyncHandler(listMyFactoryAuditAssignments),
);
router.get(
  "/assignments/:assignmentId/checklist",
  requireAuth,
  authorize(APP_KEY, MODULE_AUDITOR, "read"),
  asyncHandler(getFactoryAuditAssignmentChecklist),
);
router.post(
  "/assignments/:assignmentId/checkpoints/:checkpointId/evidence",
  requireAuth,
  authorize(APP_KEY, MODULE_AUDITOR, "write"),
  upload.single("photo"),
  asyncHandler(uploadFactoryAuditEvidence),
);

// ── Reassignment (Admin) ──
//
// Admin, not Reviewer — the same role that schedules instances and assigns
// auditors in the first place owns handing an assignment off mid-audit.

router.post(
  "/assignments/:assignmentId/reassign",
  requireAuth,
  authorize(APP_KEY, MODULE_ADMIN, "write"),
  asyncHandler(reassignFactoryAuditAuditor),
);

// ── Reviewer surface ──

router.get(
  "/instances/:id/progress",
  requireAuth,
  authorizeAdminOrReview("read"),
  asyncHandler(getFactoryAuditRoundProgress),
);
router.get(
  "/instances/:id/comparison",
  requireAuth,
  authorizeAdminOrReview("read"),
  asyncHandler(getFactoryAuditRoundScoreComparison),
);
router.post(
  "/instances/:id/finalize",
  requireAuth,
  authorize(APP_KEY, MODULE_REVIEW, "write"),
  asyncHandler(finalizeFactoryAuditRoundScoring),
);
router.post(
  "/instances/:id/submit-for-approval",
  requireAuth,
  authorize(APP_KEY, MODULE_REVIEW, "write"),
  asyncHandler(submitFactoryAuditForApproval),
);
router.patch(
  "/instances/:id/checkpoints/:checkpointId/flag",
  requireAuth,
  authorize(APP_KEY, MODULE_REVIEW, "write"),
  asyncHandler(flagFactoryAuditCheckpointForImprovement),
);
router.delete(
  "/instances/:id/checkpoints/:checkpointId/flag",
  requireAuth,
  authorize(APP_KEY, MODULE_REVIEW, "write"),
  asyncHandler(unflagFactoryAuditCheckpoint),
);
router.post(
  "/instances/:id/reopen",
  requireAuth,
  authorize(APP_KEY, MODULE_REVIEW, "write"),
  asyncHandler(reopenFactoryAuditInstance),
);
router.post(
  "/instances/:id/sub-audit",
  requireAuth,
  authorize(APP_KEY, MODULE_REVIEW, "write"),
  asyncHandler(createFactoryAuditSubAudit),
);

// No approve/reject/clarify routes here — those go through the existing
// generic workflow routes, same as DEALER_AUDIT_INSTANCE and MEDICAL_CLAIM,
// with subjectType: "FACTORY_AUDIT_INSTANCE".

export default router;
