import type {
  TDocumentDefinitions,
  Content,
  TableCell,
  StyleDictionary,
  Style,
} from "pdfmake/interfaces";
import { MedicalClaimPdfData } from "./mediclaimAssembler";
import {
  displayValue,
  displayBoolean,
  displayDate,
  displayPendingOn,
  formatDateTimeSlash,
  formatStatusLabel,
  isWorkflowStageCompleted,
  displayWorkflowApprovalStatus,
} from "@pdf/pdfFieldFormatter";
import { LOGO_DATA_URI } from "@vendor-onboarding/vendorOnboardingLogo";
import { CLAIM_STATUS_LABELS } from "./mediclaim.constants";

// ─────────────────────────────────────────────────────────────────────────────
// MEDICAL CLAIM — DOC DEFINITION BUILDER
//
// Pure function: MedicalClaimPdfData in, pdfmake TDocumentDefinitions out.
// No I/O, no S3, no rendering — just layout. Same look as the Vendor
// Onboarding PDF (vendorOnboardingDocDofination.ts): logo header, bordered
// section tables, status footer.
//
// Order: employee information, eligibility summary, claim head bills,
// declaration and consent, workflow, audit trail, attached documents. The
// bill files themselves are appended after the last page by the PDF service
// (pdfAttachmentMerger.ts), in the same order as the list here.
// ─────────────────────────────────────────────────────────────────────────────

const DOCUMENT_TITLE = "Medical Reimbursement Claim";

const DECLARATION_TEXT =
  "I confirm that I have kept the Company informed in writing of all changes in the status of my dependants covered under the Health Scheme. I declare that the information provided in this claim is true and complete in every respect.";

const BLACK = "#000000";
const GREY_TEXT = "#555555";

// ── spacing & layout constants (pdfmake points) ─────────────────────────
const CELL_PADDING_LEFT = 5;
const CELL_PADDING_RIGHT = 5;
const CELL_PADDING_TOP = 5;
const CELL_PADDING_BOTTOM = 2;
const TABLE_LINE_WIDTH = 0.5;
const SECTION_GAP = 10;

const PAGE_MARGIN_LEFT = 30;
const PAGE_MARGIN_TOP = 44;
const PAGE_MARGIN_RIGHT = 30;
const PAGE_MARGIN_BOTTOM = 40;

const HEADER_MARGIN_LEFT = 30;
const HEADER_MARGIN_TOP = 10;
const HEADER_MARGIN_RIGHT = 30;
const FOOTER_MARGIN_LEFT = 30;
const FOOTER_MARGIN_RIGHT = 30;
const FOOTER_MARGIN_BOTTOM = 14;

const HEADER_COMPANY_MARGIN_TOP = 5;
const HEADER_TITLE_MARGIN_TOP = 8;
const HEADER_SIDE_WIDTH = 150;
const TEXT_LINE_HEIGHT = 1.15;

const FIELD_COLS = 4;
const FIELD_WIDTHS = ["17%", "33%", "17%", "33%"];

const TABLE_LAYOUT = {
  hLineWidth: () => TABLE_LINE_WIDTH,
  vLineWidth: () => TABLE_LINE_WIDTH,
  hLineColor: () => BLACK,
  vLineColor: () => BLACK,
  paddingLeft: () => CELL_PADDING_LEFT,
  paddingRight: () => CELL_PADDING_RIGHT,
  paddingTop: () => CELL_PADDING_TOP,
  paddingBottom: () => CELL_PADDING_BOTTOM,
};

const STYLES: StyleDictionary = {
  letterheadCompany: {
    fontSize: 9,
    bold: true,
    color: BLACK,
    margin: [0, HEADER_COMPANY_MARGIN_TOP, 0, 0],
  },
  letterheadTitle: {
    fontSize: 10,
    bold: true,
    color: BLACK,
    decoration: "underline",
    margin: [0, HEADER_TITLE_MARGIN_TOP, 0, 0],
  },
  footerText: { fontSize: 8, color: GREY_TEXT },
};

const DEFAULT_STYLE: Style = {
  font: "Helvetica",
  fontSize: 9,
  lineHeight: TEXT_LINE_HEIGHT,
  color: BLACK,
};

// ── formatting ──────────────────────────────────────────────────────────
// Standard Helvetica has no rupee sign glyph, so amounts print as "Rs.".
const displayAmount = (value: number | null | undefined): string =>
  value === null || value === undefined
    ? "—"
    : `Rs. ${value.toLocaleString("en-IN", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}`;

