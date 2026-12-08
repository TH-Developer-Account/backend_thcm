/**
 * modules/map/crfDispatchDetails.service.ts
 *
 * PUT /crf/:crfId/dispatch-details — recipient + shipping address.
 *
 * Originally this was the ONLY place dispatch details could be written,
 * entered after EPC approval, before the order was placed with Shopify.
 * That is no longer true: crf.services.ts's createCrf / replaceCrfItems
 * now also accept dispatchDetails, captured at CRF draft time (alongside
 * the souvenir lines themselves) rather than waiting for approval — see
 * that file's header comment for why. This endpoint remains the one way to
 * CHANGE dispatch details once the CRF has left OPEN (APPROVED /
 * STOCK_SHORTFALL / ORDER_FAILED) — the "editable until ORDERED" rule — so
 * it's kept as its own file rather than folded into crf.service.ts: that
 * file owns CRF line items (drafting-time concern, gated on
 * CRF.status === OPEN); this one owns the post-approval dispatch-details
 * edit, gated on a disjoint set of statuses. Different lifecycle stage,
 * different status gate, same CRF — separating them keeps each file's
 * reason to change singular.
 *
 * The actual field validation (required fields present, country is India,
 * pincode is 6 digits) lives in crfDispatchFields.helper.ts, shared with
 * crf.services.ts so the two call sites can never drift.
 */

import { prisma } from "@shared/config/prisma";
import ApiError from "@shared/utils/apiError";
import type { AccessActor } from "@rbac/profile/access.types";
import {
  getCrfAccess,
  assertCrfAccess,
  DISPATCH_EDITABLE_STATUSES,
} from "@modules/map/crf/crfAccess.helper";
import { buildDispatchFields } from "@modules/map/crf/services/crfDispatchFields.helper";

export type {
  DispatchDetailsAddressInput,
  DispatchDetailsInput,
  RecipientType,
} from "@modules/map/crf/services/crfDispatchFields.helper";
import type { DispatchDetailsInput } from "@modules/map/crf/services/crfDispatchFields.helper";

type Actor = AccessActor & { id: string };

/**
 * updateDispatchDetails — all-or-nothing: either the full recipient +
 * address payload is saved, or nothing is (the request is rejected with
 * whatever field was missing/invalid). No partial-draft state to track.
 */
export async function updateDispatchDetails(
  actor: Actor,
  crfId: string,
  input: DispatchDetailsInput,
) {
  const access = await getCrfAccess(actor, crfId);
  assertCrfAccess(access);

  if (!access.isOwner) {
    throw new ApiError(
      403,
      "Only the CRF's creator can edit its dispatch details",
    );
  }
  const editableStatuses: readonly string[] = DISPATCH_EDITABLE_STATUSES;
  if (!editableStatuses.includes(access.crf.status)) {
    throw new ApiError(
      409,
      `Dispatch details can only be edited while the CRF is APPROVED, STOCK_SHORTFALL or ORDER_FAILED (current status: ${access.crf.status})`,
    );
  }

  return prisma.$transaction(async (tx) => {
    const dispatchFields = await buildDispatchFields(tx, input);

    const crf = await tx.cRF.update({
      where: { id: crfId },
      data: {
        ...dispatchFields,
        updated_by_id: actor.id,
      },
    });

    await tx.activityLog.create({
      data: {
        subjectType: "EVENT_PROPOSAL",
        subjectId: access.crf.epcId,
        actorId: actor.id,
        action: "CRF_DISPATCH_DETAILS_UPDATED",
        workflowId: null,
        stageId: null,
        metadata: { reason: "CRF dispatch details updated." },
      },
    });

    return crf;
  });
}
