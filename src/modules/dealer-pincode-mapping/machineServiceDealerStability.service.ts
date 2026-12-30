// machineServiceDealerStability.service.ts
//
// Debounces a machine's resolved pincode before letting it change which
// service dealer the machine is assigned to.
//
// The problem: a machine's daily-resolved pincode (MachineTelemetry.pincode,
// via modules/machine-telemetry/utils/pincodeResolver.ts) can legitimately
// bounce around day to day -- in transit between sites, working across a
// pincode boundary -- without the machine having actually relocated. Updating
// the service dealer on every such change would flip-flop the assignment.
// This is the same "don't trust a noisy signal at face value" philosophy as
// modules/machine-telemetry/utils/dailyOperation.ts's gap-aware HMR deltas,
// applied to pincode stability instead of HMR readings.
//
// Design (confirmed): a pincode different from the committed one only gets
// promoted once it has shown up as the machine's latest pincode for
// STABILITY_THRESHOLD_DAYS consecutive daily syncs in a row -- tracked via
// the candidate* fields on MachineServiceDealerAssignment (see that model's
// schema.prisma comment). A brand-new machine's first-ever resolution
// commits immediately, since there's no prior assignment to protect against
// flip-flopping yet. A null/unresolved pincode reading is skipped entirely --
// it neither advances nor resets a candidate streak, same "never guess from
// a gap" rule pincode/HMR resolution already follows.
//
// Runs as the last step of runMachineTelemetrySync(), scoped to just the
// machines that were actually synced this run -- see that function for the
// call site. Intentionally decoupled from the sync services' internals: it
// re-reads each machine's latest pincode from MachineTelemetry rather than
// threading per-row pincodes through the sync summaries, so it has no effect
// on ConSiteSyncSummary/InsiteSyncSummary's shape.
import logger from "@shared/utils/logger";
import { resolveDealerForPincode } from "./dealerResolver.service";
import {
  clearCandidate,
  createCommittedAssignment,
  getAssignmentsBySerialNumber,
  getLatestPincodeBySerialNumber,
  incrementCandidate,
  promoteCandidate,
  startCandidate,
} from "./machineServiceDealerAssignment.service";

// Number of consecutive daily syncs a new pincode must hold before it's
// trusted enough to replace the committed service dealer assignment.
export const STABILITY_THRESHOLD_DAYS = 7;

export type ServiceDealerStabilitySummary = {
  evaluated: number;
  committedFirstTime: number;
  promoted: number;
  candidateStarted: number;
  candidateAdvanced: number;
  candidateCleared: number;
  skippedNoPincode: number;
  // A machine whose own evaluation threw -- isolated so one bad machine
  // (a transient DB error, an unexpected null, anything) never stops the
  // rest of the batch from being evaluated. Never thrown back to the
  // caller; see evaluateServiceDealerStability's per-machine try/catch.
  failed: number;
  failedSerialNumbers: string[];
};

type AssignmentRow = Awaited<
  ReturnType<typeof getAssignmentsBySerialNumber>
> extends Map<string, infer V>
  ? V
  : never;

/**
 * Evaluates service-dealer-assignment stability for the given machines,
 * using each one's latest MachineTelemetry pincode. Call once per daily
 * sync, scoped to the serial numbers that were actually synced that run.
 *
 * This function itself never throws: it's a best-effort step layered on top
 * of the telemetry sync, and a bug in it must never be able to affect the
 * MachineTelemetry rows the sync already wrote (this function only ever
 * reads that table, never writes it) or fail the sync job that called it.
 * Per-machine failures are caught, logged, and counted in the summary
 * rather than aborting the rest of the batch -- see the try/catch inside
 * the loop below. The two batched reads before the loop are the only way
 * this could still throw (e.g. the DB is unreachable); that's deliberately
 * left to the caller's own try/catch (runMachineTelemetrySync) as the
 * outer safety net, since there's nothing per-machine to isolate there.
 */