/** EXCESS_HOSPITALISATION -> "Excess Hospitalisation" (same rule as statuses). */
const displayLabel = (value: string | null | undefined): string =>
  value ? formatStatusLabel(value) : "—";

// ── cell / row primitives ───────────────────────────────────────────────
function filler(count: number): TableCell[] {
  return Array.from({ length: count }, (): TableCell => ({ text: "" }));
}

function sectionBar(title: string, cols: number): TableCell[] {
  return [
    { text: title, colSpan: cols, bold: true, fontSize: 10.5 },
    ...filler(cols - 1),
  ];
}

const labelCell = (text: string): TableCell => ({ text, bold: true });
const headCell = (text: string, alignment?: "right"): TableCell => ({
  text,
  bold: true,
  ...(alignment ? { alignment } : {}),
});
const amountCell = (text: string, bold = false): TableCell => ({
  text,
  alignment: "right",
  ...(bold ? { bold: true } : {}),
});

interface Field {
  label: string;
  value: string;
  full?: boolean;
}
const field = (label: string, value: string, full = false): Field => ({
  label,
  value,
  full,
});

function fullWidthRow(f: Field): TableCell[] {
  return [
    labelCell(f.label),
    { text: f.value, colSpan: FIELD_COLS - 1 },
    ...filler(FIELD_COLS - 2),
  ];
}

function buildFieldTable(title: string, fields: Field[]): Content {
  const body: TableCell[][] = [sectionBar(title, FIELD_COLS)];
  let pending: Field | null = null;

  for (const f of fields) {
    if (f.full) {
      if (pending) {
        body.push(fullWidthRow(pending));
        pending = null;
      }
      body.push(fullWidthRow(f));
    } else if (pending) {
      body.push([
        labelCell(pending.label),
        { text: pending.value },
        labelCell(f.label),
        { text: f.value },
      ]);
      pending = null;
    } else {
      pending = f;
    }
  }
  if (pending) body.push(fullWidthRow(pending));

  return {
    table: {
      headerRows: 1,
      dontBreakRows: true,
      widths: FIELD_WIDTHS,
      body,
    },
    layout: TABLE_LAYOUT,
    margin: [0, 0, 0, SECTION_GAP],
  };
}

function emptyRow(message: string, cols: number): TableCell[] {
  return [{ text: message, italics: true, colSpan: cols }, ...filler(cols - 1)];
}

// ── 1. Employee information ─────────────────────────────────────────────
function buildEmployeeSection(data: MedicalClaimPdfData): Content[] {
  const c = data.claim;
  return [
    buildFieldTable("Employee Information", [
      field("Employee Name", displayValue(c.employeeName)),
      field("Ticket Number", displayValue(c.ticketNumber)),
      field("Grade", displayValue(c.grade)),
      field("Location", displayValue(c.location)),
      field("Mobile", displayValue(c.mobile)),
      field("Email", displayValue(c.email)),
      field("Claim Reference", displayValue(c.referenceNumber)),
      field(
        "Financial Year",
        c.financialYear
          ? `${c.financialYear}-${String((c.financialYear + 1) % 100).padStart(2, "0")}`
          : "—",
      ),
      field("Claim Cover", displayLabel(c.claimCover)),
      field("Patient Name", displayValue(c.patientName)),
      field("Spouse Name", displayValue(c.spouseName)),
      field("Medical Advance", displayAmount(c.medicalAdvanceTaken)),
      field("Submitted On", formatDateTimeSlash(c.submittedAt)),
    ]),
  ];
}

// ── 2. Eligibility summary ──────────────────────────────────────────────
function buildEligibilitySection(data: MedicalClaimPdfData): Content[] {
  const COLS = 5;
  const e = data.eligibility;
  const body: TableCell[][] = [
    sectionBar("Summary of Eligibility", COLS),
    [
      headCell("Limit"),
      headCell("Annual Limit", "right"),
      headCell("Settled Earlier", "right"),
      headCell("This Claim: Claimed", "right"),
      headCell("This Claim: Approved", "right"),
    ],
    ...e.rows.map(
      (row): TableCell[] => [
        { text: row.label },
        amountCell(displayAmount(row.annualLimit)),
        amountCell(displayAmount(row.settledEarlier)),
        amountCell(displayAmount(row.claimedNow)),
        amountCell(e.decided ? displayAmount(row.approvedNow) : "Pending"),
      ],
    ),
  ];

  return [
    {
      table: {
        headerRows: 2,
        dontBreakRows: true,
        widths: ["24%", "19%", "19%", "19%", "19%"],
        body,
      },
      layout: TABLE_LAYOUT,
      margin: [0, 0, 0, SECTION_GAP],
    },
  ];
}

