// src/controllers/eventProposal.controller.ts
import { Request, Response, NextFunction } from "express";

import { prisma } from "@shared/config/prisma";
import ApiError from "@shared/utils/apiError";
import { epcFullInfoSelect } from "@shared/utils/contants";
import { uploadDeviationDoc } from "@shared/utils/aws-s3.services";
import { getValidatorForApp } from "@shared/utils/validators.constant";
import { addMailJob } from "@kernel/mail/mail.service";
import logger from "@shared/utils/logger";
// NOTE: alias guessed by analogy with @kernel/mail/mail.service directly
// above — this file also imports kernel/workflow/workflowSubject.helper via
// the shorter "@workflow/" alias below, so there isn't one single existing
// convention to copy from for kernel/budget. Adjust to whatever your
// tsconfig actually maps it to.
import {
  markAllocated,
  replenishBudget,
} from "@kernel/budget/budgetTransaction.service";

import { searchEventProposals } from "./helpers/searchEventProposal.helper";
import {
  getActiveWorkflowForSubject,
  getPendingOnForMany,
  computePendingOn,
  updateSubjectStatus,
  runPostFinalApprovalHook,
} from "@workflow/workflowSubject.helper";

const OUTCOME_STATUSES = new Set(["CONDUCTED", "CANCELLED"]);

