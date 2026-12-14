// One-off manual trigger for the InSite telemetry sync, bypassing the
// BullMQ queue/scheduler and the orchestrator's key-account/isConsiteMachine
// scoping entirely — runs runInsiteSync() unfiltered, so it fetches and
// writes telemetry for every machine InSite's assetDetail endpoint returns,
// not just the normal production scope. Intended for a one-time backfill
// after fixing the INSITE_API_BASE_URL 404, not for regular use — the
// scheduled sync (machineTelemetrySync.service.ts) remains the source of
// truth for ongoing runs and keeps the narrower scope.
//
// Run manually: npx ts-node -r tsconfig-paths/register scripts/runInsiteSyncOnce.ts

import { prisma } from "@shared/config/prisma";
import { runInsiteSync } from "@modules/machine-telemetry/machineTelemetryInsiteSync.service";

async function main(): Promise<void> {
  console.log(
    "Running InSite sync (unfiltered — all machines InSite returns)...",
  );

  const summary = await runInsiteSync();

  console.log(
    `Done. ${summary.succeeded}/${summary.total} machine(s) synced successfully.`,
  );
  if (summary.failed > 0) {
    console.log(
      `${summary.failed} machine(s) failed to map (missing VIN, bad coordinates, or missing hour-meter reading):`,
      summary.failedSerialNumbers,
    );
  }
}

main()
  .catch((error) => {
    console.error("InSite sync failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
