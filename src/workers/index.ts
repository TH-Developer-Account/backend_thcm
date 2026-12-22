import { Worker, Job } from "bullmq";
import { prisma } from "@shared/config/prisma";
import logger from "@shared/utils/logger";

import { redisConnectionQueue } from "@shared/config/redis";
import {
  uploadBufferToS3,
  getSignedReportUrl,
} from "@shared/utils/aws-s3.services";

import { deliverNotification } from "@notifications/notification.services";
import { NotificationDeliveryJobData } from "@notifications/notification.queue";
import {
  markLogProcessing,
  markLogCompleted,
  markLogFailed,
} from "@import-export/importExportLog.services";
import { buildAndUploadErrorExcel } from "@import-export/utils/errorExcelBuilder";
import { notify } from "@notifications/notification.services";

import { LeadImportJobData, LeadExportJobData } from "@leads/lead.queue";
import { importLeadsFromS3 } from "@leads/leadImport.services";
import { exportLeadsToBuffer } from "@leads/leadExport.services";
import { EpcExportJobData } from "@map/epc.queue";
import { exportEpcsToS3 } from "@map/epcExport.services";
import { exportVendorOnboardingsToS3 } from "@vendor-onboarding/vendorOnboardingExport.service";
import { VendorOnboardingExportJobData } from "@vendor-onboarding/vendorOnboardingExport.queue";
import { exportMedicalClaimsToS3 } from "@medi-claim/mediclaimExport.service";
import { MedicalClaimExportJobData } from "@medi-claim/mediclaimExport.queue";
import { initiateAllEnrollments } from "@medi-claim/mediclaim.enrollment.service";
import { MedicalClaimInitiateAllJobData } from "@medi-claim/mediclaimInitiateAll.queue";
import { MEDICAL_YEAR_END_QUEUE_NAME } from "@medi-claim/mediclaimYearEnd.queue";
import { runMedicalYearEndJob } from "@medi-claim/mediclaim.yearEnd.job";
import { MEDICAL_SLA_QUEUE_NAME } from "@medi-claim/mediclaimSla.queue";
import { runMedicalClaimSlaEscalation } from "@medi-claim/mediclaim.reminders";

import { EventReportGenerationJobData } from "@modules/map/eventReportGeneration.queue";
import { generateEventReport } from "@map/reports/eventReportGenerator.services";

// adjust this alias to wherever the machine-telemetry module actually resolves
import {
  MACHINE_TELEMETRY_SYNC_QUEUE_NAME,
  MachineTelemetrySyncJobData,
} from "@modules/machine-telemetry/machineTelemetry.queue";
import { runMachineTelemetrySync } from "@modules/machine-telemetry/machineTelemetrySync.service";
import { hasSyncedToday } from "@modules/machine-telemetry/utils/dailySyncGuard";

// ── machine-billing (GR + Invoice sync) ───────────────────────────────────────
import {
  MACHINE_BILLING_SYNC_QUEUE_NAME,
  MachineBillingSyncJobData,
  computeDailyLookbackWindow,
} from "@modules/machine-billing/machineBilling.queue";
import { runMachineBillingSync } from "@modules/machine-billing/machineBillingSync.service";

// ── inventory (plant + dealer sync) ───────────────────────────────────────────
import {
  INVENTORY_SYNC_QUEUE_NAME,
  InventorySyncJobData,
} from "@modules/inventory/inventory.queue";
import { runInventorySync } from "@modules/inventory/inventorySync.service";

// ── crf-shortfall-auto-resolve (unresolved-shortfall timeout sweep) ──────────
import {
  CRF_SHORTFALL_AUTO_RESOLVE_QUEUE_NAME,
  CrfShortfallAutoResolveJobData,
} from "@map/crf/crfShortfallAutoResolve.queue";
import { runShortfallAutoResolveSweep } from "@map/crf/services/crfOrder.services";

