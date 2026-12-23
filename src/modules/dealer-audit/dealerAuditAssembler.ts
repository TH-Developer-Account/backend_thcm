import { prisma } from "@shared/config/prisma";
import ApiError from "@shared/utils/apiError";
import logger from "@shared/utils/logger";
import { downloadFromS3 } from "@shared/utils/aws-s3.services";
import { gradeForTotal } from "./dealerAuditSchedule";

/** One photo from an item's evidence, embedded in the report. */
export interface DealerAuditPdfPhoto {
  dataUri: string;
}

// Photos per parameter in the report. Keeps the PDF a sensible size.
const PDF_PHOTOS_PER_ITEM = 3;
// Formats the PDF renderer can embed. HEIC and WebP are skipped.
const EMBEDDABLE_MIME: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
};

/**
 * A scored parameter is "low" when it scores below this share of its maximum.
 * The report lists these first and highlights them in the table.
 */
export const LOW_SCORE_RATIO = 0.5;

export interface DealerAuditPdfItem {
  /** Function (top-level grouping in the checklist). */
  sectionName: string;
  /** Category inside the function. */
  categoryName: string;
  label: string;
  /** 0 for parameters that are not scored. */
  maxScore: number;
  /** Score of record, the same figure the totals use. */
  score: number;
  /** Submitted, scored, and below LOW_SCORE_RATIO of its maximum. */
  lowScore: boolean;
  dealerScore: number | null;
  dealerRemark: string | null;
  reviewerScore: number | null;
  reviewerRemark: string | null;
  photos: DealerAuditPdfPhoto[];
}

/** One person who has completed their part, shown under a signature line. */
export interface DealerAuditPdfSignatory {
  name: string;
  at: Date | null;
}

/** One line of the audit trail. */
export interface DealerAuditPdfTrailEntry {
  at: Date;
  actor: string;
  action: string;
}

// Plain-language names for the trail. Unknown actions fall back to a readable
// version of the code.
const TRAIL_LABELS: Record<string, string> = {
  DEALER_AUDIT_CREATED: "Audit assigned",
  DEALER_AUDIT_SUBMITTED: "Self-assessment submitted by dealer",
  DEALER_AUDIT_EXPIRED: "Not submitted by the due date: scored 0 and sent to the reviewer",
  DEALER_AUDIT_DUE_DATE_CHANGED: "Due date changed by admin",
  DEALER_AUDIT_DUE_DATE_REOPENED: "Reopened for the dealer after a due date change",
  DEALER_AUDIT_REVIEW_STARTED: "Review started",
  DEALER_AUDIT_CLARIFICATION_REQUESTED: "Clarification requested from the dealer",
  DEALER_AUDIT_CLARIFICATION_RESPONDED: "Dealer answered the clarification",
  DEALER_AUDIT_REVIEW_SUBMITTED: "Review submitted by reviewer",
  DEALER_AUDIT_REVIEW_ESCALATED: "Review overdue: escalation mail sent to the reviewer and manager",
  DEALER_AUDIT_REPORT_GENERATED: "Report generated",
  DEALER_AUDIT_SENT_FOR_APPROVAL: "Sent for approval",
  DEALER_AUDIT_APPROVED: "Approved",
  DEALER_AUDIT_REJECTED: "Rejected by approver",
  DEALER_AUDIT_AUTO_FINALIZED: "Closed automatically: dealer's score taken as final",
  DEALER_AUDIT_REASSIGNED: "Reviewer changed",
  DEALER_AUDIT_REPORT_SENT: "Report emailed",
};
const trailLabel = (action: string) =>
  TRAIL_LABELS[action] ??
  action
    .replace(/^DEALER_AUDIT_/, "")
    .toLowerCase()
    .replace(/_/g, " ")
    .replace(/^./, (c) => c.toUpperCase());

export interface DealerAuditPdfData {
  instanceId: string;
  // The dealership's name (official, for the report header) and its
  // primary contact's email (the actual send-to address) — the instance
  // belongs to the BusinessPartner, not to one specific User, so these two
  // no longer come off a single "dealer" relation the way they used to.
  dealerName: string;
  dealerEmail: string | null;
  officeType: string;
  periodLabel: string;
  templateName: string;
  closedAt: Date | null;
  assessmentDate: Date | null;
  location: string;
  address: string;
  facility: string;
  functions: { name: string; maxScore: number; score: number }[];
  percent: number;
  /** Stored grade, or the grade the totals earn under the template's bands. */
  grade: string | null;
  items: DealerAuditPdfItem[];
  totalScore: number;
  maxScore: number;
  /** Audit reference, status and dates for the report header. */
  auditNumber: string | null;
  status: string;
  dueAt: Date | null;
  submittedAt: Date | null;
  dealerScoreTotal: number | null;
  reviewerName: string | null;
  /** A name appears only once that person has finished their part. */
  signatories: {
    dealer: DealerAuditPdfSignatory | null;
    reviewer: DealerAuditPdfSignatory | null;
    approvers: DealerAuditPdfSignatory[];
  };
  trail: DealerAuditPdfTrailEntry[];
}

