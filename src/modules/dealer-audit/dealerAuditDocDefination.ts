import type {
	Content,
	TableCell,
	TDocumentDefinitions,
} from "pdfmake/interfaces";
import { LOGO_DATA_URI } from "@vendor-onboarding/vendorOnboardingLogo";
import {
	DealerAuditPdfData,
	DealerAuditPdfItem,
	DealerAuditPdfSignatory,
	LOW_SCORE_RATIO,
} from "./dealerAuditAssembler";

// Layout follows the "Summary" sheet of the HO Audit format, followed by the
// category-wise detail: function, then category, then each parameter with its
// photos. Parameters below LOW_SCORE_RATIO of their maximum are listed first
// and highlighted in the detail.

const TITLE = "INFRA ASSESSMENT OF TATA HITACHI DEALERSHIP NETWORK";
const GREY = "#d9d9d9";
const CATEGORY_FILL = "#f2f2f2";
const LOW_FILL = "#fdecea";
const LOW_RED = "#b91c1c";

// Touchpoint strength bands from the Summary sheet.
const BANDS = [
	["< 60%", "Weak Touchpoint", "Need urgent review"],
	["60 - 80%", "Average Touchpoint", "Scope for improvement"],
	["> 80%", "Strong Touchpoint", "On Track"],
];
const bandIndex = (percent: number) =>
	percent < 60 ? 0 : percent <= 80 ? 1 : 2;

const BOXED = {
	hLineWidth: () => 0.5,
	vLineWidth: () => 0.5,
	paddingLeft: () => 5,
	paddingRight: () => 5,
	paddingTop: () => 5,
	paddingBottom: () => 2,
};

const OFFICE_LABELS: Record<string, string> = {
	HEAD_OFFICE: "HO",
	BRANCH_OFFICE: "BO",
};

const formatDate = (date: Date | null) =>
	date
		? date.toLocaleDateString("en-GB", {
				day: "2-digit",
				month: "short",
				year: "numeric",
				timeZone: "Asia/Kolkata",
			})
		: "-";

const formatDateTime = (date: Date | null) =>
	date
		? date.toLocaleString("en-GB", {
				day: "2-digit",
				month: "short",
				year: "numeric",
				hour: "2-digit",
				minute: "2-digit",
				hour12: true,
				timeZone: "Asia/Kolkata",
			})
		: "-";

const STATUS_TEXT: Record<string, string> = {
	CLOSED: "Closed",
	APPROVED: "Approved",
	PENDING_APPROVAL: "Awaiting approval",
	UNDER_REVIEW: "Under review",
	IMPROVEMENT_REQUIRED: "Improvement required",
};

/**
 * One signature slot. The person's name replaces the line only once they have
 * finished their part; until then it stays a blank line to sign.
 */
const signatureSlot = (
	label: string,
	who: DealerAuditPdfSignatory | null,
): Content => ({
	stack: [
		who
			? {
					text: who.name,
					bold: true,
					italics: true,
					fontSize: 11,
					margin: [0, 0, 0, 0],
				}
			: { text: "______________________" },
		who
			? { text: `Signed on ${formatDateTime(who.at)}`, fontSize: 7 }
			: { text: " ", fontSize: 7 },
		{ text: label, margin: [0, 2, 0, 0] },
	],
	alignment: "center" as const,
});

const signatureBlock = (data: DealerAuditPdfData): Content => {
	const approvers = data.signatories.approvers;
	const slots: Content[] = [
		signatureSlot("Dealership (submitted by)", data.signatories.dealer),
		signatureSlot("Tata Hitachi Reviewer", data.signatories.reviewer),
		...(approvers.length
			? approvers.map((a) => signatureSlot("Tata Hitachi Approver", a))
			: [signatureSlot("Tata Hitachi Approver", null)]),
	];
	return {
		stack: [
			banner("SIGNATURES"),
			{ columns: slots, columnGap: 10, margin: [0, 18, 0, 0] },
		],
		unbreakable: true,
		margin: [0, 16, 0, 0],
	};
};