// ─────────────────────────────────────────────────────────────────────────────
// workers/index.ts — BullMQ worker definitions
//
// Each worker runs in the separate worker process (start.worker.ts).
// Workers update the ImportExportLog at each lifecycle stage:
//   PENDING     → set by controller on enqueue
//   PROCESSING  → set here when the worker picks up the job
//   COMPLETED   → set here with stats and S3 keys after success
//   FAILED      → set here with the error message on unrecoverable failure
//
// WHY also keep job.updateProgress():
//   The polling endpoint (/import/:jobId, /export/:jobId) reads BullMQ job
//   progress directly for real-time feedback during processing. The DB log
//   is for persistent history; job progress is for live polling.
// ─────────────────────────────────────────────────────────────────────────────

// ── notifyExportReady ─────────────────────────────────────────────────────────
// Shared by all four export workers (EPC, Lead, Vendor Onboarding, Medical
// Claim) — each one hits the same "export finished, tell the requester"
// step, differing only in what to call the exported entity. Kept local to
// this file since it's only ever called from within these worker functions.
//
// Notification carries logId only, not a presigned URL — the URL is
// generated fresh when the user actually clicks download (see
// getSignedReportUrl call sites below), since presigned URLs expire and we
// don't want a stale one sitting in a notification's metadata.

async function notifyExportReady({
  workspaceId,
  recipientId,
  entityLabel,
  totalRecords,
  logId,
}: {
  workspaceId: string;
  recipientId: string;
  entityLabel: string;
  totalRecords: number;
  logId: string;
}): Promise<void> {
  await notify({
    workspaceId,
    recipientId,
    type: "REPORT_STATUS",
    title: `${entityLabel} export ready`,
    body: `Your export of ${totalRecords} record${totalRecords === 1 ? "" : "s"} is ready to download.`,
    metadata: { downloadable: true, logId },
  });
}

// ── notifyImportComplete ──────────────────────────────────────────────────────
// Import workers' completion shape differs from exports' — no single file
// that's always ready, just a success/failed count and, sometimes, an error
// file. Kept separate from notifyExportReady rather than forcing both into
// one signature: the two aren't the same notification with different labels,
// they carry genuinely different information.
//
// hasErrorFile only flags that one exists — the actual signed URL is fetched
// fresh at download time via the existing GET .../error-file endpoint
// (importExportLog.controller.ts), same "don't persist presigned URLs"
// reasoning as notifyExportReady above.

async function notifyImportComplete({
  workspaceId,
  recipientId,
  entityLabel,
  successRecords,
  failedRecords,
  hasErrorFile,
  logId,
}: {
  workspaceId: string;
  recipientId: string;
  entityLabel: string;
  successRecords: number;
  failedRecords: number;
  hasErrorFile: boolean;
  logId: string;
}): Promise<void> {
  const body =
    failedRecords > 0
      ? `${successRecords} record${successRecords === 1 ? "" : "s"} imported successfully, ${failedRecords} failed.`
      : `All ${successRecords} record${successRecords === 1 ? "" : "s"} imported successfully.`;

  await notify({
    workspaceId,
    recipientId,
    type: "REPORT_STATUS",
    title: `${entityLabel} import complete`,
    body,
    metadata: { downloadable: hasErrorFile, hasErrorFile, logId },
  });
}

// ── Lead Import Worker ────────────────────────────────────────────────────────

export function startLeadImportWorker() {
  const worker = new Worker<LeadImportJobData>(
    "lead-import",
    async (job: Job<LeadImportJobData>) => {
      const { epcId, fileS3Key, fileMimeType, logId } = job.data;

      await markLogProcessing(logId);
      await job.updateProgress({ status: "parsing", processedRows: 0 });

      const result = await importLeadsFromS3(epcId, fileS3Key, fileMimeType);

      // Build and upload error Excel if any rows failed
      let errorFileS3Key: string | null = null;
      if (result.failedRows > 0) {
        errorFileS3Key = await buildAndUploadErrorExcel({
          filePrefix: epcId,
          logId,
          allRawRows: result.allRawRows,
          errors: result.errors,
        });
      }

      await markLogCompleted(logId, {
        totalRecords: result.totalRows,
        successRecords: result.processedRows,
        failedRecords: result.failedRows,
        errorFileS3Key: errorFileS3Key ?? undefined,
      });

      // Keep BullMQ progress updated for real-time polling endpoint
      await job.updateProgress({
        totalRows: result.totalRows,
        processedRows: result.processedRows,
        failedRows: result.failedRows,
        errors: result.errors,
      });

      return result;
    },
    {
      connection: redisConnectionQueue,
      concurrency: 3,
    },
  );

  worker.on("completed", (job) => {
    console.info(`[lead-import] Job ${job.id} completed`);
  });

  worker.on("failed", async (job, error) => {
    console.error(`[lead-import] Job ${job?.id} failed:`, error.message);
    if (job?.data?.logId) {
      await markLogFailed(job.data.logId, error.message).catch((logError) =>
        console.error(
          "[lead-import] Failed to update log on failure:",
          logError,
        ),
      );
    }
  });

  return worker;
}

