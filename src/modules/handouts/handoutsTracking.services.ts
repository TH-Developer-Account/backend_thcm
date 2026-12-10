// handouts/handoutsTracking.services.ts
//
// Inbound half of Handouts' Shopify order tracking — the HANDOUT branch of
// the shared /crf/order/tracking webhook (see modules/map/shopifyTracking.
// controller.ts for the dispatch-by-channel). Mirrors crfOrder.services.ts's
// recordShopifyTracking: same reliable-key lookup (shopifyOrderId, @unique),
// same "no MAP actor behind this call" posture (actorId: null on the
// ActivityLog row).
//
// SHIPPED handouts: this webhook only ever records tracking info. Closing
// (CLOSED) still happens exclusively through the delivery team's manual
// deliver() flow in handoutsDecision.services.ts — a courier shipment isn't
// "delivered" just because Shopify dispatched it.
//
// HAND_DELIVERY handouts: there is no courier and nothing to track, so
// THCM/Shopify's confirmation that the order was fulfilled as a hand-carry
// pickup (isShipping: false) IS the fulfillment signal — there's no further
// manual step for a delivery team to perform here. This webhook therefore
// closes the request directly in that branch; the delivery team's manual
// "Request fulfilled" panel (HandoutDeliveryPanel.tsx) never gets a
// HAND_DELIVERY request to act on in practice, since assertValidHandoutTransition
// already refuses APPROVED -> CLOSED once this webhook has gotten there first.

import { prisma } from "@shared/config/prisma";
import ApiError from "@shared/utils/apiError";
import logger from "@shared/utils/logger";
import { HANDOUT_STATUS } from "./handoutStatus.constants";
import { safeNotifyHandoutEvent } from "./handoutsNotify.helper";

export type HandoutShopifyTrackingInput = {
  orderId: string;
  isShipping: boolean;
  trackingId?: string;
  trackingUrl?: string;
};

// System-attributed values for the HAND_DELIVERY auto-close below — there is
// no human delivery-team actor behind this transition, only THCM/Shopify's
// own fulfillment confirmation. Named here, not inlined, so the one place
// that decides "what does a webhook-closed handout look like" stays a single
// edit point.
const HAND_DELIVERY_AUTO_CLOSE_HANDED_TO = "Confirmed via Shopify";
const HAND_DELIVERY_AUTO_CLOSE_NOTE =
  "Automatically closed — Shopify/THCM confirmed hand-carry fulfillment for this order.";

/**
 * HAND_DELIVERY has no courier and no manual check-off step: THCM's
 * isShipping: false callback is itself the fulfillment signal, so this
 * closes the request directly rather than waiting on the delivery team's
 * manual deliver() flow (which HAND_DELIVERY requests never reach in
 * practice once this has run).
 *
 * Idempotent by design — webhook delivery can retry: an already-CLOSED
 * handout is a no-op, not an error. A status other than APPROVED or CLOSED
 * is a genuine inconsistency, but since there's no human to retry an
 * inbound webhook call, this logs a warning rather than throwing (a 500
 * here would just make THCM retry forever).
 */
const closeHandDeliveryHandout = async (handoutId: string): Promise<void> => {
  const handout = await prisma.handoutRequest.findUnique({
    where: { id: handoutId },
    select: { status: true },
  });

  if (!handout) {
    logger.warn(
      `[handoutsTracking.service] Hand-carry confirmation for handout ${handoutId} — no HandoutRequest found, nothing to close`,
    );
    return;
  }

  if (handout.status === HANDOUT_STATUS.CLOSED) {
    logger.info(
      `[handoutsTracking.service] Hand-carry confirmation for handout ${handoutId} — already CLOSED, ignoring retried webhook`,
    );
    return;
  }

  if (handout.status !== HANDOUT_STATUS.APPROVED) {
    logger.warn(
      `[handoutsTracking.service] Hand-carry confirmation for handout ${handoutId} — status is ${handout.status}, expected APPROVED; not closing`,
    );
    return;
  }

  await prisma.$transaction(async (tx) => {
    await tx.handoutRequest.update({
      where: { id: handoutId },
      data: {
        status: HANDOUT_STATUS.CLOSED,
        closedAt: new Date(),
        deliveredById: null,
        handedToName: HAND_DELIVERY_AUTO_CLOSE_HANDED_TO,
        deliveredOn: new Date(),
        deliveryNote: HAND_DELIVERY_AUTO_CLOSE_NOTE,
      },
    });

    await tx.activityLog.create({
      data: {
        subjectType: "HANDOUT_REQUEST",
        subjectId: handoutId,
        actorId: null,
        // Reuses the same "DELIVERED" action the manual deliver() flow
        // writes, so the timeline renders identically either way; the
        // metadata is what actually distinguishes the two sources.
        action: "DELIVERED",
        workflowId: null,
        stageId: null,
        metadata: { source: "SHOPIFY_WEBHOOK_HAND_DELIVERY" },
      },
    });
  });

  // Strictly after the transaction has committed — same rule the SHIPPED
  // branch below follows for its own notification.
  await safeNotifyHandoutEvent({ handoutId, event: "DELIVERED" });
};

export async function recordHandoutShopifyTracking(
  input: HandoutShopifyTrackingInput,
): Promise<{ id: string }> {
  const handoutOrder = await prisma.handoutOrder.findUnique({
    where: { shopifyOrderId: input.orderId },
  });

  if (!handoutOrder) {
    throw new ApiError(
      404,
      `No Handout order found for Shopify order ${input.orderId}`,
    );
  }

  // HAND_DELIVERY — no courier, so this confirmation IS the fulfillment
  // signal. See closeHandDeliveryHandout's own doc comment for why this
  // closes the request directly instead of only logging.
  if (!input.isShipping) {
    await closeHandDeliveryHandout(handoutOrder.handoutId);
    return { id: handoutOrder.handoutId };
  }

  if (!input.trackingId?.trim() || !input.trackingUrl?.trim()) {
    throw new ApiError(
      400,
      "trackingId and trackingUrl are required when isShipping is true",
    );
  }

  await prisma.$transaction(async (tx) => {
    await tx.handoutOrder.update({
      where: { shopifyOrderId: input.orderId },
      data: {
        trackingNumber: input.trackingId,
        trackingUrl: input.trackingUrl,
        trackingUpdatedAt: new Date(),
      },
    });

    await tx.activityLog.create({
      data: {
        subjectType: "HANDOUT_REQUEST",
        subjectId: handoutOrder.handoutId,
        actorId: null,
        action: "HANDOUT_ORDER_TRACKING_UPDATED",
        workflowId: null,
        stageId: null,
        metadata: {
          shopifyOrderId: input.orderId,
          trackingId: input.trackingId,
          trackingUrl: input.trackingUrl,
        },
      },
    });
  });

  // Strictly after the transaction has committed — same rule crfOrder.
  // services.ts's recordShopifyTracking follows for its own notification.
  await safeNotifyHandoutEvent({
    handoutId: handoutOrder.handoutId,
    event: "TRACKING_UPDATED",
    trackingId: input.trackingId,
    trackingUrl: input.trackingUrl,
  });

  return { id: handoutOrder.handoutId };
}