export async function evaluateServiceDealerStability(
  serialNumbers: string[],
): Promise<ServiceDealerStabilitySummary> {
  const summary: ServiceDealerStabilitySummary = {
    evaluated: 0,
    committedFirstTime: 0,
    promoted: 0,
    candidateStarted: 0,
    candidateAdvanced: 0,
    candidateCleared: 0,
    skippedNoPincode: 0,
    failed: 0,
    failedSerialNumbers: [],
  };

  if (serialNumbers.length === 0) return summary;

  const [latestPincodeBySerial, assignmentBySerial] = await Promise.all([
    getLatestPincodeBySerialNumber(serialNumbers),
    getAssignmentsBySerialNumber(serialNumbers),
  ]);

  for (const serialNumber of serialNumbers) {
    try {
      await evaluateOneMachine(
        serialNumber,
        latestPincodeBySerial.get(serialNumber),
        assignmentBySerial.get(serialNumber),
        summary,
      );
    } catch (error) {
      summary.failed++;
      summary.failedSerialNumbers.push(serialNumber);
      logger.error(
        `[ServiceDealerStability] ${serialNumber}: evaluation failed, skipping -- ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  logger.info(
    `[ServiceDealerStability] Evaluated ${summary.evaluated}/${serialNumbers.length} machine(s): ` +
      `${summary.committedFirstTime} first-time commit(s), ${summary.promoted} promotion(s), ` +
      `${summary.candidateStarted} new candidate(s), ${summary.candidateAdvanced} candidate(s) advanced, ` +
      `${summary.candidateCleared} candidate(s) cleared, ${summary.skippedNoPincode} skipped (no pincode), ` +
      `${summary.failed} failed.`,
  );

  return summary;
}

// One machine's decision, pulled out of the loop so the loop can wrap it in
// a per-machine try/catch -- see evaluateServiceDealerStability above. Pure
// routing logic plus the DB calls it needs; mutates `summary` in place
// (simplest way to keep one counter object without threading a return
// value back through every branch).
async function evaluateOneMachine(
  serialNumber: string,
  latestPincodeRaw: string | null | undefined,
  existing: AssignmentRow | undefined,
  summary: ServiceDealerStabilitySummary,
): Promise<void> {
  const latestPincode = latestPincodeRaw?.trim();
  if (!latestPincode) {
    // No reading this run, or the reading's pincode didn't resolve to any
    // boundary polygon -- skip entirely, don't touch committed or
    // candidate state either way.
    summary.skippedNoPincode++;
    return;
  }

  summary.evaluated++;

  if (!existing) {
    // First time this machine has ever been evaluated -- commit
    // immediately, nothing to protect against yet.
    const resolved = await resolveDealerForPincode(latestPincode);
    await createCommittedAssignment(serialNumber, latestPincode, resolved);
    summary.committedFirstTime++;
    return;
  }

  if (latestPincode === existing.pincode) {
    // Back at (or still at) the committed location. Drop any in-progress
    // candidate for a different pincode -- it never got to stay long
    // enough to be promoted.
    if (existing.candidatePincode) {
      await clearCandidate(existing.id);
      summary.candidateCleared++;
    }
    return;
  }

  // latestPincode differs from the committed one.
  if (existing.candidatePincode === latestPincode) {
    const newConsecutiveDays = (existing.candidateConsecutiveDays ?? 0) + 1;
    if (newConsecutiveDays >= STABILITY_THRESHOLD_DAYS) {
      const resolved = await resolveDealerForPincode(latestPincode);
      await promoteCandidate(existing.id, latestPincode, resolved);
      summary.promoted++;
      logger.info(
        `[ServiceDealerStability] ${serialNumber}: pincode stable at ${latestPincode} for ${newConsecutiveDays} days -- promoted (source: ${resolved.source}).`,
      );
    } else {
      await incrementCandidate(existing.id, newConsecutiveDays);
      summary.candidateAdvanced++;
    }
  } else {
    // No candidate yet, or the machine bounced to a third pincode mid-
    // streak -- (re)start the watch at day 1.
    await startCandidate(existing.id, latestPincode);
    summary.candidateStarted++;
  }
}