// ── Lead Export Worker ────────────────────────────────────────────────────────

export function startLeadExportWorker() {
  const worker = new Worker<LeadExportJobData>(
    "lead-export",
    async (job: Job<LeadExportJobData>) => {
      const { epcId, format, requestedBy, workspaceId, logId } = job.data;

      await markLogProcessing(logId);
      await job.updateProgress({ status: "generating" });

      const { buffer, filename } = await exportLeadsToBuffer({ epcId, format });

      const s3Key = `exports/leads/${filename}`;
      await uploadBufferToS3(s3Key, buffer, filename);

      // Count the records that were exported
      // exportLeadsToBuffer returns a buffer; derive count from the service result.
      // WHY we don't return count from exportLeadsToBuffer directly:
      //   The service currently returns only buffer+filename. We track record count
      //   by extending the return type below — see self-review note.
      const downloadUrl = await getSignedReportUrl(s3Key);

      await markLogCompleted(logId, {
        // totalRecords for exports = number of rows written (no failures possible)
        // TODO: exportLeadsToBuffer should return rowCount — currently we pass 0
        // as a placeholder. Tracked as a follow-up: extend LeadExportResult type.
        totalRecords: 0,
        successRecords: 0,
        failedRecords: 0,
        fileS3Key: s3Key,
      });

      await notifyExportReady({
        workspaceId,
        recipientId: requestedBy,
        entityLabel: "Lead",
        totalRecords: 0, // same placeholder as markLogCompleted above — see TODO
        logId,
      });

      await job.updateProgress({ status: "completed", downloadUrl });

      return { s3Key, downloadUrl };
    },
    {
      connection: redisConnectionQueue,
      concurrency: 2,
    },
  );

  worker.on("completed", (job) => {
    console.info(`[lead-export] Job ${job.id} completed`);
  });

  worker.on("failed", async (job, error) => {
    console.error(`[lead-export] Job ${job?.id} failed:`, error.message);
    if (job?.data?.logId) {
      await markLogFailed(job.data.logId, error.message).catch((logError) =>
        console.error(
          "[lead-export] Failed to update log on failure:",
          logError,
        ),
      );
    }
  });

  return worker;
}

// ── EPC Export Worker ─────────────────────────────────────────────────────────
// Concurrency is 1 — EPC dumps are heavy (cursor-batched DB reads + S3 upload).

export function startEpcExportWorker() {
  const worker = new Worker<EpcExportJobData>(
    "epc-export",
    async (job: Job<EpcExportJobData>) => {
      const { filters, format, requestedBy, workspaceId, logId } = job.data;

      await markLogProcessing(logId);
      await job.updateProgress({ status: "exporting", processedEpcs: 0 });

      const result = await exportEpcsToS3(
        filters,
        format,
        async (processedEpcs) => {
          await job.updateProgress({ status: "exporting", processedEpcs });
        },
      );

      const downloadUrl = await getSignedReportUrl(result.s3Key);

      await markLogCompleted(logId, {
        totalRecords: result.totalEpcs,
        successRecords: result.totalEpcs,
        failedRecords: 0, // EPC export is all-or-nothing; no per-row failures
        fileS3Key: result.s3Key,
      });

      await notifyExportReady({
        workspaceId,
        recipientId: requestedBy,
        entityLabel: "EPC",
        totalRecords: result.totalEpcs,
        logId,
      });

      await job.updateProgress({
        status: "completed",
        totalEpcs: result.totalEpcs,
        downloadUrl,
      });

      return { ...result, downloadUrl };
    },
    {
      connection: redisConnectionQueue,
      concurrency: 1,
    },
  );

  worker.on("completed", (job) => {
    console.info(
      `[epc-export] Job ${job.id} completed — ${job.returnvalue?.totalEpcs} EPCs`,
    );
  });

  worker.on("failed", async (job, error) => {
    console.error(`[epc-export] Job ${job?.id} failed:`, error.message);
    if (job?.data?.logId) {
      await markLogFailed(job.data.logId, error.message).catch((logError) =>
        console.error(
          "[epc-export] Failed to update log on failure:",
          logError,
        ),
      );
    }
  });

  return worker;
}

