import ApiError from "@shared/utils/apiError";
import { buildEqualityFilters } from "@shared/utils/helpers";
import type { Prisma } from "../../prisma/generated/prisma/client";
import {
  ACCESS_REQUEST_CATEGORIES,
  EMPLOYEE_TYPES,
  DEPARTMENT_APPROVER_MAP,
  type AccessRequestCategory,
  type EmployeeType,
} from "./access-request.contants";

// Per-category shape checks on `details` are intentionally deferred —
// the IMAC field set is still being finalized, and ERP/NON_ERP checks
// will follow once that's settled. For now this just guards against an
// empty/missing payload so we don't persist a request with no details at all.
function validateDetailsForCategory(
  category: AccessRequestCategory,
  details: unknown,
): void {
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    throw new ApiError(400, "details must be a non-empty object");
  }
  if (Object.keys(details).length === 0) {
    throw new ApiError(400, "details cannot be empty");
  }
}

// Applicant = the person access is being requested for. Usually the
// requester themselves, but can be someone else (e.g. a non-employee/agency
// contact) — hence this is tracked separately from requesterId rather than
// pulled off the logged-in User record.
interface ApplicantPayload {
  applicantFirstName: string;
  applicantMiddleName?: string | null;
  applicantLastName: string;
  applicantDesignation: string;
  applicantEmployeeId?: string | null;
  applicantAgencyName?: string | null;
  applicantLocation?: string | null;
  applicantDepartment: string;
  applicantTelOffice?: string | null;
  applicantMobileNumber: string;
  applicantEmail: string;
}

interface AccessRequestPayload extends ApplicantPayload {
  category: string;
  employeeType: string;
  description: string;
  details: unknown;
}

// Mirrors the form's required fields (marked with * on the form):
// first name, last name, designation, department, mobile, email.
// Middle name, employee ID, agency name, location and tel office stay optional.
function validateApplicantPayload(payload: ApplicantPayload): void {
  const required: Array<[keyof ApplicantPayload, string]> = [
    ["applicantFirstName", "First name"],
    ["applicantLastName", "Last name"],
    ["applicantDesignation", "Designation"],
    ["applicantDepartment", "Department"],
    ["applicantMobileNumber", "Mobile number"],
    ["applicantEmail", "Email"],
  ];

  for (const [field, label] of required) {
    const value = payload[field];
    if (!value || !String(value).trim()) {
      throw new ApiError(400, `${label} is required`);
    }
  }
}

// Single entry point for validating a create-access-request payload.
// Keeps the controller focused on HTTP translation (SRP) — all the
// "is this input acceptable" logic lives here.
export function validateAccessRequestPayload(
  payload: AccessRequestPayload,
): void {
  const { category, employeeType, description, details } = payload;

  if (!ACCESS_REQUEST_CATEGORIES.includes(category as AccessRequestCategory)) {
    throw new ApiError(
      400,
      `category must be one of: ${ACCESS_REQUEST_CATEGORIES.join(", ")}`,
    );
  }

  if (!EMPLOYEE_TYPES.includes(employeeType as EmployeeType)) {
    throw new ApiError(
      400,
      `employeeType must be one of: ${EMPLOYEE_TYPES.join(", ")}`,
    );
  }

  if (!description || !description.trim()) {
    throw new ApiError(400, "description is required");
  }

  validateApplicantPayload(payload);
  validateDetailsForCategory(category as AccessRequestCategory, details);
}

// Format: ACC-<4-letter requester code>-<timestamp>, e.g. ACC-SYED-20260811143205
// Mirrors generateMedicalClaimReferenceNumber in modules/medi-claim/mediclaim.helper.ts.
export function generateAccessRequestReferenceNumber(
  requesterName: string,
): string {
  const letters = requesterName.replace(/[^a-zA-Z]/g, "").toUpperCase();
  const code = (letters + "XXXX").slice(0, 4);
  const timestamp = new Date()
    .toISOString()
    .replace(/[-:T.]/g, "")
    .slice(0, 14);
  return `ACC-${code}-${timestamp}`;
}

// Looks up the dynamic-stage approver for a department. Not called from the
// controller yet — workflow assignment for ACCESS_REQUEST is still deferred
// pending the template/stage discussion. Exported now so that discussion
// can wire it straight into a templateMatchResolvers-style resolver later
// without re-deriving this lookup.
export function resolveApproverIdForDepartment(department: string): string {
  const approverId = DEPARTMENT_APPROVER_MAP[department];
  if (!approverId) {
    throw new ApiError(
      400,
      `No approver configured for department "${department}"`,
    );
  }
  return approverId;
}

// Fields a caller may filter the listing by with an exact match. Kept to a
// short, deliberate allow-list (via buildEqualityFilters) so an arbitrary
// query param can't turn into an arbitrary Prisma filter.
const LISTING_EQUALITY_FIELDS = ["category", "employeeType", "status"];

// search matches against the fields a staff member would actually type —
// reference number or the applicant's name/email — not the requester's own
// profile, since the requester may not be who the search is about.
function buildSearchFilter(
  search: string | undefined,
): Prisma.AccessRequestWhereInput {
  if (!search) return {};
  return {
    OR: [
      { referenceNumber: { contains: search, mode: "insensitive" } },
      { applicantFirstName: { contains: search, mode: "insensitive" } },
      { applicantLastName: { contains: search, mode: "insensitive" } },
      { applicantEmail: { contains: search, mode: "insensitive" } },
    ],
  };
}

// Single place that turns "workspace + query params" into a Prisma where
// clause — keeps listAccessRequests itself thin (SRP), and is the one spot
// to extend if more filters are needed later.
export function buildAccessRequestWhereClause(
  workspaceId: string,
  query: Record<string, unknown>,
  search: string | undefined,
): Prisma.AccessRequestWhereInput {
  return {
    workspaceId,
    AND: [
      ...buildEqualityFilters(query, LISTING_EQUALITY_FIELDS),
      buildSearchFilter(search),
    ],
  };
}
