// dealerResolver.service.ts
//
// Resolves which dealer (sales/service/parts, independently) is responsible
// for a given pincode -- the piece machine-telemetry's resolved-pincode path
// needs: a reading's pincode (modules/machine-telemetry/utils/pincodeResolver.ts)
// may not have its own DealerPincodeMapping row yet, so this falls back to
// the majority dealer among the pincode's district, per the original design
// discussion.
//
// Deliberately NOT persisted anywhere (no dealerId column on MachineTelemetry
// or Machine): DealerPincodeMapping is a current-snapshot table with no
// effective-dated history (see its schema comment), so resolution is done
// live, on demand, by whatever caller needs a dealer for a pincode -- a
// future API endpoint, a report, a CRF routing step, etc. Keeping this as a
// pure, standalone service function (not bolted onto the import pipeline or
// onto machine-telemetry) keeps it usable by any of them without a
// cross-module dependency pointing the wrong way.
import { prisma } from "@shared/config/prisma";
import type { ResolvedDealerRoles } from "./dealerPincodeMapping.types";

const UNRESOLVED: ResolvedDealerRoles = {
  salesDealerId: null,
  serviceDealerId: null,
  partsDealerId: null,
  source: "UNRESOLVED",
  district: null,
};

type RoleKey = "salesDealerId" | "serviceDealerId" | "partsDealerId";

// Majority dealer id for one role across a set of district rows. Ties are
// broken by lowest id -- arbitrary but deterministic, so the same district
// always resolves to the same dealer rather than flapping between
// equally-common candidates from one call to the next.
function majorityDealerId(
  rows: Record<RoleKey, string | null>[],
  role: RoleKey,
): string | null {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const id = row[role];
    if (!id) continue;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  if (counts.size === 0) return null;

  let best: string | null = null;
  let bestCount = -1;
  for (const [id, count] of counts) {
    if (count > bestCount || (count === bestCount && best !== null && id < best)) {
      best = id;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Resolves the sales/service/parts dealer responsible for a pincode.
 *
 * 1. Exact match on DealerPincodeMapping.pincode, if one exists.
 * 2. Otherwise, look up the pincode's district from the Pincode master and
 *    fall back to the majority dealer per role among that district's other
 *    mapped pincodes.
 * 3. Otherwise UNRESOLVED (no district known, or district has no mappings
 *    yet) -- never guessed.
 *
 * `pincode` is expected to already be a resolved 6-digit value (e.g. from
 * modules/machine-telemetry/utils/pincodeResolver.ts); null/empty short-
 * circuits to UNRESOLVED without a DB round trip.
 */
export async function resolveDealerForPincode(
  pincode: string | null | undefined,
): Promise<ResolvedDealerRoles> {
  const trimmed = pincode?.trim();
  if (!trimmed) return UNRESOLVED;

  const exact = await prisma.dealerPincodeMapping.findUnique({
    where: { pincode: trimmed },
    select: {
      salesDealerId: true,
      serviceDealerId: true,
      partsDealerId: true,
      district: true,
    },
  });
  if (exact) {
    return {
      salesDealerId: exact.salesDealerId,
      serviceDealerId: exact.serviceDealerId,
      partsDealerId: exact.partsDealerId,
      source: "EXACT_PINCODE",
      district: exact.district,
    };
  }

  // Pincode is office-level (several post offices can share one pincode
  // value) -- first match is enough just to read off the district, same
  // "first match wins" convention used elsewhere in this domain (the
  // Summary-sheet join, BusinessPartner vendor-code lookups).
  const pincodeMaster = await prisma.pincode.findFirst({
    where: { pincode: trimmed },
    select: { district: true },
  });
  const district = pincodeMaster?.district?.trim();
  if (!district) return UNRESOLVED;

  const districtRows = await prisma.dealerPincodeMapping.findMany({
    where: { district },
    select: { salesDealerId: true, serviceDealerId: true, partsDealerId: true },
  });
  if (districtRows.length === 0) {
    return { ...UNRESOLVED, district };
  }

  return {
    salesDealerId: majorityDealerId(districtRows, "salesDealerId"),
    serviceDealerId: majorityDealerId(districtRows, "serviceDealerId"),
    partsDealerId: majorityDealerId(districtRows, "partsDealerId"),
    source: "DISTRICT_FALLBACK",
    district,
  };
}