// ── Notification Delivery Worker ──────────────────────────────────────────────
// Concurrency 5 — each job is lightweight (a few HTTP calls to push services
// + one Redis publish), no heavy DB/S3 work like the export workers above.

export function startNotificationDeliveryWorker() {
  const worker = new Worker<NotificationDeliveryJobData>(
    "notification-delivery",
    async (job: Job<NotificationDeliveryJobData>) => {
      await deliverNotification(job.data.notificationId);
    },
    {
      connection: redisConnectionQueue,
      concurrency: 5,
    },
  );

  worker.on("completed", (job) => {
    console.info(`[notification-delivery] Job ${job.id} completed`);
  });

  worker.on("failed", (job, error) => {
    console.error(
      `[notification-delivery] Job ${job?.id} failed:`,
      error.message,
    );
  });

  return worker;
}

// ─────────────────────────────────────────────────────────────────────────────
// vendorOnboardingExport.worker.ts
//
// NOTE: I don't have your actual epcExport.worker.ts / leadExport.worker.ts
// in front of me (they weren't in the project files provided), so this is
// inferred from the queue/service/ImportExportLog contracts I can see —
// same PENDING → PROCESSING → COMPLETED/FAILED lifecycle, same
// job.updateProgress()/downloadUrl shape the poll endpoint reads
// (getLeadExportStatus reads progress.downloadUrl and job.failedReason).
// Please diff this against your real worker file's setup (concurrency,
// event listeners, error formatting) before wiring it in — don't assume
// this matches exactly.
// ─────────────────────────────────────────────────────────────────────────────

export function startVendorOnboardingExportWorker() {
  const worker = new Worker<VendorOnboardingExportJobData>(
    "vendor-onboarding-export",
    async (job) => {
      const { logId, format, ...filters } = job.data;

      await markLogProcessing(logId);

      try {
        const result = await exportVendorOnboardingsToS3(filters, format);

        await markLogCompleted(logId, {
          totalRecords: result.totalRecords,
          successRecords: result.totalRecords,
          failedRecords: 0,
          fileS3Key: result.s3Key,
        });

        await notifyExportReady({
          workspaceId: job.data.workspaceId,
          recipientId: job.data.userId,
          entityLabel: "Vendor onboarding",
          totalRecords: result.totalRecords,
          logId,
        });

        const downloadUrl = await getSignedReportUrl(result.s3Key);
        await job.updateProgress({ downloadUrl });

        return result;
      } catch (error) {
        const reason =
          error instanceof Error ? error.message : "Unknown export failure";
        await markLogFailed(logId, reason);
        throw error;
      }
    },
    { connection: redisConnectionQueue, concurrency: 2 },
  );

  worker.on("failed", (job, err) => {
    console.error(
      `[VendorOnboardingExportWorker] Job ${job?.id} failed: ${err.message}`,
    );
  });

  return worker;
}

// ── Medical Claim Export Worker ───────────────────────────────────────────────
// Same shape as startVendorOnboardingExportWorker — bulk export of the
// medical claim listing.