// Deliberately reads reviewerScore, not dealerScore, as the score of record
// for the report — the reviewer's number is what was actually approved;
// the dealer's self-score is context, not the final figure.
/** Up to PDF_PHOTOS_PER_ITEM photos per item, from the latest response of each item. */
async function photosForItems(
  responseToItem: Map<string, string>,
): Promise<Map<string, DealerAuditPdfPhoto[]>> {
  const byItem = new Map<string, DealerAuditPdfPhoto[]>();
  const responseIds = [...responseToItem.keys()];
  if (responseIds.length === 0) return byItem;

  const rows = await prisma.evidence.findMany({
    where: {
      OR: [
        { auditItemResponseId: { in: responseIds } },
        {
          subjectType: "DEALER_ITEM_RESPONSE",
          subjectId: { in: responseIds },
        },
      ],
    },
    orderBy: { capturedAt: "asc" },
    select: {
      s3Key: true,
      auditItemResponseId: true,
      subjectId: true,
    },
  });

  for (const row of rows) {
    const itemId = responseToItem.get(row.auditItemResponseId ?? row.subjectId ?? "");
    if (!itemId) continue;
    const list = byItem.get(itemId) ?? [];
    byItem.set(itemId, list);
    if (list.length >= PDF_PHOTOS_PER_ITEM) continue;

    const ext = (row.s3Key.split(".").pop() ?? "").toLowerCase();
    const mime = EMBEDDABLE_MIME[ext];
    if (!mime) continue;
    try {
      const buffer = await downloadFromS3(row.s3Key);
      list.push({ dataUri: `data:${mime};base64,${buffer.toString("base64")}` });
    } catch (error) {
      logger.warn(
        `[DealerAudit] Report photo skipped (${row.s3Key}): ${(error as Error).message}`,
      );
    }
  }
  return byItem;
}

