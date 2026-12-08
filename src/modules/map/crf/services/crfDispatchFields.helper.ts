/**
 * modules/map/crf/services/crfDispatchFields.helper.ts
 *
 * Recipient + shipping-address validation, shared by every place a CRF's
 * dispatch details can be written:
 *   - crfDispatch.services.ts's updateDispatchDetails (post-approval edit,
 *     PUT /crf/:crfId/dispatch-details — still the only way to CHANGE these
 *     fields once the CRF has left OPEN)
 *   - crf.services.ts's createCrf / replaceCrfItems (draft-time capture, at
 *     the same time the souvenir lines are chosen — see this file's own
 *     header comment for why that moved here)
 *
 * Pulled out of crfDispatch.services.ts rather than left there and
 * re-implemented at the second call site — same required fields, same
 * email/pincode patterns, same "country must be India" rule would otherwise
 * have to be kept in sync by hand across two files (DRY).
 *
 * Only structural validation happens here (required fields present,
 * country is India, pincode is 6 digits). The real address validation (does
 * this PIN exist, does the state/city match it) is THCM's — it re-validates
 * on every Create Order call and returns INVALID_PIN / PIN_STATE_MISMATCH /
 * PIN_CITY_MISMATCH, which crfOrder.service.ts surfaces back to the
 * proposer. Duplicating THCM's PIN dataset here would just be a second copy
 * of logic that can drift from theirs.
 */

import { Prisma } from "../../../../prisma/generated/prisma/client";

import ApiError from "@shared/utils/apiError";

export const RECIPIENT_TYPES = [
  "SELF",
  "EMPLOYEE",
  "DEALER_CONTACT",
  "OTHER",
] as const;
export type RecipientType = (typeof RECIPIENT_TYPES)[number];

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PINCODE_PATTERN = /^\d{6}$/;

export type DispatchDetailsAddressInput = {
  line1: string;
  line2?: string;
  landmark?: string;
  city: string;
  district?: string;
  state: string;
  pincode: string;
  country?: string;
  company?: string;
  gstin?: string;
};

export type DispatchDetailsInput = {
  recipientType: RecipientType;
  recipientName: string;
  recipientPhone: string;
  recipientEmail: string;
  recipientOrganisation?: string;
  recipientUserId?: string;
  recipientContactId?: string;
  deliveryInstructions?: string;
  requiredByDate?: string;
  address: DispatchDetailsAddressInput;
};

export function assertNonEmpty(
  value: string | undefined,
  field: string,
): string {
  const trimmed = value?.trim();
  if (!trimmed) throw new ApiError(400, `${field} is required`);
  return trimmed;
}

export async function buildRecipientFields(
  tx: Prisma.TransactionClient,
  input: DispatchDetailsInput,
) {
  if (!RECIPIENT_TYPES.includes(input.recipientType)) {
    throw new ApiError(
      400,
      `recipientType must be one of: ${RECIPIENT_TYPES.join(", ")}`,
    );
  }

  const name = assertNonEmpty(input.recipientName, "recipientName");
  if (name.length > 255) {
    throw new ApiError(400, "recipientName must be at most 255 characters");
  }

  const phone = assertNonEmpty(input.recipientPhone, "recipientPhone");

  const email = assertNonEmpty(
    input.recipientEmail,
    "recipientEmail",
  ).toLowerCase();
  if (!EMAIL_PATTERN.test(email) || email.length > 255) {
    throw new ApiError(400, "recipientEmail must be a valid email address");
  }

  let recipientUserId: string | null = null;
  if (input.recipientType === "EMPLOYEE") {
    recipientUserId = assertNonEmpty(input.recipientUserId, "recipientUserId");
    const user = await tx.user.findUnique({ where: { id: recipientUserId } });
    if (!user) throw new ApiError(400, "recipientUserId does not exist");
  }

  let recipientContactId: string | null = null;
  if (input.recipientType === "DEALER_CONTACT") {
    recipientContactId = assertNonEmpty(
      input.recipientContactId,
      "recipientContactId",
    );
    const contact = await tx.businessPartnerContact.findUnique({
      where: { id: recipientContactId },
    });
    if (!contact) throw new ApiError(400, "recipientContactId does not exist");
  }

  return {
    recipientType: input.recipientType,
    recipientName: name,
    recipientPhone: phone,
    recipientEmail: email,
    recipientOrganisation: input.recipientOrganisation?.trim() || null,
    recipientUserId,
    recipientContactId,
    deliveryInstructions: input.deliveryInstructions?.trim() || null,
    requiredByDate: input.requiredByDate
      ? new Date(input.requiredByDate)
      : null,
  };
}

export function buildAddressFields(address: DispatchDetailsAddressInput) {
  const line1 = assertNonEmpty(address.line1, "address.line1");
  const city = assertNonEmpty(address.city, "address.city");
  const state = assertNonEmpty(address.state, "address.state");
  const pincode = assertNonEmpty(address.pincode, "address.pincode");

  if (!PINCODE_PATTERN.test(pincode)) {
    throw new ApiError(400, "address.pincode must be exactly 6 digits");
  }

  const country = address.country?.trim() || "India";
  if (country.toLowerCase() !== "india") {
    // THCM only ships within India today — fail here rather than waiting
    // for THCM's own INVALID_COUNTRY response at order time.
    throw new ApiError(400, "address.country must be India");
  }

  return {
    addressLine1: line1,
    addressLine2: address.line2?.trim() || null,
    addressLandmark: address.landmark?.trim() || null,
    addressCity: city,
    addressDistrict: address.district?.trim() || null,
    addressState: state,
    addressPincode: pincode,
    addressCountry: country,
    addressCompany: address.company?.trim() || null,
    addressGstin: address.gstin?.trim() || null,
    addressValidatedAt: null, // set once crfOrder.service.ts gets a clean validation from THCM
  };
}

/** Both halves together — what every caller actually wants to write. */
export async function buildDispatchFields(
  tx: Prisma.TransactionClient,
  input: DispatchDetailsInput,
) {
  const recipientFields = await buildRecipientFields(tx, input);
  const addressFields = buildAddressFields(input.address);
  return { ...recipientFields, ...addressFields };
}