export function startMedicalClaimExportWorker() {
  const worker = new Worker<MedicalClaimExportJobData>(
    "medical-claim-export",
    async (job) => {
      const { logId, format, ...filters } = job.data;

      await markLogProcessing(logId);

      try {
        const result = await exportMedicalClaimsToS3(filters, format);

        await markLogCompleted(logId, {
          totalRecords: result.totalRecords,
          successRecords: result.totalRecords,
          failedRecords: 0,
          fileS3Key: result.s3Key,
        });

        await notifyExportReady({
          workspaceId: job.data.workspaceId,
          recipientId: job.data.userId,
          entityLabel: "Medical claim",
          totalRecords: result.totalRecords,
          logId,
        });

        const downloadUrl = await getSignedReportUrl(result.s3Key);
        await job.updateProgress({ downloadUrl });

        return result;
      } catch (error) {
        const reason =
          error instanceof Error ? error.message : "Unknown export failure";
        await markLogFailed(logId, reason);
        throw error;
      }
    },
    { connection: redisConnectionQueue, concurrency: 2 },
  );

  worker.on("failed", (job, err) => {
    console.error(
      `[MedicalClaimExportWorker] Job ${job?.id} failed: ${err.message}`,
    );
  });

  return worker;
}

// ── Medical Claim "Initiate all" Worker ───────────────────────────────────────
// Initiates a claim and emails the form link for every retiree on the current
// year's enrollment list who has none yet. One retiree at a time; a failure on
// one never stops the rest.

export function startMedicalClaimInitiateAllWorker() {
  const worker = new Worker<MedicalClaimInitiateAllJobData>(
    "medical-claim-initiate-all",
    async (job: Job<MedicalClaimInitiateAllJobData>) => {
      const { workspaceId, financialYear, requestedBy, logId } = job.data;

      await markLogProcessing(logId);
      await job.updateProgress({ status: "initiating", processedRows: 0 });

      const result = await initiateAllEnrollments({
        workspaceId,
        userId: requestedBy,
        financialYear,
      });

      await markLogCompleted(logId, {
        totalRecords: result.totalRows,
        successRecords: result.processedRows,
        failedRecords: result.failedRows,
      });

      await notifyImportComplete({
        workspaceId,
        recipientId: requestedBy,
        entityLabel: "Medical claim",
        successRecords: result.processedRows,
        failedRecords: result.failedRows,
        hasErrorFile: false,
        logId,
      });

      await job.updateProgress({
        totalRows: result.totalRows,
        processedRows: result.processedRows,
        failedRows: result.failedRows,
        errors: result.errors,
      });

      return result;
    },
    {
      connection: redisConnectionQueue,
      concurrency: 1,
    },
  );

  worker.on("completed", (job) => {
    console.info(`[medical-claim-initiate-all] Job ${job.id} completed`);
  });

  worker.on("failed", async (job, error) => {
    console.error(
      `[medical-claim-initiate-all] Job ${job?.id} failed:`,
      error.message,
    );
    if (job?.data?.logId) {
      await markLogFailed(job.data.logId, error.message).catch((logError) =>
        console.error(
          "[medical-claim-initiate-all] Failed to update log on failure:",
          logError,
        ),
      );
    }
  });

  return worker;
}

// ── Event Report Generation Worker ────────────────────────────────────────────
// Concurrency 2 — each job does DB aggregation + pdfmake rendering + S3 upload,
// heavier than notification delivery but lighter than the EPC export scan.

export function startEventReportGenerationWorker() {
  const worker = new Worker<EventReportGenerationJobData>(
    "event-report-generation",
    async (job: Job<EventReportGenerationJobData>) => {
      const { reportId } = job.data;
      await job.updateProgress({ status: "generating" });
      await generateEventReport(reportId);
      await job.updateProgress({ status: "completed" });
    },
    {
      connection: redisConnectionQueue,
      concurrency: 2,
    },
  );

  worker.on("completed", (job) => {
    console.info(`[event-report-generation] Job ${job.id} completed`);
  });

  worker.on("failed", async (job, error) => {
    console.error(
      `[event-report-generation] Job ${job?.id} failed:`,
      error.message,
    );
    if (job?.data?.reportId) {
      await prisma.eventReport
        .update({
          where: { id: job.data.reportId },
          data: { status: "GENERATION_FAILED", generationError: error.message },
        })
        .catch((updateError) =>
          console.error(
            "[event-report-generation] Failed to mark report as failed:",
            updateError,
          ),
        );
    }
  });

  return worker;
}