// ── 3. Claim head bills ─────────────────────────────────────────────────
function buildBillsSection(data: MedicalClaimPdfData): Content[] {
  const COLS = 9;
  const decided = data.eligibility.decided;
  const body: TableCell[][] = [sectionBar("Claim Head Bills", COLS)];

  if (data.bills.length === 0) {
    body.push(emptyRow("No claim bills attached.", COLS));
  } else {
    body.push([
      headCell("S.No"),
      headCell("Claim Head"),
      headCell("Bill No."),
      headCell("Bill Name"),
      headCell("Bill Date"),
      headCell("Patient"),
      headCell("Claimed", "right"),
      headCell("Approved", "right"),
      headCell("Remarks"),
    ]);
    data.bills.forEach((bill, index) => {
      const approvedText = bill.rejected
        ? "Rejected"
        : bill.approved
          ? displayAmount(bill.approvedClaimAmount ?? bill.amount)
          : decided
            ? "Not approved"
            : "Pending";
      body.push([
        { text: String(index + 1) },
        { text: displayLabel(bill.claimHead) },
        { text: displayValue(bill.billNo) },
        { text: displayValue(bill.billName) },
        { text: displayDate(bill.billDate) },
        { text: displayLabel(bill.patient) },
        amountCell(displayAmount(bill.amount)),
        amountCell(approvedText),
        { text: displayValue(bill.remarks) },
      ]);
    });
    body.push([
      { text: "Total", bold: true, colSpan: 6 },
      ...filler(5),
      amountCell(displayAmount(data.eligibility.totalClaimed), true),
      amountCell(
        decided ? displayAmount(data.eligibility.totalApproved) : "Pending",
        true,
      ),
      { text: "" },
    ]);
  }

  return [
    {
      table: {
        headerRows: data.bills.length > 0 ? 2 : 1,
        dontBreakRows: true,
        widths: ["6%", "13%", "9%", "13%", "10%", "8%", "13%", "13%", "15%"],
        body,
      },
      layout: TABLE_LAYOUT,
      margin: [0, 0, 0, SECTION_GAP],
    },
  ];
}

// ── 4. Declaration and consent ──────────────────────────────────────────
function buildDeclarationSection(data: MedicalClaimPdfData): Content[] {
  const d = data.declaration;
  const accepted = d.acceptedAt !== null;
  const body: TableCell[][] = [
    sectionBar("Declaration and Consent", FIELD_COLS),
    [
      { text: DECLARATION_TEXT, colSpan: FIELD_COLS },
      ...filler(FIELD_COLS - 1),
    ],
    [
      labelCell("Consent"),
      {
        text: accepted
          ? "Accepted. The employee confirmed the declaration above."
          : "Not recorded.",
        colSpan: FIELD_COLS - 1,
      },
      ...filler(FIELD_COLS - 2),
    ],
    [
      labelCell("Accepted On"),
      { text: formatDateTimeSlash(d.acceptedAt) },
      labelCell("Signed By"),
      { text: displayValue(d.signatureName) },
    ],
    [
      labelCell("Claim Date"),
      { text: displayDate(d.signatureDate) },
      labelCell("Consent Given"),
      { text: displayBoolean(accepted) },
    ],
  ];

  return [
    {
      table: {
        headerRows: 1,
        dontBreakRows: true,
        widths: FIELD_WIDTHS,
        body,
      },
      layout: TABLE_LAYOUT,
      margin: [0, 0, 0, SECTION_GAP],
    },
  ];
}

