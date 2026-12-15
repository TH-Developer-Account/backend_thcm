import { Request, Response, NextFunction } from "express";
import { randomUUID } from "crypto";
import ApiError from "@shared/utils/apiError";
import { resolveWorkspaceId } from "@import-export/export.controller";
import { parseFile, isSupportedMimeType } from "@import-export/utils/fileParser";
import {
	createPendingLog,
	markLogCompleted,
	markLogFailed,
} from "@import-export/importExportLog.services";
import { mediclaimInitiateAllQueue } from "./mediclaimInitiateAll.queue";
import {
	expireStaleInitiatedClaims,
} from "./mediclaim.yearEnd.service";
import { getYearEndState } from "./mediclaim.yearEnd";
import {
	assertImportableFinancialYear,
	changeEnrollmentContact,
	importEnrollmentRows,
	initiateEnrollment,
	listEnrollments,
	previewInitiateAll,
	saveEnrollmentRow,
	updateEnrollment,
	type EnrollmentListTab,
	type EnrollmentPatch,
} from "./mediclaim.enrollment.service";
import {
	getCurrentFinancialYear,
	missingRequiredColumns,
	parseAmount,
	parseYesNo,
	validateEnrollmentRow,
} from "./mediclaim.enrollment.helper";

// ─────────────────────────────────────────────────────────────────────────────
// mediclaim.enrollment.controller.ts — HTTP layer for the yearly retiree list.
// Business rules live in mediclaim.enrollment.service.ts.
// ─────────────────────────────────────────────────────────────────────────────

const TABS: EnrollmentListTab[] = [
	"all",
	"not_initiated",
	"awaiting",
	"in_progress",
	"needs_fixing",
];

const requireUser = (req: Request): string => {
	const userId = req.user?.id;
	if (!userId) throw new ApiError(401, "Unauthorized");
	return userId;
};

/** `fy` / `financialYear` from query or body; defaults to the current financial year. */
const readFinancialYear = (value: unknown): number => {
	if (value === undefined || value === null || value === "")
		return getCurrentFinancialYear();
	const year = Number(value);
	if (!Number.isInteger(year)) throw new ApiError(400, "Invalid financial year");
	return year;
};

// GET /medi-claim/enrollments?fy=&tab=&search=&page_index=&page_size=
export const listEnrollmentsHandler = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const userId = requireUser(req);
		const workspaceId = await resolveWorkspaceId(userId);
		const tabParam = String(req.query.tab ?? "all") as EnrollmentListTab;
		const tab = TABS.includes(tabParam) ? tabParam : "all";
		const pageIndex = Math.max(0, parseInt(String(req.query.page_index ?? "0"), 10) || 0);
		const pageSize = Math.min(
			100,
			Math.max(1, parseInt(String(req.query.page_size ?? "10"), 10) || 10),
		);

		await expireStaleInitiatedClaims();

		const result = await listEnrollments({
			workspaceId,
			financialYear: readFinancialYear(req.query.fy),
			tab,
			search: String(req.query.search ?? ""),
			pageIndex,
			pageSize,
		});

		res.status(200).json({
			success: true,
			...result,
			page_index: pageIndex,
			page_size: pageSize,
			currentFinancialYear: getCurrentFinancialYear(),
			yearEnd: getYearEndState(),
		});
	} catch (error) {
		next(error);
	}
};

// POST /medi-claim/enrollments/import   (multipart: file, financialYear)
// Saves the list only. Nothing is emailed; claims are initiated from the list.
export const importEnrollmentsHandler = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	let logId: string | null = null;
	try {
		const userId = requireUser(req);
		const workspaceId = await resolveWorkspaceId(userId);
		const file = req.file;
		if (!file) throw new ApiError(400, "file is required (multipart/form-data)");
		if (!isSupportedMimeType(file.mimetype))
			throw new ApiError(400, "Unsupported file type. Upload a CSV or XLSX file");

		const financialYear = readFinancialYear(req.body?.financialYear);
		assertImportableFinancialYear(financialYear);

		const { rows } = parseFile(file.buffer, file.mimetype);
		if (!rows.length) throw new ApiError(400, "The file has no data rows.");
		const missing = missingRequiredColumns(Object.keys(rows[0]));
		if (missing.length)
			throw new ApiError(
				400,
				`Missing required column(s): ${missing.join(", ")}. Download the template and keep its header row.`,
			);

		logId = await createPendingLog({
			type: "MEDICAL_ENROLLMENT_IMPORT",
			triggeredById: userId,
			workspaceId,
			jobId: `sync-${randomUUID()}`,
		});

		const result = await importEnrollmentRows({
			workspaceId,
			userId,
			financialYear,
			rows,
			importLogId: logId,
		});

		await markLogCompleted(logId, {
			totalRecords: result.totalRows,
			successRecords: result.created + result.updated,
			failedRecords: result.rejected,
		});

		res.status(200).json({ success: true, logId, ...result });
	} catch (error) {
		if (logId)
			await markLogFailed(
				logId,
				error instanceof Error ? error.message : "Import failed",
			).catch(() => undefined);
		next(error);
	}
};

