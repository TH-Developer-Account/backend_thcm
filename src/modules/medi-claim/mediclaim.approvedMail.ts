import { prisma } from "@shared/config/prisma";
import logger from "@shared/utils/logger";
import { addMailJob } from "@mail/mail.service";
import { getOrGeneratePdfUrl } from "@pdf/pdf.services";
import { isBillRejected } from "./mediclaim.billRules";

// ─────────────────────────────────────────────────────────────────────────────
// mediclaim.approvedMail.ts
//
// When a medical claim is fully approved, the employee and the TCS person
// each get the claim PDF by email: employee details, eligibility summary,
// claim head bills, declaration and consent, workflow, audit trail, and the
// bill files at the end.
//
// Called by the workflow engine's post-final-approval hook (see
// kernel/workflow/workflowSubject.helper.ts), AFTER the approval has
// committed. A mail problem never undoes the approval: every failure is
// logged and swallowed here, and the audit trail records who it was sent to.
//
// Recipients
//   Employee — claim.email (the retiree's current email)
//   TCS      — the claim's external approver(s): approvers of its workflow
//              flagged as external (the "Checker" stage)
// ─────────────────────────────────────────────────────────────────────────────

const SUBJECT_TYPE = "MEDICAL_CLAIM";
const MAIL_LOG_ACTION = "MEDICAL_CLAIM_APPROVAL_MAIL_SENT";

const rupees = (value: number): string =>
  `Rs. ${value.toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

const istDate = (value: Date): string =>
  value.toLocaleDateString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
  });

const safeFileName = (value: string): string => value.replace(/[^\w-]+/g, "-");

type Person = { name: string; email: string };

/** External approvers (TCS) of the claim's workflow, one entry per email. */
async function findTcsRecipients(claimId: string): Promise<Person[]> {
  const workflow = await prisma.workflowInstance.findFirst({
    where: { subjectType: SUBJECT_TYPE, subjectId: claimId },
    orderBy: { created_at: "desc" },
    select: {
      stages: {
        where: { isCurrentIteration: true },
        select: {
          approvals: {
            where: { isExternalApprover: true },
            select: {
              approver: {
                select: {
                  first_name: true,
                  last_name: true,
                  email: true,
                  is_active: true,
                },
              },
            },
          },
        },
      },
    },
  });

  const seen = new Set<string>();
  const people: Person[] = [];
  for (const stage of workflow?.stages ?? []) {
    for (const { approver } of stage.approvals) {
      const email = approver.email?.trim().toLowerCase();
      if (!email || !approver.is_active || seen.has(email)) continue;
      seen.add(email);
      people.push({
        name: `${approver.first_name} ${approver.last_name}`.trim(),
        email,
      });
    }
  }
  return people;
}

export async function sendMedicalClaimApprovedMails(
  claimId: string,
): Promise<void> {
  const claim = await prisma.medicalClaim.findUnique({
    where: { id: claimId },
    select: {
      id: true,
      referenceNumber: true,
      employeeName: true,
      ticketNumber: true,
      email: true,
      bills: {
        select: {
          amount: true,
          approved: true,
          approvedClaimAmount: true,
          billNo: true,
          claimHead: true,
          remarks: true,
          meta: true,
        },
      },
    },
  });
  if (!claim) return;

  const employeeEmail = claim.email?.trim().toLowerCase() || null;
  const tcs = await findTcsRecipients(claim.id);
  if (!employeeEmail && tcs.length === 0) {
    logger.warn(
      `[MediClaimMail] ${claim.referenceNumber}: nobody to send the approved PDF to (no employee email, no external approver)`,
    );
    return;
  }

  // One PDF for both mails. The cache key includes the approval, so this is
  // always the approved version, never an earlier one.
  const pdfUrl = await getOrGeneratePdfUrl("MEDICAL_CLAIM", claim.id);
  const fileName = `Medical-Claim-${safeFileName(claim.referenceNumber)}.pdf`;
  const attachments = [{ filename: fileName, path: pdfUrl }];

  const rejectedBills = claim.bills.filter((bill) => isBillRejected(bill.meta));
  const approvedTotal = claim.bills.reduce(
    (total, bill) =>
      total +
      (bill.approved && !isBillRejected(bill.meta)
        ? Number(bill.approvedClaimAmount ?? bill.amount)
        : 0),
    0,
  );
  // Partial rejection: the retiree raises the rejected bills in a fresh claim.
  const rejectedNote = rejectedBills.length
    ? ` ${rejectedBills.length} bill${rejectedBills.length === 1 ? " was" : "s were"} rejected (${rejectedBills
        .map(
          (bill) =>
            `${bill.billNo ? `Bill ${bill.billNo}` : String(bill.claimHead)}${bill.remarks ? `: ${bill.remarks}` : ""}`,
        )
        .join("; ")}). To claim ${rejectedBills.length === 1 ? "it" : "them"} again, please create a fresh claim from the guest portal.`
    : "";

  const common = {
    claimReference: claim.referenceNumber,
    employeeName: claim.employeeName ?? "",
    ticketNumber: claim.ticketNumber ?? "",
    approvedAmount: rupees(approvedTotal),
    approvedOn: istDate(new Date()),
    fileName,
  };
  const frontend = process.env.FRONTEND_URL ?? "";
  const sentTo: string[] = [];

  if (employeeEmail) {
    try {
      await addMailJob({
        to: employeeEmail,
        subject: `Medical claim ${claim.referenceNumber} approved for payment`,
        templateName: "medi-claim-approved-pdf",
        templateData: {
          ...common,
          recipientName: claim.employeeName ?? "Sir/Madam",
          intro: `Your medical reimbursement claim has been approved for payment. The approved claim, with your bills appended, is attached as a PDF.${rejectedNote}`,
          linkUrl: `${frontend}/guest/login`,
          linkLabel: "View your claims",
        },
        attachments,
      });
      sentTo.push(employeeEmail);
    } catch (error) {
      logger.error(
        `[MediClaimMail] Employee mail for ${claim.referenceNumber} failed: ${(error as Error).message}`,
      );
    }
  }

  for (const person of tcs) {
    try {
      await addMailJob({
        to: person.email,
        subject: `Medical claim ${claim.referenceNumber} approved for payment`,
        templateName: "medi-claim-approved-pdf",
        templateData: {
          ...common,
          recipientName: person.name || "TCS team",
          intro: `The medical reimbursement claim of ${claim.employeeName ?? "the employee"} has been fully approved. The claim record, with all bills, is attached as a PDF.`,
          linkUrl: `${frontend}/medi-claim/${claim.id}/view`,
          linkLabel: "Open the claim",
        },
        attachments,
      });
      sentTo.push(person.email);
    } catch (error) {
      logger.error(
        `[MediClaimMail] TCS mail for ${claim.referenceNumber} failed: ${(error as Error).message}`,
      );
    }
  }

  if (sentTo.length > 0) {
    await prisma.activityLog
      .create({
        data: {
          subjectType: SUBJECT_TYPE,
          subjectId: claim.id,
          action: MAIL_LOG_ACTION,
          metadata: { reason: `Approved PDF emailed to ${sentTo.join(", ")}` },
        },
      })
      .catch((error: Error) =>
        logger.error(
          `[MediClaimMail] Could not log the mail for ${claim.referenceNumber}: ${error.message}`,
        ),
      );
  }
}