// ── 5. Workflow ─────────────────────────────────────────────────────────
// S.No | Person Name | Designation | Type | Status | Timestamp
function buildWorkflowSection(data: MedicalClaimPdfData): Content[] {
  const COLS = 6;
  const body: TableCell[][] = [sectionBar("Workflow", COLS)];
  const stages = data.workflow?.stages ?? [];

  if (stages.length === 0) {
    body.push(
      emptyRow(
        "No approval workflow has been initiated for this claim yet.",
        COLS,
      ),
    );
  } else {
    body.push([
      headCell("S.No"),
      headCell("Person Name"),
      headCell("Designation"),
      headCell("Type"),
      headCell("Status"),
      headCell("Timestamp"),
    ]);

    let serial = 0;
    stages.forEach((stage) => {
      const stageLabel = stage.stageName || `Stage ${stage.stageOrder}`;

      if (stage.approvals.length === 0) {
        serial += 1;
        body.push([
          { text: String(serial) },
          { text: "No approvers assigned", italics: true },
          { text: "—" },
          { text: stageLabel },
          { text: "—" },
          { text: "—" },
        ]);
        return;
      }

      const stageCompleted = isWorkflowStageCompleted(stage);

      stage.approvals.forEach((approval) => {
        serial += 1;
        body.push([
          { text: String(serial) },
          {
            text:
              displayValue(approval.approverName) +
              (approval.isExternalApprover ? " (external)" : ""),
          },
          { text: displayValue(approval.approverDesignation) },
          { text: stageLabel },
          {
            text: displayWorkflowApprovalStatus(approval.status, stageCompleted),
          },
          { text: formatDateTimeSlash(approval.actedAt) },
        ]);
      });
    });
  }

  return [
    {
      table: {
        headerRows: stages.length > 0 ? 2 : 1,
        dontBreakRows: true,
        widths: ["8%", "22%", "17%", "17%", "13%", "23%"],
        body,
      },
      layout: TABLE_LAYOUT,
      margin: [0, 0, 0, SECTION_GAP],
    },
  ];
}

// ── 6. Audit trail ──────────────────────────────────────────────────────
const ACTIVITY_ACTION_LABELS: Record<string, string> = {
  MEDICAL_CLAIM_INITIATED: "Initiated",
  MEDICAL_CLAIM_LINK_RESENT: "Link Re-sent",
  MEDICAL_CLAIM_SUBMITTED: "Submitted by Employee",
  MEDICAL_CLAIM_RESUBMITTED: "Resubmitted by Employee",
  MEDICAL_CLAIM_SENT_FOR_APPROVAL: "Sent for Approval",
  MEDICAL_CLAIM_LINE_ITEMS_REVIEWED: "Line Items Reviewed",
  MEDICAL_CLAIM_CLOSED: "Closed",
  MEDICAL_CLAIM_APPROVAL_MAIL_SENT: "Approved PDF Emailed",
  MEDICAL_RETIREE_CONTACT_CHANGED: "Contact Details Changed",
  MEDICAL_CLAIM_RECOMMENDED: "Recommended for Payment",
  MEDICAL_CLAIM_REMINDER_SENT: "Reminder Sent",
  MEDICAL_CLAIM_SLA_ESCALATED: "Escalated (SLA breached)",
  MEDICAL_PROFILE_COMPLETED: "Profile Completed",
  MEDICAL_PROFILE_MOBILE_CHANGED: "Mobile Number Changed",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  CLARIFY: "Clarification Requested",
};

// Anything not listed prints as a readable version of its enum value.
const displayActivityAction = (action: string): string =>
  ACTIVITY_ACTION_LABELS[action] ?? formatStatusLabel(action);

// S.No | Performed By | Action | Time | Comment
function buildAuditTrailSection(data: MedicalClaimPdfData): Content[] {
  const COLS = 5;
  const body: TableCell[][] = [sectionBar("Audit Trail", COLS)];

  if (data.auditTrail.length > 0) {
    body.push([
      headCell("S.No"),
      headCell("Performed By"),
      headCell("Action"),
      headCell("Time"),
      headCell("Comment"),
    ]);
    data.auditTrail.forEach((entry, index) =>
      body.push([
        { text: String(index + 1) },
        { text: displayValue(entry.performedBy) },
        { text: displayActivityAction(entry.action) },
        { text: formatDateTimeSlash(entry.createdAt) },
        { text: displayValue(entry.reason) },
      ]),
    );
  } else {
    body.push(emptyRow("No activity recorded yet.", COLS));
  }

  return [
    {
      table: {
        headerRows: data.auditTrail.length > 0 ? 2 : 1,
        dontBreakRows: true,
        widths: ["6%", "20%", "20%", "22%", "32%"],
        body,
      },
      layout: TABLE_LAYOUT,
      margin: [0, 0, 0, SECTION_GAP],
    },
  ];
}

