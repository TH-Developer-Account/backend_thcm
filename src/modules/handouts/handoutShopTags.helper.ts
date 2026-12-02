// handouts/handoutShopTags.helper.ts
//
// Resolves which Shopify product tags a Handouts requester is allowed to
// see, purely from their own User.division — enforced here, server-side,
// and never trusted from the client. See handoutShop.controller.ts for the
// one place this gates the catalog endpoint.
//
// Pure function, no Prisma/Express — the controller resolves the actor's
// division name and hands it in, so this stays unit-testable on its own.

import {
  HANDOUT_REGULAR_TAG,
  HANDOUT_EXTENDED_TAGS,
  HANDOUT_EXTENDED_DIVISIONS,
} from "./handoutStatus.constants";

// Case-insensitive, trimmed compare — a safety margin against minor
// formatting drift (e.g. stray whitespace from the EOR backfill), not a
// substitute for HANDOUT_EXTENDED_DIVISIONS actually holding the right
// Division.name values. An unmatched or null division is treated the same
// as any other non-extended division: Handout_Regular only, never an error
// — a requester with no division on file still sees the regular catalog.
export const resolveHandoutAllowedTags = (
  divisionName: string | null | undefined,
): string[] => {
  const normalized = divisionName?.trim().toLowerCase() ?? "";
  const isExtendedDivision = HANDOUT_EXTENDED_DIVISIONS.some(
    (division) => division.toLowerCase() === normalized,
  );

  return isExtendedDivision
    ? [...HANDOUT_EXTENDED_TAGS]
    : [HANDOUT_REGULAR_TAG];
};