const trailTable = (data: DealerAuditPdfData): Content => ({
	stack: [
		banner("AUDIT TRAIL"),
		data.trail.length === 0
			? { text: "No activity recorded.", margin: [0, 0, 0, 8] }
			: {
					table: {
						headerRows: 1,
						widths: [100, 110, "*"],
						body: [
							[head("Date and time"), head("By"), head("Event")],
							...data.trail.map((entry) => [
								{ text: formatDateTime(entry.at) },
								{ text: entry.actor },
								{ text: entry.action },
							]),
						],
					},
					layout: BOXED,
				},
	],
	margin: [0, 16, 0, 0],
});

const percentOf = (score: number, max: number) =>
	max > 0 ? `${Math.round((score / max) * 1000) / 10}%` : "-";

const head = (value: string): TableCell => ({
	text: value,
	bold: true,
	fillColor: GREY,
	alignment: "center",
});

const banner = (value: string): Content => ({
	table: { widths: ["*"], body: [[head(value)]] },
	layout: BOXED,
	margin: [0, 0, 0, 8],
});

/** Image map entries for the report's photos, keyed as photo-<item index>-<photo index>. */
const photoImages = (data: DealerAuditPdfData): Record<string, string> =>
	Object.fromEntries(
		data.items.flatMap((item, index) =>
			item.photos.map(
				(photo, n) => [`photo-${index}-${n}`, photo.dataUri] as const,
			),
		),
	);

/** One full-width row under a parameter, holding its photos. Empty when it has none. */
const photoRows = (item: DealerAuditPdfItem, index: number): TableCell[][] =>
	item.photos.length === 0
		? []
		: [
				[
					{
						colSpan: 5,
						columns: item.photos.map((_, n) => ({
							image: `photo-${index}-${n}`,
							width: 120,
							margin: [0, 4, 8, 4],
						})),
					},
					{ text: "" },
					{ text: "" },
					{ text: "" },
					{ text: "" },
				],
			];

interface Total {
	score: number;
	max: number;
}

/** Score and maximum for each function and each function-category pair. */
const totalsFor = (data: DealerAuditPdfData): Map<string, Total> => {
	const totals = new Map<string, Total>();
	const add = (key: string, item: DealerAuditPdfItem) => {
		const total = totals.get(key) ?? { score: 0, max: 0 };
		total.score += item.score;
		total.max += item.maxScore;
		totals.set(key, total);
	};
	for (const item of data.items) {
		add(item.sectionName, item);
		add(`${item.sectionName}\u0000${item.categoryName}`, item);
	}
	return totals;
};

/** A full-width heading row for a function or a category, with its total. */
const headingRow = (
	label: string,
	total: Total | undefined,
	fill: string,
	bold: boolean,
): TableCell[] => [
	{
		colSpan: 5,
		text:
			total && total.max > 0
				? `${label}  ·  ${total.score} / ${total.max}  (${percentOf(total.score, total.max)})`
				: label,
		bold,
		fillColor: fill,
	},
	{ text: "" },
	{ text: "" },
	{ text: "" },
	{ text: "" },
];

/** One parameter row. Low scores are marked, shaded and in red. */
const itemRow = (item: DealerAuditPdfItem): TableCell[] => {
	const style = item.lowScore
		? { fillColor: LOW_FILL, bold: true, color: LOW_RED }
		: {};
	return [
		{
			text: item.lowScore
				? [{ text: "LOW  ", bold: true, color: LOW_RED }, { text: item.label }]
				: item.label,
			...style,
		},
		{
			text: item.maxScore > 0 ? `${item.maxScore}` : "-",
			alignment: "center",
			...style,
		},
		{
			text: item.dealerScore?.toString() ?? "-",
			alignment: "center",
			...style,
		},
		{
			text: item.reviewerScore?.toString() ?? "-",
			alignment: "center",
			...style,
		},
		{
			text: [
				...(item.dealerRemark
					? [{ text: `Dealer: ${item.dealerRemark}\n`, italics: true }]
					: []),
				{
					text: item.reviewerRemark
						? `Reviewer: ${item.reviewerRemark}`
						: item.dealerRemark
							? ""
							: "-",
				},
			],
			...style,
		},
	];
};

