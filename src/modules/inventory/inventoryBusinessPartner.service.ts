// modules/inventory/inventoryBusinessPartner.service.ts
//
// Ensures a BusinessPartner row exists (keyed by s4Id = SAP plant code)
// for every distinct plant the Inventory plant feed has reported this run,
// creating one with officeType/bpType PLANT when it's missing. Dealer rows
// are untouched here — their bpCode (ByD's CSITE_ID) is just recorded as
// text on Inventory, same as before; this module is plant-side only.
//
// Kept separate from inventorySync.service.ts (which only knows "write the
// Inventory table") and from businessPartner.services.ts (which owns BP
// validation/creation rules generally) — this file's one job is the
// resolve-or-create decision for a plant code.

import { prisma } from "@shared/config/prisma";
import logger from "@shared/utils/logger";
import { createBusinessPartner } from "@kernel/business-partner/businessPartner.services";
import { BusinessPartnerOfficeType } from "../../prisma/generated/prisma/client";

// Reuses the "PLANT" bpType value the frontend already offers in
// BUSINESS_PARTNER_TYPE_OPTIONS (admin/business-partners/utils/bp.types.ts)
// — not a new convention, just the existing one applied to auto-created rows.
const PLANT_BP_TYPE = "PLANT";

// SAP's plant codes coincidentally collide with some existing CUSTOMER s4Ids
// (confirmed: not the same entity, just the same code reused across SAP
// masters). s4Id has no @unique constraint on BusinessPartner, so a CUSTOMER
// row owning a given code is never treated as "this plant already has a BP"
// — a dedicated PLANT-type row is created alongside it instead.
const IGNORED_MATCH_BP_TYPE = ["CUSTOMER", "DEALER"];

export type PlantIdentity = {
  plantCode: string;
  plantName: string | null;
};

// Multiple machines share one plant — dedupe to one lookup/create per
// distinct plant code, not one per machine.
function dedupePlantIdentities(identities: PlantIdentity[]): PlantIdentity[] {
  const byCode = new Map<string, PlantIdentity>();
  for (const identity of identities) {
    if (!byCode.has(identity.plantCode)) {
      byCode.set(identity.plantCode, identity);
    }
  }
  return Array.from(byCode.values());
}

export async function ensurePlantBusinessPartnersExist(
  identities: PlantIdentity[],
): Promise<void> {
  const distinctPlants = dedupePlantIdentities(identities);
  if (distinctPlants.length === 0) return;

  const existing = await prisma.businessPartner.findMany({
    where: {
      s4Id: { in: distinctPlants.map((p) => p.plantCode) },
      bpType: { notIn: IGNORED_MATCH_BP_TYPE },
    },
    select: { s4Id: true },
  });
  const existingCodes = new Set(existing.map((bp) => bp.s4Id));

  const missing = distinctPlants.filter((p) => !existingCodes.has(p.plantCode));
  if (missing.length === 0) return;

  // Concurrent, not sequential: distinctPlants is already deduped by
  // plantCode above, so no two creates here can race over the same s4Id.
  const results = await Promise.allSettled(
    missing.map(({ plantCode, plantName }) =>
      createBusinessPartner({
        s4Id: plantCode,
        bpName: plantName ?? plantCode,
        officeType: BusinessPartnerOfficeType.PLANT,
        bpType: PLANT_BP_TYPE,
      }),
    ),
  );

  // One plant's bpName/validation failure shouldn't block the rest, or the
  // Inventory sync that called this — the Inventory row for it still gets
  // bpCode = plantCode either way (see inventoryMapper.ts), it just won't
  // resolve to a BusinessPartner until this is fixed and the next sync
  // run retries it.
  results.forEach((result, index) => {
    if (result.status === "rejected") {
      const { plantCode } = missing[index];
      logger.error(
        `[InventorySync] Failed to create BusinessPartner for plant ${plantCode}: ${
          result.reason instanceof Error ? result.reason.message : result.reason
        }`,
      );
    }
  });
}
