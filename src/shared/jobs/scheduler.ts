// jobs/scheduler.ts
import cron from "node-cron";
import { syncDailyVisitors } from "./syncVisitors";
import { prisma } from "../config/prisma";
import { generateQuarterlyDealerAuditInstances } from "@dealerAudit/dealerAudit.service";
import logger from "@shared/utils/logger";
import { runDealerAuditDeadlines } from "@dealerAudit/dealerAuditDeadline.job";

export const startJobs = () => {
  // Run every day at 23:59
  cron.schedule("59 23 * * *", async () => {
    console.log("Running daily DAU sync job...");
    await syncDailyVisitors();
  });

  // Quarterly Dealer Audit generation — 00:30 on 1 Jan, 1 May and 1 Sep, the
  // starts of the Jan–Apr, May–Aug and Sep–Dec quarters (see dealerAuditSchedule).
  // Delegates entirely to generateQuarterlyDealerAuditInstances (dealer
  // population + creation both live there, alongside triggerDealerAuditInstance,
  // which this reuses rather than duplicating) — this job is wiring only.
  cron.schedule("30 0 1 1,5,9 *", async () => {
    logger.info("Running quarterly Dealer Audit generation job...");
    await generateQuarterlyDealerAuditInstances();
  }, { timezone: "Asia/Kolkata" });

  // Dealer audit deadlines, every day at 10:00 IST: reminders on working days,
  // and closing audits that were not submitted by their cut-off (score 0, grade Poor).
  cron.schedule("0 10 * * *", async () => {
    logger.info("Running dealer audit deadline job...");
    await runDealerAuditDeadlines();
  }, { timezone: "Asia/Kolkata" });
};

export const escalateOverdueStages = async () => {
  const overdueStages = await prisma.stageInstance.findMany({
    where: {
      status: "IN_PROGRESS",
      dueAt: { lt: new Date() },
    },
    include: {
      approvals: true,
    },
  });

  for (const stage of overdueStages) {
    const pendingApprovers = stage.approvals.filter(
      (a) => a.status === "PENDING",
    );

    // example: escalate to manager
    const managerId = "SOME_MANAGER_ID";

    for (const p of pendingApprovers) {
      await prisma.approval.update({
        where: {
          stageId_approverId: {
            stageId: stage.id,
            approverId: p.approverId,
          },
        },
        data: {
          approverId: managerId,
        },
      });
    }

    await prisma.stageInstance.update({
      where: { id: stage.id },
      data: { escalatedTo: managerId },
    });
  }
};