/** Low-scoring parameters, lowest percentage first, as a short table at the top of the detail. */
const lowScoreTable = (data: DealerAuditPdfData): Content => {
	const low = data.items
		.filter((item) => item.lowScore)
		.sort(
			(a, b) =>
				a.score / a.maxScore - b.score / b.maxScore ||
				a.label.localeCompare(b.label),
		);
	const threshold = Math.round(LOW_SCORE_RATIO * 100);
	if (low.length === 0) {
		return {
			text: `No parameter scored below ${threshold}% of its maximum.`,
			margin: [0, 0, 0, 10],
		};
	}
	return {
		stack: [
			{
				text: `Low-scoring observations: ${low.length} parameter${low.length === 1 ? "" : "s"} below ${threshold}% of the maximum`,
				bold: true,
				color: LOW_RED,
				margin: [0, 0, 0, 4],
			},
			{
				table: {
					headerRows: 1,
					widths: ["*", 130, 40, 40],
					body: [
						[
							head("Check Point"),
							head("Function / Category"),
							head("Score"),
							head("Max"),
						],
						...low.map((item) => [
							{ text: item.label, bold: true, color: LOW_RED },
							{ text: `${item.sectionName} / ${item.categoryName}` },
							{
								text: `${item.score}`,
								alignment: "center" as const,
								bold: true,
								color: LOW_RED,
							},
							{ text: `${item.maxScore}`, alignment: "center" as const },
						]),
					],
				},
				layout: BOXED,
				margin: [0, 0, 0, 12],
			},
		],
	};
};