function toStringArray(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  const arr = Array.isArray(value) ? value : [value];
  const result = arr.filter((v): v is string => typeof v === "string");
  return result.length > 0 ? result : undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /epc
// Creates an EPC without a workflow (workflow is assigned separately).
// ─────────────────────────────────────────────────────────────────────────────

export const createEventProposal = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const {
      proposal_number,
      event_name,
      event_from_date,
      event_to_date,
      event_description,
      location,
      locationMeta,
      event_objective,
      department,
      vertical,
      region,
      branch,
      budget_master_id,
    } = req.body;

    const userId = req?.user?.id;
    if (!userId) throw new ApiError(401, "Unauthorized");

    if (
      !proposal_number ||
      !event_name ||
      !event_from_date ||
      !event_to_date ||
      !department ||
      !region ||
      !branch ||
      !budget_master_id
    ) {
      throw new ApiError(400, "Missing required fields");
    }

    if (new Date(event_from_date) > new Date(event_to_date)) {
      throw new ApiError(400, "event_from_date cannot be after event_to_date");
    }

    const proposal = await prisma.eventProposal.create({
      data: {
        proposal_number,
        event_name_id: event_name,
        event_from_date: new Date(event_from_date),
        event_to_date: new Date(event_to_date),
        event_description,
        location,
        locationMeta,
        event_objective,
        department_id: department,
        vertical_id: vertical,
        region_id: region,
        branch_id: branch,
        event_scale: 0,
        budget_master_id,
        created_by_id: userId,
        updated_by_id: userId,
      },
    });

    await addMailJob({
      to: "hepi465@gmail.com",
      cc: ["syedfazal113@gmail.com"], // optional
      subject: `Approved`,
      templateName: "approval-approved",
      templateData: {
        appName: "Marketing Activity Planner",
        approverName: `Syed Fazal`,
        epcName: "test-epc",
        stageName: "Recommender",
        workflowName: "test workflow",
        dashboardUrl: `www.google.com`,
      },
    });

    await prisma.activityLog.create({
      data: {
        subjectType: "EVENT_PROPOSAL",
        subjectId: proposal.id,
        actorId: userId,
        action: "EPC_CREATED",
        workflowId: null,
        stageId: null,
        metadata: {
          reason: "EPC is Created.",
        },
      },
    });

    res.status(201).json({
      success: true,
      message: "EPC created successfully",
      data: proposal,
    });
  } catch (error: any) {
    if (error.code === "P2002") {
      return next(new ApiError(409, "Proposal number already exists"));
    }
    next(error);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /epc
//
// Paginated list of EPCs with optional filters.
// Supports four main views:
//   ?pendingOnMe=true  — EPCs where the current user has a PENDING approval
//                        on the active workflow's current iteration
//   ?approvedByMe=true — EPCs where the current user has an APPROVED approval
//   (no flag)          — All EPCs, optionally filtered by status/dept/date
//
// NOTE: The `searchEventProposals` helper should be updated to use
//   `isActive: true` when filtering workflow instances, and
//   `isCurrentIteration: true` when filtering stages.
//   See the inline comment inside this function for the query shape.
// ─────────────────────────────────────────────────────────────────────────────

export const getAllEventProposals = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const {
      page = "1",
      pageSize = "10",
      search,
      sortBy = "created_at",
      sortOrder = "desc",
      status,
      departmentId,
      approvedByMe,
      pendingOnMe,
      zone,
      eventType,
      eventDateFrom,
      eventDateTo,
      createdDate,
    } = req.query;

    const userId = req?.user?.id;
    if (!userId) throw new ApiError(401, "Unauthorized");

    const pageNumber = Number(page);
    const take = Number(pageSize);

    const { data, total } = await searchEventProposals({
      userId,
      approvedByMe: approvedByMe === "true",
      pendingOnMe: pendingOnMe === "true",
      pendingReportValidation:
        getValidatorForApp("MAP") === userId ? true : false,
      reportValidatedByMe: getValidatorForApp("MAP") === userId ? true : false,
      search: search as string,
      status: toStringArray(status),
      departmentId: departmentId ? String(departmentId) : undefined,
      startDate: eventDateFrom ? new Date(eventDateFrom as string) : undefined,
      endDate: eventDateTo ? new Date(eventDateTo as string) : undefined,
      page: pageNumber,
      pageSize: take,
      sortBy: sortBy as any,
      sortOrder: sortOrder === "asc" ? "asc" : "desc",
      zone: toStringArray(zone),
      eventType: toStringArray(eventType),
      createdDate: createdDate ? new Date(createdDate as string) : undefined,
    });

    const pendingOnBySubjectId = await getPendingOnForMany(
      "EVENT_PROPOSAL",
      data.map((row) => row.id),
    );

    res.status(200).json({
      success: true,
      data: data.map((row) => ({
        ...row,
        pendingOn: pendingOnBySubjectId[row.id],
      })),
      pagination: {
        total,
        page: pageNumber,
        pageSize: take,
        totalPages: Math.ceil(total / take),
      },
    });
  } catch (error) {
    next(error);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /epc/:id
//
// Returns a single EPC with its ACTIVE workflow and CURRENT iteration stages.
// This is the standard "live state" view — fast and uncluttered.
//
// For full history (all workflows + all iterations), use:
//   GET /workflows/:workflowId/history
// ─────────────────────────────────────────────────────────────────────────────

export const getEventProposalById = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = String(req.params.id);
    if (!id) throw new ApiError(400, "Invalid EPC ID");

    const epc = await prisma.eventProposal.findUnique({
      where: { id },
      include: epcFullInfoSelect,
    });

    if (!epc) throw new ApiError(404, "EPC not found");

    const activeWorkflow = await getActiveWorkflowForSubject(
      "EVENT_PROPOSAL",
      id,
    );

    const response = {
      ...epc,
      activeWorkflow: activeWorkflow ?? null,
      pendingOn: computePendingOn(activeWorkflow),
    };

    res.status(200).json({ success: true, data: response });
  } catch (error) {
    next(error);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /epc/:id
//
// Updates an EPC's fields.
//
// ✅ BUG FIX: Original code had `if (id) throw` which threw on every valid
// request (a truthy id means the id IS present, not absent).
// Corrected to `if (!id)`.
// ─────────────────────────────────────────────────────────────────────────────

export const updateEventProposal = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = String(req.params.id);
    // const { ...data } = req.body;
    const data = {
      ...req.body,
      ...(req.body.event_from_date && {
        event_from_date: new Date(req.body.event_from_date),
      }),
      ...(req.body.event_to_date && {
        event_to_date: new Date(req.body.event_to_date),
      }),
    };
    const userId = req?.user?.id;

    if (!userId) throw new ApiError(401, "Unauthorized");

    if (!id) throw new ApiError(400, "Invalid ID");

    const updated = await prisma.eventProposal.update({
      where: { id },
      data: {
        ...data,
        updated_by_id: userId, // ✅ also fixed field name (was `updated_by`)
      },
    });

    await prisma.activityLog.create({
      data: {
        subjectType: "EVENT_PROPOSAL",
        subjectId: id,
        actorId: userId,
        action: "EPC_UPDATED",
        workflowId: null,
        stageId: null,
        metadata: {
          reason: "EPC is Updated.",
        },
      },
    });

    res.status(200).json({ success: true, data: updated });
  } catch (error: any) {
    if (error.code === "P2025") {
      return next(new ApiError(404, "Event Proposal not found"));
    }
    next(error);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// DELETE /epc/:id  (soft delete — sets status to DELETED)
//
// ✅ BUG FIX: Same inverted `if (id)` issue as updateEventProposal.
// Also added a guard: an EPC with an active IN_PROGRESS workflow should not
// be deletable until the workflow is concluded or superseded.
// ─────────────────────────────────────────────────────────────────────────────

export const deleteEventProposal = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = String(req.params.id);
    const userId = req?.user?.id;

    if (!userId) throw new ApiError(401, "Unauthorized");

    if (!id) throw new ApiError(400, "Invalid ID");

    // Guard: do not allow deletion while an active workflow is IN_PROGRESS
    const activeWorkflow = await prisma.workflowInstance.findFirst({
      where: { subjectType: "EVENT_PROPOSAL", subjectId: id, isActive: true },
      select: { id: true, status: true },
    });

    if (activeWorkflow && activeWorkflow.status === "IN_PROGRESS") {
      throw new ApiError(
        409,
        "Cannot delete an EPC while its workflow is IN_PROGRESS. " +
          "Please complete or supersede the workflow first.",
      );
    }

    const updated = await prisma.eventProposal.update({
      where: { id },
      data: {
        status: "DELETED",
        updated_by_id: userId,
      },
    });

    res.status(200).json({
      success: true,
      message: "Event Proposal deleted successfully",
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /epc/:id/event-outcome
//
// Proposer marks an APPROVED EPC's real-world outcome: CONDUCTED (the event
// happened) or CANCELLED (it didn't).
//
// ✅ Budget resolution — NEW. Strictly AFTER the $transaction below has
// committed, same discipline as every other post-commit hook in this
// codebase (never run a side effect while holding a transaction's locks —
// see kernel/workflow/workflowSubject.helper.ts's postFinalApprovalHooks
// comment, and crfOrder.services.ts's Shopify calls).
//
//   CONDUCTED → markAllocated: relabels whatever's currently committed
//     against this EPC (the initial approval's commit, plus any deviation
//     deltas) as allocated/spent. No amount is passed — it stamps every
//     still-unallocated commit for this subject.
//   CANCELLED → replenishBudget: gives back whatever's currently committed
//     and unallocated. Also no amount passed — it computes the net itself
//     from the ledger.
//
// Wrapped in try/catch so a budget-resolution failure can never turn an
// already-committed outcome update into a failed request — same posture
// as workflow.service.ts's own post-final-approval hook wrapper. There is
// currently no equivalent of stockCheckFailed's toast for this failure
// mode; it's only logged. Flagging that as a follow-up if you want it
// surfaced to the proposer the same way.
// ─────────────────────────────────────────────────────────────────────────────

export const updateEventProposalOutcome = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = String(req.params.id);
    const userId = req?.user?.id;

    if (!userId) throw new ApiError(401, "Unauthorized");
    if (!id) throw new ApiError(400, "Invalid EPC ID");

    const { status, reason } = req.body as {
      status: string;
      reason?: string;
    };

    // ── Guard 1: valid target status ─────────────────────────────────────────
    if (!status || !OUTCOME_STATUSES.has(status)) {
      throw new ApiError(400, "status must be either CONDUCTED or CANCELLED");
    }

    // ── Load EPC — only the fields needed for guards ──────────────────────────
    const epc = await prisma.eventProposal.findUnique({
      where: { id },
      select: {
        id: true,
        status: true,
        created_by_id: true,
      },
    });

    if (!epc) throw new ApiError(404, "Event Proposal not found");

    // ── Guard 2: only the original proposer can call this ─────────────────────
    if (epc.created_by_id !== userId) {
      throw new ApiError(
        403,
        "Only the original proposer can update the event outcome",
      );
    }

    // ── Guard 3: EPC must be in APPROVED state ────────────────────────────────
    if (epc.status !== "APPROVED") {
      throw new ApiError(
        400,
        `Event outcome can only be set on an APPROVED proposal. Current status: ${epc.status}`,
      );
    }

    // ── Guard 4: no active IN_PROGRESS workflow ───────────────────────────────
    // Workflow must be fully resolved before the proposer can record an outcome.
    const activeWorkflow = await prisma.workflowInstance.findFirst({
      where: {
        subjectType: "EVENT_PROPOSAL",
        subjectId: id,
        isActive: true,
        status: "IN_PROGRESS",
      },
      select: { id: true },
    });

    if (activeWorkflow) {
      throw new ApiError(
        409,
        "Cannot update outcome while a workflow is still IN_PROGRESS. " +
          "The workflow must be fully resolved first.",
      );
    }

    // ── Determine the ActivityAction for the log ──────────────────────────────
    const activityAction =
      status === "CONDUCTED" ? "EPC_CONDUCTED" : "EPC_CANCELLED";

    // ── Atomic update + activity log ──────────────────────────────────────────
    const updated = await prisma.$transaction(async (tx) => {
      const proposal = await tx.eventProposal.update({
        where: { id },
        data: {
          status,
          updated_by_id: userId,
        },
      });

      await tx.activityLog.create({
        data: {
          subjectType: "EVENT_PROPOSAL",
          subjectId: id,
          actorId: userId,
          action: activityAction,
          metadata: reason ? { reason } : {},
        },
      });

      return proposal;
    });

    // ── Post-commit budget resolution — see function header above ────────────
    try {
      if (status === "CONDUCTED") {
        await markAllocated({ subjectType: "EVENT_PROPOSAL", subjectId: id });
      } else {
        await replenishBudget({
          subjectType: "EVENT_PROPOSAL",
          subjectId: id,
          actorId: userId,
        });
      }
    } catch (error: any) {
      logger.error(
        `[epc.controller] Budget ${
          status === "CONDUCTED" ? "allocation" : "replenish"
        } failed for EPC ${id}: ${error.message}`,
      );
    }

    res.status(200).json({
      success: true,
      message: `Event Proposal marked as ${status} successfully`,
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /epc/:id/close
//
// Proposer manually closes the EPC. Allowed in two scenarios:
//
//   1. VALIDATED with no deviation triggered yet
//      → straight close, no workflow check needed
//
//   2. DEVIATION_IN_PROGRESS with the deviation workflow APPROVED
//      → guard that the deviation WorkflowInstance.status === APPROVED
//        before allowing close
//
// Guards:
//   - Caller must be the EPC creator
//   - EPC must be in VALIDATED or DEVIATION_IN_PROGRESS status
//   - If DEVIATION_IN_PROGRESS, the deviation workflow must be APPROVED
// ─────────────────────────────────────────────────────────────────────────────

export const closeEpc = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user?.id;
    if (!userId) throw new ApiError(401, "Unauthorized");

    const id = String(req.params.id);

    const epc = await prisma.eventProposal.findUnique({
      where: { id },
      select: { id: true, status: true, created_by_id: true },
    });

    if (!epc) throw new ApiError(404, "EPC not found");

    if (epc.created_by_id !== userId) {
      throw new ApiError(403, "Only the EPC creator can close it");
    }

    const allowedStatuses = ["VALIDATED", "APPROVED"];
    if (!allowedStatuses.includes(epc.status)) {
      throw new ApiError(
        400,
        `EPC cannot be closed from status "${epc.status}". ` +
          "It must be VALIDATED or with an APPROVED deviation workflow.",
      );
    }

    // ── Extra guard for deviation path ────────────────────────────────────
    // If the EPC is in DEVIATION_IN_PROGRESS, the deviation workflow must
    // be fully APPROVED before the proposer is allowed to close.
    if (epc.status === "APPROVED") {
      const deviationWorkflow = await prisma.workflowInstance.findFirst({
        where: {
          subjectType: "EVENT_PROPOSAL",
          subjectId: id,
          workflowType: "DEVIATION",
          isActive: true,
        },
        select: { status: true },
      });

      if (!deviationWorkflow) {
        throw new ApiError(
          400,
          "No active deviation workflow found for this EPC",
        );
      }

      if (deviationWorkflow.status !== "APPROVED") {
        throw new ApiError(
          400,
          "The deviation workflow has not been fully approved yet",
        );
      }
    }

    await prisma.$transaction([
      prisma.eventProposal.update({
        where: { id },
        data: { status: "CLOSED", updated_by_id: userId },
      }),
      prisma.activityLog.create({
        data: {
          subjectType: "EVENT_PROPOSAL",
          subjectId: id,
          actorId: userId,
          action: "EPC_CLOSED",
        },
      }),
    ]);

    res.status(200).json({
      success: true,
      message: "EPC closed successfully",
    });
  } catch (error) {
    next(error);
  }
};

export const initiateDeviation = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user?.id;
    if (!userId) throw new ApiError(401, "Unauthorized");

    const id = String(req.params.id);
    const { reason, deviatedAmount } = req.body;

    if (!reason || String(reason).trim().length < 3) {
      throw new ApiError(400, "A reason of at least 3 characters is required");
    }

    if (!deviatedAmount || isNaN(Number(deviatedAmount))) {
      throw new ApiError(
        400,
        "deviatedAmount is required and must be a number",
      );
    }

    if (!req.file) {
      throw new ApiError(400, "A supporting PDF document is required");
    }
    if (req.file.mimetype !== "application/pdf") {
      throw new ApiError(400, "Only PDF files are accepted");
    }

    const epc = await prisma.eventProposal.findUnique({
      where: { id },
      select: { id: true, status: true, created_by_id: true },
    });

    if (!epc) throw new ApiError(404, "EPC not found");

    if (epc.created_by_id !== userId) {
      throw new ApiError(403, "Only the EPC creator can initiate a deviation");
    }

    if (epc.status !== "VALIDATED") {
      throw new ApiError(
        400,
        `Deviation can only be initiated from VALIDATED status. Current status: ${epc.status}`,
      );
    }

    const { s3Key, fileUrl } = await uploadDeviationDoc(id, req.file.buffer);

    await prisma.$transaction([
      prisma.eventProposal.update({
        where: { id },
        data: {
          status: "DEVIATION_IN_PROGRESS",
          updated_by_id: userId,
          deviationReason: String(reason).trim(),
          deviationAmount: Number(deviatedAmount),
          deviationDocS3Key: s3Key,
          deviationDocUrl: fileUrl,
        },
      }),
      prisma.activityLog.create({
        data: {
          subjectType: "EVENT_PROPOSAL",
          subjectId: id,
          actorId: userId,
          action: "DEVIATION_RAISED",
          metadata: {
            reason: String(reason).trim(),
            deviatedAmount: Number(deviatedAmount),
          },
        },
      }),
    ]);

    res.status(200).json({
      success: true,
      message: "Deviation initiated. EPC is now in DEVIATION_IN_PROGRESS.",
    });
  } catch (error) {
    next(error);
  }
};
