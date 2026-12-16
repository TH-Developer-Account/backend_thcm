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
  decideMedicalClaimHandler,
  remindMedicalClaimHandler,
  getPublicClaimProfile,
  savePublicClaimProfile,
  getGuestAccount,
  saveGuestAccount,
  sendGuestMobileOtp,
  changeGuestMobileHandler,
  requireMedicalAdminOrEscalation,
  getMyMedicalClaimAccess,
  getEscalationTeamHandler,
  saveEscalationTeamHandler,
  escalationCandidatesHandler,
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
// The retiree's own profile ("My Profile"): alternate contacts, address,
// spouse contacts. Mobile changes need an OTP sent to the new number; the
// email stays fixed (only an administrator can change it).
router.get("/guest/account", requireGuestAuth, asyncHandler(getGuestAccount));
router.put("/guest/account", requireGuestAuth, asyncHandler(saveGuestAccount));
router.post(
  "/guest/account/mobile/otp",
  requireGuestAuth,
  asyncHandler(sendGuestMobileOtp),
);
router.put(
  "/guest/account/mobile",
  requireGuestAuth,
  asyncHandler(changeGuestMobileHandler),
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

// ── Access + escalation team (registered before "/:id") ──
// What the logged-in user can oversee (admin / escalation team).
router.get(
  "/me/access",
  requireAuth,
  authorize(APP_KEY, MODULE, "read"),
  asyncHandler(getMyMedicalClaimAccess),
);
// The escalation team: Medical Claim administrators manage it from the UI.
// Stored as activity-log rows (latest wins) — no database change.
router.get(
  "/settings/escalation-team/candidates",
  requireAuth,
  requireAppAdministration(async () => APP_KEY),
  asyncHandler(escalationCandidatesHandler),
);
router.get(
  "/settings/escalation-team",
  requireAuth,
  requireAppAdministration(async () => APP_KEY),
  asyncHandler(getEscalationTeamHandler),
);
router.put(
  "/settings/escalation-team",
  requireAuth,
  requireAppAdministration(async () => APP_KEY),
  asyncHandler(saveEscalationTeamHandler),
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

// Approver / TCS: every line decision + the claim-level action in ONE call.
// Who may decide is checked against the claim's current workflow stage.
router.post(
  "/:id/decision",
  requireAuth,
  authorize(APP_KEY, MODULE, "read"),
  asyncHandler(decideMedicalClaimHandler),
);

// Expedite: an administrator or the escalation team reminds whoever the
// claim is waiting on.
router.post(
  "/:id/remind",
  requireAuth,
  authorize(APP_KEY, MODULE, "read"),
  requireMedicalAdminOrEscalation,
  asyncHandler(remindMedicalClaimHandler),
);

// ── First-touch, token-based (AWAITING_EX_EMPLOYEE only) ──
router.get(
  "/public/:token/grades",
  requireMedicalClaimAccessToken,
  asyncHandler(listGradeEligibilities),
);
router.get(
  "/public/:token/profile",
  requireMedicalClaimAccessToken,
  asyncHandler(getPublicClaimProfile),
);
router.put(
  "/public/:token/profile",
  requireMedicalClaimAccessToken,
  asyncHandler(savePublicClaimProfile),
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