export function buildDealerAuditDocDefinition(
	data: DealerAuditPdfData,
): TDocumentDefinitions {
	const info: [string, string][] = [
		["Audit number", data.auditNumber ?? "-"],
		["Status", STATUS_TEXT[data.status] ?? data.status],
		["Dealership", data.dealerName],
		["Location", data.location || "-"],
		["Category", OFFICE_LABELS[data.officeType] ?? data.officeType],
		["Facility", data.facility || "-"],
		["Address", data.address || "-"],
		["Period", data.periodLabel],
		["Due date", formatDate(data.dueAt)],
		["Submitted on", formatDateTime(data.submittedAt)],
		["Reviewer", data.reviewerName ?? "-"],
		["Closed on", formatDate(data.closedAt)],
	];

	const totals = totalsFor(data);
	const detailRows: TableCell[][] = [];
	let currentFunction: string | null = null;
	let currentCategory: string | null = null;
	data.items.forEach((item, index) => {
		if (item.sectionName !== currentFunction) {
			currentFunction = item.sectionName;
			currentCategory = null;
			detailRows.push(
				headingRow(
					item.sectionName,
					totals.get(item.sectionName),
					GREY,
					true,
				),
			);
		}
		if (item.categoryName !== currentCategory) {
			currentCategory = item.categoryName;
			detailRows.push(
				headingRow(
					`   ${item.categoryName}`,
					totals.get(`${item.sectionName}\u0000${item.categoryName}`),
					CATEGORY_FILL,
					false,
				),
			);
		}
		detailRows.push(itemRow(item));
		detailRows.push(...photoRows(item, index));
	});

	return {
		pageSize: "A4",
		pageMargins: [30, 44, 30, 40],
		images: { ...(LOGO_DATA_URI ? { logo: LOGO_DATA_URI } : {}), ...photoImages(data) },
		// Letterhead on every page, same as the other PDFs in the app: logo top left.
		header: {
			margin: [30, 12, 30, 0],
			columns: [
				LOGO_DATA_URI
					? { image: "logo", fit: [60, 28], width: 80 }
					: { text: "TATA HITACHI", bold: true, fontSize: 10, width: 80 },
				{
					text: "Dealer Audit Report",
					alignment: "center",
					bold: true,
					fontSize: 12,
					margin: [0, 8, 0, 0],
				},
				{ text: "", width: 80 },
			],
		},
		content: [
			banner(TITLE),
			{
				text: `Date of Assessment: ${formatDate(data.assessmentDate)}`,
				alignment: "right",
				bold: true,
				margin: [0, 0, 0, 6],
			},
			{
				table: {
					widths: [110, "*"],
					body: info.map(([label, value]) => [
						{ text: label, bold: true },
						{ text: value },
					]),
				},
				layout: BOXED,
				margin: [0, 0, 0, 14],
			},
			banner("ASSESSMENT SUMMARY"),
			{
				table: {
					headerRows: 1,
					widths: ["*", 80, 90, 110],
					body: [
						[
							head("Function"),
							head("Total Score"),
							head("Obtained Score"),
							head("Percentage Achievement"),
						],
						...data.functions.map((row) => [
							{ text: row.name },
							{ text: `${row.maxScore}`, alignment: "center" as const },
							{ text: `${row.score}`, alignment: "center" as const },
							{
								text: percentOf(row.score, row.maxScore),
								alignment: "center" as const,
							},
						]),
						[
							{ text: "Total", bold: true },
							{ text: `${data.maxScore}`, bold: true, alignment: "center" },
							{ text: `${data.totalScore}`, bold: true, alignment: "center" },
							{ text: `${data.percent}%`, bold: true, alignment: "center" },
						],
					],
				},
				layout: BOXED,
				margin: [0, 0, 0, 12],
			},
			{
				columns: [
					{
						text: `Grade: ${data.grade ?? "-"}`,
						bold: true,
						fontSize: 12,
					},
					{
						text:
							data.dealerScoreTotal === null
								? "Dealer's self-score: not submitted"
								: `Dealer's self-score: ${data.dealerScoreTotal} / ${data.maxScore}`,
						alignment: "right" as const,
					},
				],
				margin: [0, 0, 0, 8],
			},
			banner(
				`Assessment Score of Touchpoint: ${data.percent}% - ${BANDS[bandIndex(data.percent)][1]}`,
			),
			{
				table: {
					widths: [90, "*", "*"],
					body: [
						[
							head("Score"),
							head("Network Strength"),
							head("Recommendation by Tata Hitachi"),
						],
						...BANDS.map((band, index) =>
							band.map((value) => ({
								text: value,
								alignment: "center" as const,
								bold: index === bandIndex(data.percent),
							})),
						),
					],
				},
				layout: BOXED,
				margin: [0, 0, 0, 12],
			},
			{
				stack: [banner("CATEGORY-WISE DETAILS")],
				pageBreak: "before",
			},
			{
				text: `${data.templateName} | ${data.periodLabel}`,
				margin: [0, 0, 0, 6],
			},
			lowScoreTable(data),
			{
				table: {
					headerRows: 1,
					widths: ["*", 36, 40, 44, 125],
					body: [
						[
							head("Check Point"),
							head("Max"),
							head("Dealer"),
							head("Reviewer"),
							head("Remarks"),
						],
						...detailRows,
					],
				},
				layout: BOXED,
			},
			trailTable(data),
			signatureBlock(data),
		],
		footer: (page: number, pages: number): Content => ({
			margin: [30, 14, 30, 0],
			fontSize: 7,
			columns: [
				{ text: `${data.dealerName} | ${data.periodLabel}` },
				{
					text: `Generated on ${formatDate(new Date())} | Page ${page} of ${pages}`,
					alignment: "right",
				},
			],
		}),
		// Only the built-in Helvetica family is registered with the renderer.
		defaultStyle: { font: "Helvetica", fontSize: 9 },
	};
}