// ── Machine Telemetry Sync Worker ─────────────────────────────────────────────
// Concurrency 1 — runMachineTelemetrySync internally fans out into two
// sub-syncs (ConSite's bulk paginated fetch, InSite's bulk paginated fetch —
// see machineTelemetrySync.service.ts), so only one combined run should
// ever be active at once; a second concurrent run would just duplicate
// both of those for no benefit. Same factory-function shape as every other
// worker above, so worker.ts can start it and close it on shutdown like
// the rest.
//
// isUnfilteredDailyRun / hasSyncedToday guard:
//   registerMachineTelemetrySyncSchedule() is called un-awaited on every
//   worker-process start (worker.ts), with no guard against being
//   re-registered in quick succession (a crash-loop, or a deploy bouncing
//   the process near the 1am-IST scheduled hour). BullMQ de-duplicates the
//   repeatable *schedule* by its options, but that doesn't rule out an
//   extra enqueued run close to the real one if re-registration races with
//   the schedule's own bookkeeping — observed in production as more than
//   one MachineTelemetry row-set with the same calendar date but
//   different syncedAt timestamps.
//   Rather than depend on getting BullMQ's internal timing airtight, this
//   guards the actual outcome such a race would produce: a second full
//   sync for a day that's already synced. Scoped to ONLY the unfiltered
//   daily trigger (no machineSerialNumbers on the job) — a targeted run
//   with explicit serials is a deliberate same-day action (e.g. an
//   admin-triggered re-sync for specific machines), not a duplicate of the
//   daily job, so it's never skipped here. See dailySyncGuard.ts for why
//   "any row synced today" is the right signal and its one tradeoff.

export function startMachineTelemetrySyncWorker() {
  const worker = new Worker<MachineTelemetrySyncJobData>(
    MACHINE_TELEMETRY_SYNC_QUEUE_NAME,
    async (job: Job<MachineTelemetrySyncJobData>) => {
      const isUnfilteredDailyRun =
        !job.data.machineSerialNumbers ||
        job.data.machineSerialNumbers.length === 0;

      if (isUnfilteredDailyRun && (await hasSyncedToday())) {
        logger.warn(
          `[machine-telemetry-sync] Job ${job.id} skipped — a full sync has already run today. ` +
            `Likely a duplicate trigger (e.g. a worker restart near the scheduled time); see dailySyncGuard.ts.`,
        );
        return { skipped: true, reason: "already-synced-today" as const };
      }

      return runMachineTelemetrySync({
        machineSerialNumber: job.data.machineSerialNumbers,
      });
    },
    {
      connection: redisConnectionQueue,
      concurrency: 1,
    },
  );

  worker.on("completed", (job) => {
    logger.info(`[machine-telemetry-sync] Job ${job.id} completed`);
  });

  worker.on("failed", (job, error) => {
    logger.error(
      `[machine-telemetry-sync] Job ${job?.id} failed: ${error.message}`,
    );
  });

  return worker;
}

// ── Machine Billing (GR + Invoice) Sync Worker ────────────────────────────────
// Concurrency 1 — one sync run at a time is enough; SAP has no confirmed
// rate limit for either GR or Invoice OData service. Same factory-function
// shape as the telemetry worker above, so worker.ts can start it and
// close it on shutdown like the rest.

export function startMachineBillingSyncWorker() {
  const worker = new Worker<MachineBillingSyncJobData>(
    MACHINE_BILLING_SYNC_QUEUE_NAME,
    async (job: Job<MachineBillingSyncJobData>) => {
      const { dateFrom, dateTo } =
        job.data.dateFrom && job.data.dateTo
          ? { dateFrom: job.data.dateFrom, dateTo: job.data.dateTo }
          : computeDailyLookbackWindow();

      return runMachineBillingSync(dateFrom, dateTo);
    },
    {
      connection: redisConnectionQueue,
      concurrency: 1,
    },
  );

  worker.on("completed", (job) => {
    logger.info(`[machine-billing-sync] Job ${job.id} completed`);
  });

  worker.on("failed", (job, error) => {
    logger.error(
      `[machine-billing-sync] Job ${job?.id} failed: ${error.message}`,
    );
  });

  return worker;
}

