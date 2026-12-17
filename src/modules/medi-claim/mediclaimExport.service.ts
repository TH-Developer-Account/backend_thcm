import { prisma } from "@shared/config/prisma";
import { rowsToCsvBuffer, toCsvRow } from "@import-export/utils/csvWriter";
import { buildXlsxBuffer } from "@import-export/utils/xlsxWriter";
import { uploadBufferToS3 } from "@shared/utils/aws-s3.services";
import {
  buildMedicalClaimWhereClause,
  mapMedicalClaimToXlsxRow,
  MEDICAL_CLAIM_EXPORT_COLUMN_WIDTHS,
  MedicalClaimListingTab,
  summariseBills,
} from "./mediclaim.helper";
import type { XlsxRow } from "@import-export/utils/xlsxWriter";
import {
  getPendingOnForMany,
  resolveMedicalClaimPendingOn,
  type PendingOn,
} from "@workflow/workflowSubject.helper";
import {
  IN_REVIEW_STATUSES,
  SETTLED_CLAIM_STATUSES,
  claimStatusLabel,
} from "./mediclaim.constants";
import { computeStageSla } from "./mediclaim.sla";
import { readBillMeta } from "./mediclaim.billRules";

// ─────────────────────────────────────────────────────────────────────────────
// mediclaimExport.service.ts
//
// Bulk export counterpart to exportMedicalClaimById — same row shape (via
// mapMedicalClaimToXlsxRow), but for every record matching the current
// list filters instead of a single id.
//
// WHY a plain findMany and not epcExport.service.ts's cursor-batched
// approach: same reasoning as vendorOnboardingExport.service.ts — medical
// claims are workspace-scoped with no deep joins, well within safe memory
// bounds for this app's actual volume. Revisit if that assumption stops
// holding.
// ─────────────────────────────────────────────────────────────────────────────

export type MedicalClaimExportFilters = {
  workspaceId: string;
  userId: string;
  tab: MedicalClaimListingTab;
  search: string;
  status?: string;
  approvalSubjectIds?: string[];
  overdueClaimIds?: string[];
};

const pendingOnText = (pendingOn: PendingOn): string => {
  switch (pendingOn.role) {
    case "GUEST":
      return "Retiree";
    case "PROPOSER":
      return "Initiator";
    case "APPROVER":
      return pendingOn.approvers.map((approver) => approver.name).join(", ");
    default:
      return "";
  }
};

const BILL_SHEET_WIDTHS: Record<string, number> = {
  "Reference Number": 26,
  "Employee Name": 24,
  "Claim Head": 22,
  Remarks: 40,
};

export type MedicalClaimExportResult = {
  s3Key: string;
  filename: string;
  totalRecords: number;
};

async function fetchMedicalClaimsForExport(filters: MedicalClaimExportFilters) {
  const where = buildMedicalClaimWhereClause(
    filters.workspaceId,
    filters.userId,
    filters.tab,
    filters.search,
    filters.approvalSubjectIds,
    { status: filters.status, overdueClaimIds: filters.overdueClaimIds },
  );

  return prisma.medicalClaim.findMany({
    where,
    orderBy: { created_at: "desc" },
    include: {
      bills: {
        orderBy: { id: "asc" },
        select: {
          claimHead: true,
          billNo: true,
          billName: true,
          billDate: true,
          patient: true,
          amount: true,
          approved: true,
          approvedClaimAmount: true,
          remarks: true,
          meta: true,
        },
      },
    },
  });
}

/** Current-stage name + start for the exported claims (one query). */
async function stagesFor(claimIds: string[]) {
  const workflows = claimIds.length
    ? await prisma.workflowInstance.findMany({
        where: {
          subjectType: "MEDICAL_CLAIM",
          subjectId: { in: claimIds },
          isActive: true,
          status: "IN_PROGRESS",
        },
        select: {
          subjectId: true,
          currentStage: true,
          stages: {
            where: { isCurrentIteration: true, status: "IN_PROGRESS" },
            select: { stageOrder: true, stageName: true, startedAt: true },
          },
        },
      })
    : [];
  const map = new Map<string, { stageName: string | null; startedAt: Date | null }>();
  for (const workflow of workflows) {
    const stage = workflow.stages.find((s) => s.stageOrder === workflow.currentStage);
    if (stage) map.set(workflow.subjectId, stage);
  }
  return map;
}

export async function exportMedicalClaimsToS3(
  filters: MedicalClaimExportFilters,
  format: "csv" | "xlsx",
): Promise<MedicalClaimExportResult> {
  const claims = await fetchMedicalClaimsForExport(filters);
  const ids = claims.map((claim) => claim.id);
  // Pending-on is only computed for claims still in a workflow.
  const [pendingOnById, stageById] = await Promise.all([
    getPendingOnForMany("MEDICAL_CLAIM", ids),
    stagesFor(ids),
  ]);
  const now = new Date();

  const rows = claims.map(({ bills, ...claim }) => {
    const stage = stageById.get(claim.id);
    const sla =
      stage?.startedAt && IN_REVIEW_STATUSES.includes(claim.status)
        ? computeStageSla(stage.startedAt, now)
        : null;
    return mapMedicalClaimToXlsxRow(claim, {
      ...summariseBills(bills, SETTLED_CLAIM_STATUSES.includes(claim.status)),
      pendingOn: pendingOnText(
        resolveMedicalClaimPendingOn(claim.status, pendingOnById[claim.id]),
      ),
      stageName: stage?.stageName ?? null,
      slaDueAt: sla ? sla.dueAt : null,
      slaOverdue: sla ? sla.overdue : null,
    });
  });

  // Second sheet: one row per bill line with its review decision.
  const billRows: XlsxRow[] = claims.flatMap((claim) =>
    claim.bills.map((bill) => {
      const meta = readBillMeta(bill.meta);
      const decision =
        meta.decision === "REJECTED"
          ? "Rejected"
          : bill.approved
            ? "Approved"
            : "Pending";
      return {
        "Reference Number": claim.referenceNumber,
        "Employee Name": claim.employeeName ?? "",
        "Claim Status": claimStatusLabel(claim.status),
        "Claim Head": String(bill.claimHead),
        "Bill No.": bill.billNo ?? "",
        "Bill Name": bill.billName ?? "",
        "Bill Date": bill.billDate ?? "",
        Patient: bill.patient ?? "",
        Claimed: Number(bill.amount ?? 0),
        Approved:
          decision === "Approved" ? Number(bill.approvedClaimAmount ?? bill.amount) : 0,
        Decision: decision,
        Remarks: bill.remarks ?? "",
      };
    }),
  );

  const timestamp = new Date().toISOString().slice(0, 10);

  let buffer: Buffer;
  let filename: string;

  if (format === "csv") {
    buffer = rowsToCsvBuffer(rows.map(toCsvRow));
    filename = `medical-claims-${filters.tab}-${timestamp}.csv`;
  } else {
    buffer = buildXlsxBuffer([
      {
        name: "MedicalClaims",
        rows,
        columnWidths: MEDICAL_CLAIM_EXPORT_COLUMN_WIDTHS,
      },
      {
        name: "Bills",
        rows: billRows,
        columnWidths: BILL_SHEET_WIDTHS,
      },
    ]);
    filename = `medical-claims-${filters.tab}-${timestamp}.xlsx`;
  }

  const s3Key = `exports/medical-claims/${filename}`;
  await uploadBufferToS3(s3Key, buffer, filename);

  return { s3Key, filename, totalRecords: claims.length };
}