// ── 7. Attached documents ───────────────────────────────────────────────
// Lists every bill file. PDF / PNG / JPG files follow this page, in the same
// order; any other format (e.g. WebP) can't be embedded and is flagged so
// nobody assumes it is in the PDF.
function buildDocumentsSection(data: MedicalClaimPdfData): Content[] {
  const COLS = 3;
  const body: TableCell[][] = [sectionBar("Attached Documents", COLS)];

  if (data.documents.length === 0) {
    body.push(emptyRow("No documents attached.", COLS));
  } else {
    body.push([headCell("S.No"), headCell("Document"), headCell("In This PDF")]);
    data.documents.forEach((doc, index) =>
      body.push([
        { text: String(index + 1) },
        { text: doc.label },
        {
          text: doc.merged
            ? "Attached after the last page"
            : "Not embedded. Open it from the claim.",
          ...(doc.merged ? {} : { italics: true }),
        },
      ]),
    );
  }

  return [
    {
      table: {
        headerRows: data.documents.length > 0 ? 2 : 1,
        dontBreakRows: true,
        widths: ["8%", "52%", "40%"],
        body,
      },
      layout: TABLE_LAYOUT,
      margin: [0, 0, 0, SECTION_GAP],
    },
  ];
}

// ── header / footer ─────────────────────────────────────────────────────
type HeaderColumn = Content & { width?: number | string };

function buildLetterheadHeader(title: string): Content {
  const leftColumn: HeaderColumn = LOGO_DATA_URI
    ? {
        width: HEADER_SIDE_WIDTH,
        stack: [{ image: "logo", fit: [60, 28], alignment: "left" as const }],
      }
    : {
        width: HEADER_SIDE_WIDTH,
        stack: [
          {
            text: "Tata Hitachi Construction Machinery",
            style: "letterheadCompany",
          },
        ],
      };

  const columns: HeaderColumn[] = [
    leftColumn,
    {
      width: "*",
      stack: [
        {
          text: title,
          style: "letterheadTitle",
          alignment: "center" as const,
        },
      ],
    },
    { width: HEADER_SIDE_WIDTH, stack: [] },
  ];

  return {
    margin: [HEADER_MARGIN_LEFT, HEADER_MARGIN_TOP, HEADER_MARGIN_RIGHT, 0],
    columns,
  };
}

function buildStatusFooter(
  statusLabel: string,
  generatedOn: string,
): (currentPage: number, pageCount: number) => Content {
  const formattedStatus = formatStatusLabel(statusLabel);

  return (currentPage: number, pageCount: number): Content => ({
    margin: [FOOTER_MARGIN_LEFT, 0, FOOTER_MARGIN_RIGHT, FOOTER_MARGIN_BOTTOM],
    columns: [
      { text: `Status: ${formattedStatus}`, style: "footerText" },
      {
        text: `Generated on ${generatedOn}  |  Page ${currentPage} of ${pageCount}`,
        alignment: "right" as const,
        style: "footerText",
      },
    ],
  });
}

/** While the claim is in review the footer names who it is pending with. */
const footerStatus = (data: MedicalClaimPdfData): string =>
  data.status === "IN_PROGRESS" ||
  data.status === "RECOMMENDED_FOR_PAYMENT" ||
  data.status === "CLARIFICATION_REQUESTED"
    ? displayPendingOn(data.pendingOn)
    : (CLAIM_STATUS_LABELS[data.status] ?? data.status);

export function buildMedicalClaimDocDefinition(
  data: MedicalClaimPdfData,
): TDocumentDefinitions {
  return {
    pageSize: "A4",
    pageMargins: [
      PAGE_MARGIN_LEFT,
      PAGE_MARGIN_TOP,
      PAGE_MARGIN_RIGHT,
      PAGE_MARGIN_BOTTOM,
    ],
    styles: STYLES,
    defaultStyle: DEFAULT_STYLE,
    ...(LOGO_DATA_URI
      ? { images: { logo: LOGO_DATA_URI } }
      : {}),

    header: buildLetterheadHeader(DOCUMENT_TITLE),
    footer: buildStatusFooter(
      footerStatus(data),
      formatDateTimeSlash(data.generatedAt),
    ),

    content: [
      ...buildEmployeeSection(data),
      ...buildEligibilitySection(data),
      ...buildBillsSection(data),
      ...buildDeclarationSection(data),
      ...buildWorkflowSection(data),
      ...buildAuditTrailSection(data),
      ...buildDocumentsSection(data),
    ],
  };
}