export async function assembleDealerAuditPdfData(
  instanceId: string,
): Promise<DealerAuditPdfData> {
  const instance = await prisma.dealerAuditInstance.findUnique({
    where: { id: instanceId },
    include: {
      businessPartner: {
        select: {
          bpName: true,
          addresses: {
            orderBy: { isDefault: "desc" },
            take: 1,
            select: { address: true, city: true, state: true, pincode: true },
          },
          // Same "primary contact" concept as dealerAudit.service.ts's
          // getPrimaryContactUser — duplicated inline rather than
          // imported, matching this file's existing boundary (it stays a
          // self-contained data-in/layout-out module, not a consumer of
          // the app service; see how pickLatestPerItem is re-derived
          // locally below instead of imported too).
          users: {
            where: { isDefaultContact: true, is_active: true },
            select: { email: true },
            take: 1,
          },
        },
      },
      template: { include: { items: { orderBy: { order: "asc" } } } },
      responses: true,
    },
  });
  if (!instance) throw new ApiError(404, "Audit instance not found");

  // Latest iteration per item — same rule used everywhere else this
  // history is read, never the raw response rows directly.
  type ResponseRow = (typeof instance.responses)[number];
  const latestByItem = new Map<string, ResponseRow>();
  for (const response of instance.responses) {
    const current = latestByItem.get(response.itemId);
    if (!current || response.iteration > current.iteration) {
      latestByItem.set(response.itemId, response);
    }
  }

  // Same rule that produced the stored final score: nothing submitted = 0,
  // auto-finalised = dealer score, otherwise the reviewer's score.
  const scoreOfRecord = (response: ResponseRow | undefined): number => {
    if (!instance.submittedAt) return 0;
    if (instance.escalatedAt) return response?.dealerScore ?? 0;
    if (response?.isNotApplicable) return 0;
    return response?.reviewerScore ?? response?.dealerScore ?? 0;
  };

  const functions = new Map<
    string,
    { name: string; maxScore: number; score: number }
  >();
  const responseToItem = new Map<string, string>(
    [...latestByItem.values()].map((r) => [r.id, r.itemId] as [string, string]),
  );
  const photosByItem = await photosForItems(responseToItem);

  const items: DealerAuditPdfItem[] = instance.template.items.map((item) => {
    const response = latestByItem.get(item.id);
    const sectionName = item.functionName || "General";
    const categoryName = item.categoryName || "General";
    const maxScore = item.requiresScore ? (item.maxScore ?? 0) : 0;
    const score = item.requiresScore ? scoreOfRecord(response) : 0;
    const lowScore =
      !!instance.submittedAt &&
      item.requiresScore &&
      !response?.isNotApplicable &&
      maxScore > 0 &&
      score < maxScore * LOW_SCORE_RATIO;

    if (item.requiresScore) {
      const row = functions.get(sectionName) ?? {
        name: sectionName,
        maxScore: 0,
        score: 0,
      };
      row.maxScore += maxScore;
      row.score += score;
      functions.set(sectionName, row);
    }
    return {
      sectionName,
      categoryName,
      label: item.label,
      maxScore,
      score,
      lowScore,
      dealerScore: response?.dealerScore ?? null,
      dealerRemark: response?.dealerRemark ?? null,
      reviewerScore: response?.reviewerScore ?? null,
      reviewerRemark: response?.reviewerRemark ?? null,
      photos: photosByItem.get(item.id) ?? [],
    };
  });

  const rows = [...functions.values()];
  const maxScore =
    instance.maxScore ?? rows.reduce((sum, row) => sum + row.maxScore, 0);
  const totalScore =
    instance.finalScore ?? rows.reduce((sum, row) => sum + row.score, 0);
  // Always worked out from the score and total, so old audits that were stored
  // with a grade for the wrong total show the right one.
  const grade = gradeForTotal(totalScore, maxScore, instance.template.gradeBands);

  // Audit trail and who has completed which part. A name is shown only when
  // that person has actually acted; system steps have no actor.
  const logs = await prisma.activityLog.findMany({
    where: { subjectType: "DEALER_AUDIT_INSTANCE", subjectId: instanceId },
    orderBy: { createdAt: "asc" },
    select: {
      action: true,
      createdAt: true,
      actor: { select: { first_name: true, last_name: true } },
    },
  });
  const personName = (
    actor: { first_name: string | null; last_name: string | null } | null,
  ) => [actor?.first_name, actor?.last_name].filter(Boolean).join(" ");
  const signedBy = (action: string): DealerAuditPdfSignatory | null => {
    const entry = [...logs].reverse().find((l) => l.action === action);
    const name = personName(entry?.actor ?? null);
    return entry && name ? { name, at: entry.createdAt } : null;
  };
  const workflows = await prisma.workflowInstance.findMany({
    where: { subjectType: "DEALER_AUDIT_INSTANCE", subjectId: instanceId },
    select: {
      stages: {
        select: {
          approvals: {
            where: { status: "APPROVED" },
            select: { approverId: true, actedAt: true },
          },
        },
      },
    },
  });
  const approved = workflows.flatMap((w) =>
    w.stages.flatMap((stage) => stage.approvals),
  );
  const approverUsers = approved.length
    ? await prisma.user.findMany({
        where: { id: { in: approved.map((a) => a.approverId) } },
        select: { id: true, first_name: true, last_name: true },
      })
    : [];
  const approvers: DealerAuditPdfSignatory[] = approved
    .map((a) => ({
      name: personName(approverUsers.find((u) => u.id === a.approverId) ?? null),
      at: a.actedAt ?? null,
    }))
    .filter((a) => !!a.name);
  const reviewerUser = instance.reviewerId
    ? await prisma.user.findUnique({
        where: { id: instance.reviewerId },
        select: { first_name: true, last_name: true },
      })
    : null;
  const dealerScoreTotal = instance.submittedAt
    ? instance.template.items.reduce((sum, item) => {
        if (!item.requiresScore) return sum;
        return sum + (latestByItem.get(item.id)?.dealerScore ?? 0);
      }, 0)
    : null;

  const address = instance.businessPartner.addresses[0];
  const text = instance.template.items
    .map((i) => `${i.functionName ?? ""} ${i.categoryName ?? ""}`)
    .join(" ")
    .toLowerCase();
  const facility = ["Sales", "Service", "Parts"]
    .filter((name) => text.includes(name.toLowerCase()))
    .join(" | ");

  return {
    instanceId: instance.id,
    dealerName: instance.businessPartner.bpName,
    dealerEmail: instance.businessPartner.users[0]?.email ?? null,
    officeType: instance.officeType,
    periodLabel: instance.periodLabel,
    templateName: instance.template.name,
    closedAt: instance.closedAt,
    assessmentDate: instance.submittedAt ?? instance.closedAt,
    location: address?.city ?? "",
    address: [address?.address, address?.city, address?.state, address?.pincode]
      .filter(Boolean)
      .join(", "),
    facility,
    functions: rows,
    percent: maxScore > 0 ? Math.round((totalScore / maxScore) * 1000) / 10 : 0,
    grade,
    items,
    totalScore,
    maxScore,
    auditNumber: `DA-${instance.periodLabel.slice(0, 4)}-${instance.id.slice(0, 8).toUpperCase()}`,
    status: instance.status,
    dueAt: instance.dueAt,
    submittedAt: instance.submittedAt,
    dealerScoreTotal,
    reviewerName: personName(reviewerUser) || null,
    signatories: {
      dealer: signedBy("DEALER_AUDIT_SUBMITTED"),
      reviewer: signedBy("DEALER_AUDIT_REVIEW_SUBMITTED"),
      approvers,
    },
    trail: logs.map((l) => ({
      at: l.createdAt,
      actor: personName(l.actor) || "System",
      action: trailLabel(String(l.action)),
    })),
  };
}