// POST /medi-claim/enrollments   — add one retiree to the list
export const createEnrollmentHandler = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const userId = requireUser(req);
		const workspaceId = await resolveWorkspaceId(userId);
		const financialYear = readFinancialYear(req.body?.financialYear);
		assertImportableFinancialYear(financialYear);

		const raw: Record<string, string> = {};
		for (const [key, value] of Object.entries(req.body ?? {}))
			raw[key] = value === null || value === undefined ? "" : String(value);

		const { values, errors, warnings } = validateEnrollmentRow(raw);
		if (!values) {
			throw new ApiError(400, errors.map((e) => e.message).join("; "));
		}

		const saved = await saveEnrollmentRow({
			workspaceId,
			financialYear,
			userId,
			values,
			mode: "create",
		});
		res.status(201).json({
			success: true,
			id: saved.id,
			warnings: [...warnings, ...saved.warnings],
		});
	} catch (error) {
		next(error);
	}
};

// PATCH /medi-claim/enrollments/:id
export const updateEnrollmentHandler = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const userId = requireUser(req);
		const workspaceId = await resolveWorkspaceId(userId);
		const body = req.body ?? {};
		const patch: EnrollmentPatch = {};

		for (const key of ["employeeName", "grade", "location", "email", "mobile", "spouseName"] as const) {
			if (body[key] !== undefined) patch[key] = body[key] === null ? (null as never) : String(body[key]);
		}
		if (body.spouseCovered !== undefined) {
			const covered = parseYesNo(body.spouseCovered);
			if (covered === undefined || covered === null)
				throw new ApiError(400, "spouseCovered must be true or false");
			patch.spouseCovered = covered;
		}
		for (const key of ["premiumAmount", "spousePremiumAmount"] as const) {
			if (body[key] !== undefined) {
				const amount = parseAmount(body[key]);
				if (amount === undefined) throw new ApiError(400, `${key} must be a number`);
				patch[key] = amount;
			}
		}

		const updated = await updateEnrollment(String(req.params.id), workspaceId, patch);
		res.status(200).json({ success: true, data: updated });
	} catch (error) {
		next(error);
	}
};

// POST /medi-claim/enrollments/:id/contact   { email?, mobile?, reason }
// Administrators only (route guard): corrects a locked email / mobile.
export const changeEnrollmentContactHandler = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const userId = requireUser(req);
		const workspaceId = await resolveWorkspaceId(userId);
		const updated = await changeEnrollmentContact({
			id: String(req.params.id),
			workspaceId,
			userId,
			email: req.body?.email ? String(req.body.email) : null,
			mobile: req.body?.mobile ? String(req.body.mobile) : null,
			reason: String(req.body?.reason ?? ""),
		});
		res.status(200).json({ success: true, data: updated });
	} catch (error) {
		next(error);
	}
};

// POST /medi-claim/enrollments/:id/initiate   { allowAdditional?: boolean }
export const initiateEnrollmentHandler = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const userId = requireUser(req);
		const workspaceId = await resolveWorkspaceId(userId);
		const claim = await initiateEnrollment({
			enrollmentId: String(req.params.id),
			workspaceId,
			userId,
			allowAdditional: req.body?.allowAdditional === true,
		});
		res.status(201).json({
			success: true,
			message: "Medical claim initiated and link has been sent to their email!",
			data: claim,
		});
	} catch (error) {
		next(error);
	}
};

// GET /medi-claim/enrollments/initiate-all/preview?fy=
export const previewInitiateAllHandler = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const userId = requireUser(req);
		const workspaceId = await resolveWorkspaceId(userId);
		const preview = await previewInitiateAll(workspaceId, readFinancialYear(req.query.fy));
		res.status(200).json({ success: true, data: preview });
	} catch (error) {
		next(error);
	}
};

// POST /medi-claim/enrollments/initiate-all   { financialYear? }
export const initiateAllEnrollmentsHandler = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const userId = requireUser(req);
		const workspaceId = await resolveWorkspaceId(userId);
		const financialYear = readFinancialYear(req.body?.financialYear);
		if (financialYear !== getCurrentFinancialYear())
			throw new ApiError(
				400,
				"Claims can only be initiated from the current financial year's list.",
			);

		const preview = await previewInitiateAll(workspaceId, financialYear);
		if (preview.ready === 0)
			throw new ApiError(
				400,
				preview.missingContact > 0
					? `Nobody can be initiated yet: ${preview.missingContact} retiree(s) are missing an email or mobile.`
					: "Everyone on this list already has a claim.",
			);

		const job = await mediclaimInitiateAllQueue.add("initiate-all", {
			workspaceId,
			financialYear,
			requestedBy: userId,
			logId: "", // set below once the log exists
		});
		const logId = await createPendingLog({
			type: "MEDICAL_ENROLLMENT_IMPORT",
			triggeredById: userId,
			workspaceId,
			jobId: job.id!,
		});
		await job.updateData({ ...job.data, logId });

		res.status(202).json({
			success: true,
			message: `Initiating ${preview.ready} claim(s) in the background.`,
			jobId: job.id,
			logId,
			ready: preview.ready,
			skipped: {
				alreadyInitiated: preview.alreadyInitiated,
				missingContact: preview.missingContact,
			},
		});
	} catch (error) {
		next(error);
	}
};

// GET /medi-claim/enrollments/initiate-all/:jobId
export const getInitiateAllStatusHandler = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		requireUser(req);
		const job = await mediclaimInitiateAllQueue.getJob(String(req.params.jobId));
		if (!job) throw new ApiError(404, "Job not found");
		const progress = (job.progress ?? {}) as Record<string, unknown>;
		res.status(200).json({
			success: true,
			jobId: job.id,
			status: await job.getState(),
			progress: {
				totalRows: progress.totalRows ?? 0,
				processedRows: progress.processedRows ?? 0,
				failedRows: progress.failedRows ?? 0,
			},
			errors: progress.errors ?? [],
		});
	} catch (error) {
		next(error);
	}
};
