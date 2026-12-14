import { Router } from "express";
import multer from "multer";
import asyncHandler from "@shared/middleware/async.middleware";
import {
  requireAuth,
  authorize,
  requireAppAdministration,
} from "@kernel/auth/auth.middleware";
import { requireGuestAuth } from "@guest/guest.middleware";
import { requireMedicalClaimAccessToken } from "./mediclaim.middleware";
import {
  initiateMedicalClaim,
  resendMedicalClaimLink,
  getGuestClaimProfile,
  createGuestMedicalClaim,
  listGradeEligibilities,
  closeMedicalClaim,
  listMedicalClaims,
  getMedicalClaimById,
  exportMedicalClaimById,
  enqueueMedicalClaimExport,
  getMedicalClaimExportStatus,
  getMedicalClaimFormByToken,
  submitMedicalClaimForm,
  saveMedicalClaimDraft,
  listGuestMedicalClaims,
  getGuestMedicalClaimById,
  resubmitGuestMedicalClaim,
  setMedicalClaimBillApprovedAmounts,
  setMedicalClaimBillRemarks,
} from "./mediclaim.controller";
import {
  listEnrollmentsHandler,
  importEnrollmentsHandler,
  createEnrollmentHandler,
  updateEnrollmentHandler,
  changeEnrollmentContactHandler,
  initiateEnrollmentHandler,
  previewInitiateAllHandler,
  initiateAllEnrollmentsHandler,
  getInitiateAllStatusHandler,
} from "./mediclaim.enrollment.controller";

const router = Router();
export const APP_KEY = "MEDICAL_CLAIM";
const MODULE = "MEDICAL_CLAIM_INITIATION";
// The retiree list (add, import, edit, initiate): HR and administrators.
const ENROLLMENT_MODULE = "MEDICAL_CLAIM_ENROLLMENT";

const upload = multer({ storage: multer.memoryStorage() });

// ── Guest surface ──
router.get("/guest", requireGuestAuth, asyncHandler(listGuestMedicalClaims));
// Registered before "/guest/:id", or "profile" / "grades" are read as a claim id.
router.get(
  "/guest/profile",
  requireGuestAuth,
  asyncHandler(getGuestClaimProfile),
);
router.get(
  "/guest/grades",
  requireGuestAuth,
  asyncHandler(listGradeEligibilities),
);
router.post(
  "/guest/submit",
  requireGuestAuth,
  upload.array("billAttachments"),
  asyncHandler(createGuestMedicalClaim),
);
router.get(
  "/guest/:id",
  requireGuestAuth,
  asyncHandler(getGuestMedicalClaimById),
);
router.patch(
  "/guest/:id/resubmit",
  requireGuestAuth,
  upload.array("billAttachments"),
  asyncHandler(resubmitGuestMedicalClaim),
);

// ── Grade list (registered before "/:id") ──
router.get(
  "/grades",
  requireAuth,
  authorize(APP_KEY, MODULE, "read"),
  asyncHandler(listGradeEligibilities),
);

// ── Retiree enrollment list (yearly HR upload) ──
// Must be registered before "/:id", or "enrollments" is read as a claim id.
router.get(
  "/enrollments",
  requireAuth,
  authorize(APP_KEY, ENROLLMENT_MODULE, "read"),
  asyncHandler(listEnrollmentsHandler),
);
router.get(
  "/enrollments/initiate-all/preview",
  requireAuth,
  authorize(APP_KEY, ENROLLMENT_MODULE, "read"),
  asyncHandler(previewInitiateAllHandler),
);
router.get(
  "/enrollments/initiate-all/:jobId",
  requireAuth,
  authorize(APP_KEY, ENROLLMENT_MODULE, "read"),
  asyncHandler(getInitiateAllStatusHandler),
);
router.post(
  "/enrollments/import",
  requireAuth,
  authorize(APP_KEY, ENROLLMENT_MODULE, "write"),
  upload.single("file"),
  asyncHandler(importEnrollmentsHandler),
);
router.post(
  "/enrollments/initiate-all",
  requireAuth,
  authorize(APP_KEY, ENROLLMENT_MODULE, "write"),
  asyncHandler(initiateAllEnrollmentsHandler),
);
router.post(
  "/enrollments",
  requireAuth,
  authorize(APP_KEY, ENROLLMENT_MODULE, "write"),
  asyncHandler(createEnrollmentHandler),
);
router.patch(
  "/enrollments/:id",
  requireAuth,
  authorize(APP_KEY, ENROLLMENT_MODULE, "write"),
  asyncHandler(updateEnrollmentHandler),
);
// Exception to the email / mobile lock: administrators only.
router.post(
  "/enrollments/:id/contact",
  requireAuth,
  requireAppAdministration(async () => APP_KEY),
  asyncHandler(changeEnrollmentContactHandler),
);
router.post(
  "/enrollments/:id/initiate",
  requireAuth,
  authorize(APP_KEY, ENROLLMENT_MODULE, "write"),
  asyncHandler(initiateEnrollmentHandler),
);

// ── Internal staff surface ──
router.get(
  "/",
  requireAuth,
  authorize(APP_KEY, MODULE, "read"),
  asyncHandler(listMedicalClaims),
);
router.get(
  "/:id",
  requireAuth,
  authorize(APP_KEY, MODULE, "read"),
  asyncHandler(getMedicalClaimById),
);
router.get(
  "/export/:id",
  requireAuth,
  authorize(APP_KEY, MODULE, "read"),
  asyncHandler(exportMedicalClaimById),
);
router.post(
  "/export",
  requireAuth,
  authorize(APP_KEY, MODULE, "read"),
  asyncHandler(enqueueMedicalClaimExport),
);
router.get(
  "/export/status/:jobId",
  requireAuth,
  authorize(APP_KEY, MODULE, "read"),
  asyncHandler(getMedicalClaimExportStatus),
);
router.post(
  "/",
  requireAuth,
  authorize(APP_KEY, MODULE, "write"),
  asyncHandler(initiateMedicalClaim),
);
router.post(
  "/:id/resend-link",
  requireAuth,
  authorize(APP_KEY, MODULE, "write"),
  asyncHandler(resendMedicalClaimLink),
);
router.post(
  "/:id/close",
  requireAuth,
  authorize(APP_KEY, MODULE, "write"),
  asyncHandler(closeMedicalClaim),
);

router.patch(
  "/:id/bills/approved-amounts",
  requireAuth,
  authorize(APP_KEY, MODULE, "write"),
  asyncHandler(setMedicalClaimBillApprovedAmounts),
);

router.patch(
  "/:id/bills/remarks",
  requireAuth,
  authorize(APP_KEY, MODULE, "write"),
  asyncHandler(setMedicalClaimBillRemarks),
);

// ── First-touch, token-based (AWAITING_EX_EMPLOYEE only) ──
router.get(
  "/public/:token/grades",
  requireMedicalClaimAccessToken,
  asyncHandler(listGradeEligibilities),
);
router.get(
  "/public/:token",
  requireMedicalClaimAccessToken,
  asyncHandler(getMedicalClaimFormByToken),
);
router.post(
  "/public/:token/submit",
  requireMedicalClaimAccessToken,
  upload.array("billAttachments"),
  asyncHandler(submitMedicalClaimForm),
);
router.patch(
  "/public/:token/draft",
  requireMedicalClaimAccessToken,
  upload.array("billAttachments"),
  asyncHandler(saveMedicalClaimDraft),
);

export default router;