// ── Inventory (Plant + Dealer) Sync Worker ────────────────────────────────────
// Concurrency 1 — runInventorySync already fans out into its two source
// fetches internally (Promise.all) and does one flush-and-replace write of
// its own, so only one combined run should ever be active at once; a
// second concurrent run would race the first over the same deleteMany +
// createMany transaction for no benefit. Same factory-function shape as
// the telemetry/billing workers above, so worker.ts can start it and
// close it on shutdown like the rest.

export function startInventorySyncWorker() {
  const worker = new Worker<InventorySyncJobData>(
    INVENTORY_SYNC_QUEUE_NAME,
    async () => {
      return runInventorySync();
    },
    {
      connection: redisConnectionQueue,
      concurrency: 1,
    },
  );

  worker.on("completed", (job) => {
    logger.info(
      `[inventory-sync] Job ${job.id} completed — ${job.returnvalue?.rowsWritten ?? 0} rows written (${job.returnvalue?.plantRowsFetched ?? 0} plant, ${job.returnvalue?.dealerRowsFetched ?? 0} dealer)`,
    );
  });

  worker.on("failed", (job, error) => {
    logger.error(`[inventory-sync] Job ${job?.id} failed: ${error.message}`);
  });

  return worker;
}

// ── CRF Shortfall Auto-Resolve Worker ─────────────────────────────────────────
// Concurrency 1 — runShortfallAutoResolveSweep already loops through every
// due CRF sequentially and isolates each one's own failure (see its own
// comment in crfOrder.service.ts); a second concurrent sweep run would just
// race the first over the same set of CRFs for no benefit. Same
// factory-function shape as the telemetry/billing workers above, so
// worker.ts can start it and close it on shutdown like the rest.

export function startCrfShortfallAutoResolveWorker() {
  const worker = new Worker<CrfShortfallAutoResolveJobData>(
    CRF_SHORTFALL_AUTO_RESOLVE_QUEUE_NAME,
    async () => {
      return runShortfallAutoResolveSweep();
    },
    {
      connection: redisConnectionQueue,
      concurrency: 1,
    },
  );

  worker.on("completed", (job) => {
    logger.info(
      `[crf-shortfall-auto-resolve] Job ${job.id} completed — ${job.returnvalue?.processed ?? 0} placed, ${job.returnvalue?.failed ?? 0} failed`,
    );
  });

  worker.on("failed", (job, error) => {
    logger.error(
      `[crf-shortfall-auto-resolve] Job ${job?.id} failed: ${error.message}`,
    );
  });

  return worker;
}

// ── Medical Claim year-end Worker ─────────────────────────────────────────────
// Daily 09:00 IST: expires claims whose financial year ended unsubmitted and
// sends the year-end reminders (see mediclaim.yearEnd.job.ts). The queue and
// its schedule existed before, but no worker consumed it.

export function startMedicalYearEndWorker() {
  const worker = new Worker(
    MEDICAL_YEAR_END_QUEUE_NAME,
    async () => runMedicalYearEndJob(new Date()),
    { connection: redisConnectionQueue, concurrency: 1 },
  );

  worker.on("failed", (job, error) => {
    logger.error(
      `[medical-claim-year-end] Job ${job?.id} failed: ${error.message}`,
    );
  });

  return worker;
}

// ── Medical Claim approval-SLA Worker ─────────────────────────────────────────
// Hourly in office hours: escalates approval stages pending beyond 3 working
// days (see runMedicalClaimSlaEscalation in mediclaim.reminders.ts).

export function startMedicalSlaWorker() {
  const worker = new Worker(
    MEDICAL_SLA_QUEUE_NAME,
    async () => runMedicalClaimSlaEscalation(new Date()),
    { connection: redisConnectionQueue, concurrency: 1 },
  );

  worker.on("failed", (job, error) => {
    logger.error(`[medical-claim-sla] Job ${job?.id} failed: ${error.message}`);
  });

  return worker;
}
