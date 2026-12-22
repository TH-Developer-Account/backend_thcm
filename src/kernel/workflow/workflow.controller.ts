import { NextFunction, Request, Response } from "express";
import { prisma } from "@shared/config/prisma";
import {
  approveStage,
  rejectStage,
  notifyStageApprovers,
  notifyProposerOfClarify,
  activateFirstStageForResubmit,
} from "./workflow.service";
import {
  Prisma,
  WorkflowSubjectType,
} from "../../prisma/generated/prisma/client";
import ApiError from "@shared/utils/apiError";
import {
  updateSubjectStatus,
  getClarifyResetStatus,
  getSubjectOwnerId,
  runPostClarifyHook,
  getResubmitAction,
  getResubmitStatus,
} from "./workflowSubject.helper";
import {
  forkTemplateForClarify,
  createIterationStages,
  assertTemplateAssignable,
} from "./workflow.helper";
import { AuthenticatedUser } from "../../types/express";
import { templateMatchResolvers, evaluateBudget } from "./workflow.helper";

// ─────────────────────────────────────────────────────────────────────────────
// POST /workflows/assign
//
// Creates a WorkflowInstance for any registered subject type. Template
// selection criteria is app-specific (see templateMatchResolvers above);
// everything else — duplicate-active-workflow guard, stage/approval seeding —
// is already generic and unchanged.
// ─────────────────────────────────────────────────────────────────────────────

export const assignWorkflowController = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user?.id;
    const { subjectType, subjectId, workspaceId, appId, criteria } = req.body;

    if (!userId) throw new ApiError(401, "Unauthorized");
    if (!subjectType || !subjectId || !workspaceId || !appId) {
      throw new ApiError(
        400,
        "subjectType, subjectId, workspaceId and appId are required",
      );
    }

    const matchResolver =
      templateMatchResolvers[subjectType as WorkflowSubjectType];
    if (!matchResolver) {
      throw new ApiError(400, `Unknown workflow subject type "${subjectType}"`);
    }

    // Guard: reject if an active workflow already exists for this subject.
    // Only the Deviation controller is allowed to create a second workflow.
    const existing = await prisma.workflowInstance.findFirst({
      where: {
        subjectType,
        subjectId,
        isActive: true,
      },
    });
    if (existing) {
      throw new ApiError(
        409,
        "An active workflow already exists for this record. " +
          "Use the deviation endpoint to replace it.",
      );
    }

    // 1. Find all templates for this app + workspace that the user manages
    //    isReusable: true excludes ad-hoc one-off templates — those were
    //    scaffolding for a single run and should never resurface as a
    //    pickable option for a different subject.
    //    Currently have removed isReusable: true to allow ad-hoc templates to be used for Vendor workflows.
    const templates = await prisma.workflowTemplate.findMany({
      where: {
        workspaceId,
        appId,
        isActive: true,
        // isReusable: true,
        workFlowUsers: { some: { userId } },
      },
      include: {
        stages: {
          include: { approvers: true },
          orderBy: { stageOrder: "asc" },
        },
      },
    });

    if (!templates.length) {
      throw new ApiError(
        404,
        "No workflow templates found for this workspace/app",
      );
    }

    // 2. Pick the template using the subject type's own matching rule
    const matchedTemplate = matchResolver(templates, criteria);
    if (!matchedTemplate) {
      throw new ApiError(
        400,
        "No matching workflow template found for the given criteria",
      );
    }

    // 3. Create the WorkflowInstance, StageInstances, and Approvals in one write
    const workflowInstance = await prisma.workflowInstance.create({
      data: {
        templateId: matchedTemplate.id,
        workspaceId,
        appId,
        subjectType,
        subjectId,
        currentStage: 1,
        iteration: 1, // ✅ NEW: first iteration
        isActive: true, // ✅ NEW: this is the active workflow
        workflowType: "STANDARD", // ✅ NEW: normal first-run

        stages: {
          create: matchedTemplate.stages.map((stage) => ({
            stageOrder: stage.stageOrder,
            strategy: stage.strategy,
            minApprovals: stage.minApprovals,
            stageName: stage.name,
            iteration: 1, // ✅ NEW: belongs to iteration 1
            isCurrentIteration: true, // ✅ NEW: these are the live stages
            // Stage 1 starts immediately; the rest are PENDING until their turn
            status: stage.stageOrder === 1 ? "IN_PROGRESS" : "PENDING",
            startedAt: stage.stageOrder === 1 ? new Date() : null, // ✅ NEW

            approvals: {
              create: stage.approvers.map((a) => ({
                approverId: a.userId,
                status: "PENDING",
                isExternalApprover: a.isExternalApprover,
              })),
            },
          })),
        },
      },

      include: {
        template: true,
        stages: {
          where: { isCurrentIteration: true }, // ✅ NEW: only return live stages
          orderBy: { stageOrder: "asc" },
          include: {
            approvals: {
              select: {
                id: true,
                status: true,
                isExternalApprover: true,
                approver: {
                  select: {
                    id: true,
                    first_name: true,
                    last_name: true,
                    email: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    // ── Notify stage 1's approvers — strictly after the write above ────────
    const stageOne = workflowInstance.stages.find((s) => s.stageOrder === 1);
    if (stageOne) {
      await notifyStageApprovers({
        workflowId: workflowInstance.id,
        subjectType,
        subjectId,
        appId,
        stageId: stageOne.id,
        approverIds: stageOne.approvals.map((a) => a.approver.id),
      });
    }

    res.status(201).json({
      success: true,
      message: "Workflow assigned successfully",
      data: workflowInstance,
    });
  } catch (error) {
    next(error);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /workflows/preview
//
// Same template-matching logic as assignWorkflowController, minus the DB
// write — lets the frontend show "here's the workflow you'd get" before
// committing. Uses the same templateMatchResolvers strategy map, so any
// subject type wired up for assign automatically works here too.
// ─────────────────────────────────────────────────────────────────────────────

export const previewWorkflowController = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user?.id;
    const { subjectType, workspaceId, appId, criteria } = req.body;

    if (!userId) throw new ApiError(401, "Unauthorized");
    if (!subjectType || !workspaceId || !appId) {
      throw new ApiError(
        400,
        "subjectType, workspaceId and appId are required",
      );
    }

    const matchResolver =
      templateMatchResolvers[subjectType as WorkflowSubjectType];
    if (!matchResolver) {
      throw new ApiError(400, `Unknown workflow subject type "${subjectType}"`);
    }

    // 1. Get templates
    // isReusable: true — same rule as assign; ad-hoc templates never surface here.
    const templates = await prisma.workflowTemplate.findMany({
      where: {
        workspaceId,
        appId,
        isActive: true,
        isReusable: true,
        workFlowUsers: { some: { userId } },
      },
      include: {
        stages: {
          include: {
            approvers: {
              include: {
                user: true,
              },
            },
          },
          orderBy: { stageOrder: "asc" },
        },
      },
    });

    if (!templates.length) {
      throw new ApiError(404, "No workflow templates found");
    }

    // 2. Match template using the subject type's own matching rule
    const matchedTemplate = matchResolver(templates, criteria);

    if (!matchedTemplate) {
      throw new ApiError(
        400,
        "No matching workflow template found for the given criteria",
      );
    }

    // ✅ 3. RETURN TEMPLATE (NO DB WRITE)
    res.status(200).json({
      success: true,
      message: "Workflow preview fetched successfully",
      data: matchedTemplate,
    });
  } catch (error) {
    next(error);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /workflows/stages/:stageId/approve
//
// An approver approves their stage. Delegates to the approveStage service.
//
// NOTE FOR THE approveStage SERVICE:
//   When your service advances `currentStage` on the WorkflowInstance, make sure
//   it only counts StageInstances where `isCurrentIteration = true`. Otherwise
//   old iterations' stages will interfere with stage advancement logic.
//   Example fix inside the service:
//     const stages = await tx.stageInstance.findMany({
//       where: { workflowId, isCurrentIteration: true },
//       orderBy: { stageOrder: 'asc' }
//     });
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// assertStageIsActionable
//
// Shared guard for approve AND reject: both need "does this stage exist, is
// it still part of the live iteration, and is its workflow still active"
// before handing off to their respective services. Extracted once reject
// needed the exact same check approve already had inline — keeping two
// hand-written copies of this in sync was the DRY violation this replaces.
// ─────────────────────────────────────────────────────────────────────────────

const assertStageIsActionable = async (stageId: string): Promise<void> => {
  const stage = await prisma.stageInstance.findUnique({
    where: { id: stageId },
    select: {
      isCurrentIteration: true,
      workflow: { select: { isActive: true } },
    },
  });

  if (!stage) throw new ApiError(404, "Stage not found");
  if (!stage.isCurrentIteration) {
    throw new ApiError(
      400,
      "This stage belongs to a past iteration and cannot be acted on",
    );
  }
  if (!stage.workflow.isActive) {
    throw new ApiError(
      400,
      "This workflow has been superseded and is no longer active",
    );
  }
};

export const approveStageController = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { stageId } = req.params;
    const userId = req.user?.id;
    const { reason } = req.body;

    if (!stageId) throw new ApiError(400, "stageId is required");
    if (!userId) throw new ApiError(401, "Unauthorized");
    if (!reason || String(reason).trim().length < 3) {
      throw new ApiError(
        400,
        "A reason of at least 3 characters is required for clarification",
      );
    }

    // Validate the stage is current before handing off to the service
    await assertStageIsActionable(stageId as string);

    // approveStage now returns whatever its post-final-approval hook
    // reported (e.g. EPC's { stockCheckFailed }) — included in `data` so
    // the frontend can toast an immediate "retry" prompt on the approve
    // action itself, rather than the failure only surfacing later if
    // someone happens to reopen the record. Empty object for every
    // subject type/outcome that has nothing to report, so this is a
    // backward-compatible addition, not a breaking response shape change.
    const hookResult = await approveStage({
      stageId: stageId as string,
      userId,
      reason,
    });

    res.status(200).json({
      success: true,
      message: "Stage approval processed successfully",
      data: hookResult,
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2025") {
        return next(new ApiError(404, "Approval record or stage not found"));
      }
    }
    next(error);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /workflows/stages/:stageId/reject
//
// An approver rejects their stage. Delegates to the subject-agnostic
// rejectStage service (kernel/workflow/workflow.service.ts) — the same
// function Dealer Audit's bespoke decide() controller and Handouts already
// call directly. This controller only adds the generic REST route that was
// missing: every subject type routed through assignWorkflowController
// (Factory Audit included) had approve/clarify but no reject endpoint.
//
// Mirrors approveStageController's validation and error handling exactly,
// including the stage-not-found/past-iteration/superseded-workflow guards,
// so reject behaves identically to approve from the caller's point of view.
// ─────────────────────────────────────────────────────────────────────────────

export const rejectStageController = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { stageId } = req.params;
    const userId = req.user?.id;
    const { reason } = req.body;

    if (!stageId) throw new ApiError(400, "stageId is required");
    if (!userId) throw new ApiError(401, "Unauthorized");
    if (!reason || String(reason).trim().length < 3) {
      throw new ApiError(
        400,
        "A reason of at least 3 characters is required to reject",
      );
    }

    await assertStageIsActionable(stageId as string);

    await rejectStage({
      stageId: stageId as string,
      userId,
      reason,
    });

    res.status(200).json({
      success: true,
      message: "Stage rejected — the workflow has been closed as rejected",
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2025") {
        return next(new ApiError(404, "Approval record or stage not found"));
      }
    }
    next(error);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /workflows/stages/:stageId/clarify
//
// An approver requests clarification, restarting the entire workflow from
// stage 1 while preserving all historical data.
//
// Flow:
//   1. Validate the approver is assigned + stage is active + approval is PENDING
//   2. Mark the approval as CLARIFY
//   3. Flip isCurrentIteration=false on all current stages (keeps them for audit)
//   4. Create a fresh set of StageInstances + Approvals for iteration N+1
//   5. Increment WorkflowInstance.iteration and reset currentStage to 1
//   6. Write an ApprovalAudit record
//
// All steps run in a single transaction — either everything succeeds or nothing does.
// ─────────────────────────────────────────────────────────────────────────────

export const clarifyStageController = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { stageId } = req.params;
    const userId = req?.user?.id;
    const { reason } = req.body;

    if (!stageId) throw new ApiError(400, "stageId is required");
    if (!userId) throw new ApiError(401, "Unauthorized");
    if (!reason || String(reason).trim().length < 3) {
      throw new ApiError(
        400,
        "A reason of at least 3 characters is required for clarification",
      );
    }

    const clarifyResult = await prisma.$transaction(async (tx) => {
      // ── Step 1: Load stage with full context ──────────────────────────────
      const stage = await tx.stageInstance.findUnique({
        where: { id: stageId as string },
        include: {
          approvals: true,
          workflow: {
            include: {
              template: {
                include: {
                  stages: {
                    include: { approvers: true },
                    orderBy: { stageOrder: "asc" },
                  },
                },
              },
            },
          },
        },
      });

      if (!stage) throw new ApiError(404, "Stage not found");

      // ── Step 2: Guard checks ──────────────────────────────────────────────

      // Must be part of the live iteration
      if (!stage.isCurrentIteration) {
        throw new ApiError(400, "This stage belongs to a past iteration");
      }

      const workflow = stage.workflow;

      // Workflow must still be active (not superseded by a Deviation)
      if (!workflow.isActive) {
        throw new ApiError(
          400,
          "This workflow has been superseded and cannot be modified",
        );
      }

      // Stage must be the currently active stage
      if (workflow.currentStage !== stage.stageOrder) {
        throw new ApiError(400, "This stage is not currently active");
      }

      // Stage must be IN_PROGRESS
      if (stage.status !== "IN_PROGRESS") {
        throw new ApiError(400, "Stage is not in progress");
      }

      // User must have an approval record on this stage
      const approval = stage.approvals.find((a) => a.approverId === userId);
      if (!approval) {
        throw new ApiError(403, "You are not assigned to this stage");
      }

      // Approver must not have already acted
      if (approval.status !== "PENDING") {
        throw new ApiError(400, "You have already acted on this approval");
      }

      // ── Step 3: Mark this approval as CLARIFY ─────────────────────────────
      await tx.approval.update({
        where: { id: approval.id },
        data: {
          status: "CLARIFY",
          reason: reason.trim(),
          actedAt: new Date(),
        },
      });

      // ── Step 4: Archive the OLD iteration's stages ────────────────────────
      // Two calls because IN_PROGRESS needs status flipped to REJECTED
      // (interrupted), while PENDING/APPROVED keep their status — only
      // isCurrentIteration clears.
      await tx.stageInstance.updateMany({
        where: {
          workflowId: workflow.id,
          isCurrentIteration: true,
          status: "IN_PROGRESS",
        },
        data: { isCurrentIteration: false, status: "REJECTED" },
      });
      await tx.stageInstance.updateMany({
        where: {
          workflowId: workflow.id,
          isCurrentIteration: true,
          status: { in: ["PENDING", "APPROVED"] },
        },
        data: { isCurrentIteration: false },
      });

      // ── Step 5: Build the next iteration's stages — as a DRAFT ────────────
      // Built from the current template, ALL stages PENDING (including
      // stage 1). This is what the FE renders so the proposer can view and
      // edit stages/approvers before resubmitting. Nothing is "active" yet —
      // activateFirstStageController is what actually starts it running,
      // and it's the only place stage 1 flips to IN_PROGRESS.
      //
      // If the proposer edits at resubmit time, activateFirstStageController
      // deletes this draft and rebuilds it from a forked template — this
      // draft is disposable, never mutated, so that rebuild never risks
      // touching a shared/reusable template.
      const newIteration = workflow.iteration + 1;

      for (const templateStage of workflow.template.stages) {
        await tx.stageInstance.create({
          data: {
            stageName: templateStage.name,
            workflowId: workflow.id,
            stageOrder: templateStage.stageOrder,
            iteration: newIteration,
            isCurrentIteration: true,
            strategy: templateStage.strategy,
            minApprovals: templateStage.minApprovals,
            status: "PENDING",
            startedAt: null,
            approvals: {
              create: templateStage.approvers.map((a) => ({
                approverId: a.userId,
                status: "PENDING",
                isExternalApprover: a.isExternalApprover,
              })),
            },
          },
        });
      }

      // ── Step 6: Advance the workflow's iteration counter ──────────────────
      await tx.workflowInstance.update({
        where: { id: workflow.id },
        data: {
          iteration: newIteration,
          currentStage: 1,
          // Status stays IN_PROGRESS — the workflow is still running
        },
      });

      // ── Step 7: Reset the subject's status (subject-type-agnostic) ────────
      // Was hardcoded to tx.eventProposal.update — now resolved via the
      // registry in workflowSubject.helper.ts. EPC resets to PENDING,
      // Vendor Onboarding resets to IN_REVIEW (back to the initiating
      // employee, not the vendor).
      //
      // NOTE: building the next iteration's StageInstance rows (and any
      // stage/approver edits the proposer wants to make) no longer happens
      // here — it happens in activateFirstStageController, at the moment
      // the proposer actually resubmits. Building it here was premature:
      // nothing needs that structure to exist until then, and edits are the
      // proposer's call, not the approver's (who is the one calling THIS
      // endpoint). See activateFirstStageController for that logic.
      await updateSubjectStatus(
        tx,
        workflow.subjectType,
        workflow.subjectId,
        getClarifyResetStatus(workflow.subjectType),
      );

      await runPostClarifyHook(tx, workflow.subjectType, workflow.subjectId);

      // ── Step 6: Write audit record ──────────────────────────────────────────
      await tx.activityLog.create({
        data: {
          subjectType: workflow.subjectType,
          subjectId: workflow.subjectId,
          actorId: userId,
          action: "CLARIFY",
          workflowId: workflow.id,
          stageId: stageId as string,
          metadata: {
            reason: reason.trim(),
          },
        },
      });

      // Returned so we can notify the proposer once this commits — the
      // notify() call itself must stay outside the transaction.
      return {
        workflowId: workflow.id,
        subjectType: workflow.subjectType,
        subjectId: workflow.subjectId,
        appId: workflow.appId,
        requestedById: userId,
      };
    });

    // ── Notify the proposer — strictly after the transaction has committed ──
    const [ownerId, requestedByUser] = await Promise.all([
      getSubjectOwnerId(clarifyResult.subjectType, clarifyResult.subjectId),
      prisma.user.findUnique({
        where: { id: clarifyResult.requestedById },
        select: { first_name: true, last_name: true },
      }),
    ]);
    const requestedByName = requestedByUser
      ? `${requestedByUser.first_name} ${requestedByUser.last_name}`.trim()
      : "An approver";
    if (ownerId) {
      await notifyProposerOfClarify({
        workflowId: clarifyResult.workflowId,
        subjectType: clarifyResult.subjectType,
        subjectId: clarifyResult.subjectId,
        appId: clarifyResult.appId,
        ownerId,
        reason: String(reason).trim(),
        requestedByName,
      });
    }

    res.status(200).json({
      success: true,
      message:
        "Clarification requested. The next iteration's stages have been " +
        "drafted (PENDING) — the proposer can review, optionally edit " +
        "stages/approvers, and resubmit to activate stage 1.",
    });
  } catch (error) {
    next(error);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /workflows/activate-stage
//
// Called when the proposer resubmits after a Clarify (or to start a workflow
// after initial assignment). The current iteration's stages already exist as
// a PENDING draft — built at clarify time (or at assignment time) — so the
// FE always has something to render/edit against. This endpoint:
//   - If neither stageEdits nor newTemplateId: just flips the existing
//     stage 1 PENDING → IN_PROGRESS.
//   - If stageEdits present: the proposer edited the draft in place, so we
//     discard it and rebuild from a forked template (never mutate a template
//     in place — it may be shared/reusable), then activate the fresh stage 1.
//   - If newTemplateId present: the proposer picked a DIFFERENT existing
//     template altogether, so we discard the draft and rebuild from that
//     template's own stages, then repoint the workflow to it.
//
// Body: { workflowId: string, stageEdits?: [...], newTemplateId?: string }
// stageEdits and newTemplateId are mutually exclusive — only one kind of
// change per resubmit.
//
// stageEdits (optional): a FULL replacement stage list, same shape as
// template create/update payloads. If present:
//   1. Caller must be the subject's owner (the proposer) — enforced via
//      getSubjectOwnerId, same ownership rule used everywhere else.
//   2. The current template is forked (never mutated in place) into a
//      one-off (ownerType USER, isReusable false) template, and the
//      workflow is repointed to it.
//
// newTemplateId (optional): an existing template's id. If present:
//   1. Caller must be the subject's owner — same ownership rule as stageEdits.
//   2. The template must be active, reusable, belong to the same app, and
//      the caller must be assigned to it (or be a super admin) — the exact
//      eligibility rule attachWorkflowController's Case A already enforces,
//      reused here via assertTemplateAssignable.
//   3. The workflow is repointed directly to that template (no fork — it's
//      already a real template, not an ad-hoc edit).
//
// Note: this deliberately does NOT go through assignWorkflowController.
// assignWorkflowController's "reject if an active workflow already exists"
// guard is correct and must stay — clarify never deactivates the
// WorkflowInstance, it only re-drafts its stages. Changing what a
// resubmit runs is this endpoint's job, not a second call to /assign.
//
// Guards:
//   1. Workflow must exist and be active (not superseded)
//   2. Workflow must be IN_PROGRESS
//   3. No stage already IN_PROGRESS in the current iteration (prevents
//      double-activation)
//   4. Stage 1 must exist in the current iteration
// ─────────────────────────────────────────────────────────────────────────────

export const activateFirstStageController = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const user = req.user as AuthenticatedUser | undefined;
    const userId = user?.id;
    const { workflowId, stageEdits, newTemplateId } = req.body;

    if (!userId) throw new ApiError(401, "Unauthorized");
    if (!workflowId) throw new ApiError(400, "workflowId is required");
    if (stageEdits?.length && newTemplateId) {
      throw new ApiError(
        400,
        "stageEdits and newTemplateId are mutually exclusive — provide at most one",
      );
    }

    const result = await prisma.$transaction(async (tx) => {
      // ── Step 1: Load the workflow + its current iteration's draft stages ──
      const workflow = await tx.workflowInstance.findUnique({
        where: { id: workflowId },
        include: {
          template: {
            include: {
              stages: {
                include: { approvers: true },
                orderBy: { stageOrder: "asc" },
              },
            },
          },
          stages: {
            where: { isCurrentIteration: true },
            orderBy: { stageOrder: "asc" },
          },
        },
      });

      if (!workflow) throw new ApiError(404, "Workflow not found");

      // ── Guard 1: workflow must be active ──────────────────────────────────
      if (!workflow.isActive) {
        throw new ApiError(
          400,
          "This workflow has been superseded and is no longer active",
        );
      }

      // ── Guard 2: workflow must be IN_PROGRESS ─────────────────────────────
      if (workflow.status !== "IN_PROGRESS") {
        throw new ApiError(
          400,
          `Workflow is not in progress (current status: ${workflow.status})`,
        );
      }

      // ── Guard 3: no stage already IN_PROGRESS in the current iteration ────
      const alreadyActive = workflow.stages.find(
        (s) => s.status === "IN_PROGRESS",
      );
      if (alreadyActive) {
        throw new ApiError(
          409,
          `Stage ${alreadyActive.stageOrder} is already IN_PROGRESS for this iteration`,
        );
      }

      let firstStageInstanceId: string | undefined;
      let builtStages: any[] = [];

      if (stageEdits?.length || newTemplateId) {
        // ── Both cases change what the resubmit runs — same ownership rule ──
        const ownerId = await getSubjectOwnerId(
          workflow.subjectType,
          workflow.subjectId,
        );
        if (ownerId !== userId) {
          throw new ApiError(
            403,
            "Only the proposer can change the workflow when resubmitting",
          );
        }

        // Discard the draft built at clarify time — it reflected the old
        // template and is now stale, regardless of which change is applied.
        await tx.stageInstance.deleteMany({
          where: {
            workflowId: workflow.id,
            isCurrentIteration: true,
            iteration: workflow.iteration,
          },
        });

        let resolvedTemplateStages: any[];

        if (stageEdits?.length) {
          // ── Edited the same template's stages — fork it, never mutate in place ──
          const fork = await forkTemplateForClarify(
            tx,
            workflow.template,
            stageEdits,
            userId,
          );

          await tx.workflowInstance.update({
            where: { id: workflow.id },
            data: { templateId: fork.id },
          });

          resolvedTemplateStages = fork.stages;
        } else {
          // ── Swapped to a different existing template entirely ──────────
          const newTemplate = await assertTemplateAssignable(tx, {
            templateId: newTemplateId,
            appId: workflow.appId,
            userId,
            isSuperAdmin: user?.isSuperAdmin ?? false,
          });

          await tx.workflowInstance.update({
            where: { id: workflow.id },
            data: { templateId: newTemplate.id },
          });

          resolvedTemplateStages = newTemplate.stages;
        }

        const { createdStages, firstStageInstanceId: firstId } =
          await createIterationStages(tx, {
            workflowId: workflow.id,
            iteration: workflow.iteration,
            templateStages: resolvedTemplateStages,
            activateFirst: true,
          });

        builtStages = createdStages;
        firstStageInstanceId = firstId;

        if (!firstStageInstanceId) {
          throw new ApiError(
            404,
            "Stage 1 not found on the resolved template — cannot activate",
          );
        }
      } else {
        const activated = await activateFirstStageForResubmit(
          tx,
          workflow.id,
          { type: "user", id: userId },
          getResubmitAction(workflow.subjectType),
          getResubmitStatus(workflow.subjectType),
        );

        firstStageInstanceId = activated.firstStageInstanceId;
        builtStages.push(...workflow.stages);
      }

      return {
        iteration: workflow.iteration,
        stages: builtStages,
        firstStageInstanceId: firstStageInstanceId!,
        subjectType: workflow.subjectType,
        subjectId: workflow.subjectId,
        appId: workflow.appId,
      };
    });

    // ── Notify stage 1's approvers — strictly after the transaction commits ──
    // builtStages doesn't reliably carry approvals in the no-edit branch
    // (the draft was fetched without an approvals include), so this is
    // fetched fresh off firstStageInstanceId rather than reused from result.
    const firstStageApprovals = await prisma.approval.findMany({
      where: { stageId: result.firstStageInstanceId },
      select: { approverId: true },
    });

    await notifyStageApprovers({
      workflowId,
      subjectType: result.subjectType,
      subjectId: result.subjectId,
      appId: result.appId,
      stageId: result.firstStageInstanceId,
      approverIds: firstStageApprovals.map((a) => a.approverId),
    });

    res.status(200).json({
      success: true,
      message: "Workflow resubmitted — stage 1 is now IN_PROGRESS",
      data: {
        iteration: result.iteration,
        currentStage: 1,
        stages: result.stages,
      },
    });
  } catch (error) {
    next(error);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /workflows/deviation
//
// Called when the budget of an EPC changes enough to require a different
// approval chain. Creates a brand-new WorkflowInstance (type=DEVIATION) for
// the same EPC and deactivates the previous one.
//
// Flow:
//   1. Validate there is an active IN_PROGRESS workflow for the EPC
//   2. Find a template matching the new budget (and zone, when supplied —
//      see Step 2 below)
//   3. In a transaction:
//      a. Mark old workflow SUPERSEDED + isActive=false
//      b. Archive old workflow's current stages (isCurrentIteration=false)
//      c. Create new WorkflowInstance with workflowType=DEVIATION
//      d. Seed fresh StageInstances + Approvals from the matched template
//      e. Write an ApprovalAudit record for the deviation event
//
// Why a new WorkflowInstance instead of mutating the existing one?
//   - The old workflow's approvals and comments are untouched — full audit trail
//   - The two workflows can have different templates (different approval chains)
//   - isActive=true makes it trivial to query "the current workflow" for any EPC
// ─────────────────────────────────────────────────────────────────────────────

export const triggerDeviationController = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user?.id;
    const { eventProposalId, workspaceId, appId, newBudget, zone } = req.body;

    if (!userId) throw new ApiError(401, "Unauthorized");
    if (!eventProposalId || !workspaceId || !appId || newBudget === undefined) {
      throw new ApiError(
        400,
        "eventProposalId, workspaceId, appId, and newBudget are required",
      );
    }

    // ── Step 1: Find the active workflow for this EPC ─────────────────────
    const activeWorkflow = await prisma.workflowInstance.findFirst({
      where: {
        subjectType: "EVENT_PROPOSAL",
        subjectId: eventProposalId,
        isActive: true,
      },
    });

    if (!activeWorkflow) {
      throw new ApiError(
        404,
        "No active workflow found for this event proposal",
      );
    }
    if (activeWorkflow.status === "IN_PROGRESS") {
      throw new ApiError(
        400,
        "Deviation can only be triggered on an Approved workflow. " +
          `Current status: ${activeWorkflow.status}`,
      );
    }

    // ── Step 2: Find a template matching the new budget ───────────────────
    // isReusable: true — same rule as assign/preview; a deviation should
    // never get matched to an ad-hoc, one-off template built for someone else.
    const templates = await prisma.workflowTemplate.findMany({
      where: {
        workspaceId,
        appId,
        isActive: true,
        isReusable: true,
        workFlowUsers: { some: { userId } },
      },
      include: {
        stages: {
          include: { approvers: true },
          orderBy: { stageOrder: "asc" },
        },
      },
    });

    if (!templates.length) {
      throw new ApiError(
        404,
        "No workflow templates found for this workspace/app",
      );
    }

    // ✅ CHANGED — reuses templateMatchResolvers.EVENT_PROPOSAL (same
    // zone-first-then-budget rule assign/preview now use) instead of the
    // budget-only `evaluateBudget` call this used to make directly. `zone`
    // is optional here: the frontend's deviation flow does not pass it yet,
    // so until it's wired up this still matches on budget only, exactly as
    // before — no behavior change for existing callers.
    const matchedTemplate = templateMatchResolvers.EVENT_PROPOSAL(templates, {
      budget: newBudget,
      zone,
    });
    if (!matchedTemplate) {
      throw new ApiError(
        400,
        "No matching workflow template found for the new budget amount",
      );
    }

    // ── Step 3: Atomic swap — deactivate old, create new ─────────────────
    const newWorkflow = await prisma.$transaction(async (tx) => {
      // 3a. Deactivate the existing workflow
      await tx.workflowInstance.update({
        where: { id: activeWorkflow.id },
        data: {
          isActive: false,
          status: "SUPERSEDED", // ← new enum value; clearly not a normal rejection
        },
      });

      // 3b. Archive the current iteration's stages on the old workflow.
      //     Their approvals and comments remain fully intact for audit.
      await tx.stageInstance.updateMany({
        where: { workflowId: activeWorkflow.id, isCurrentIteration: true },
        data: { isCurrentIteration: false },
      });

      // 3c + 3d. Create the new deviation workflow with fresh stages
      const created = await tx.workflowInstance.create({
        data: {
          templateId: matchedTemplate.id,
          workspaceId,
          appId,
          subjectType: "EVENT_PROPOSAL",
          subjectId: eventProposalId,
          workflowType: "DEVIATION", // ← clearly marks this as a budget-change run
          isActive: true,
          iteration: 1, // ← deviation starts its own iteration counter at 1
          currentStage: 1,

          stages: {
            create: matchedTemplate.stages.map((stage) => ({
              stageName: stage.name,
              stageOrder: stage.stageOrder,
              strategy: stage.strategy,
              minApprovals: stage.minApprovals,
              iteration: 1,
              isCurrentIteration: true,
              status: stage.stageOrder === 1 ? "IN_PROGRESS" : "PENDING",
              startedAt: stage.stageOrder === 1 ? new Date() : null,
              approvals: {
                create: stage.approvers.map((a) => ({
                  approverId: a.userId,
                  status: "PENDING",
                  isExternalApprover: a.isExternalApprover,
                })),
              },
            })),
          },
        },
        include: {
          template: { select: { id: true, name: true } },
          stages: {
            where: { isCurrentIteration: true },
            orderBy: { stageOrder: "asc" },
            include: {
              approvals: {
                select: {
                  id: true,
                  status: true,
                  isExternalApprover: true,
                  approver: {
                    select: {
                      id: true,
                      first_name: true,
                      last_name: true,
                      email: true,
                    },
                  },
                },
              },
            },
          },
        },
      });

      // 3e. Audit record — uses AuditAction.DEVIATION
      //     stageId stores the superseded workflow's id as a reference point
      //     since there is no single "triggering stage" for a deviation.
      await tx.activityLog.create({
        data: {
          subjectType: "EVENT_PROPOSAL",
          subjectId: activeWorkflow.subjectId,
          actorId: userId,
          action: "EPC_RESUBMITTED",
          workflowId: activeWorkflow.id,
          stageId: null,
        },
      });

      return created;
    });

    res.status(201).json({
      success: true,
      message:
        "Deviation workflow created. The previous workflow has been superseded. " +
        "All its history (approvals, comments) is preserved.",
      data: {
        previousWorkflowId: activeWorkflow.id,
        newWorkflow,
      },
    });
  } catch (error) {
    next(error);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /workflows/:workflowId
//
// Returns a WorkflowInstance with ONLY the current iteration's stages.
// Used for the "current state" view.
// ─────────────────────────────────────────────────────────────────────────────

export const getWorkflowController = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { workflowId } = req.params;
    if (!workflowId) throw new ApiError(400, "workflowId is required");

    const workflow = await prisma.workflowInstance.findUnique({
      where: { id: workflowId as string },
      include: {
        template: { select: { id: true, name: true, description: true } },
        stages: {
          where: { isCurrentIteration: true }, // ← only live stages
          orderBy: { stageOrder: "asc" },
          include: {
            approvals: {
              include: {
                approver: {
                  select: {
                    id: true,
                    first_name: true,
                    last_name: true,
                    designation: true,
                  },
                },
                comments: { orderBy: { createdAt: "asc" } },
              },
            },
          },
        },
      },
    });

    if (!workflow) throw new ApiError(404, "Workflow not found");

    res.status(200).json({ success: true, data: workflow });
  } catch (error) {
    next(error);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /workflows/:workflowId/history
//
// Returns a WorkflowInstance with ALL stages across ALL iterations.
// Used for the full audit/history view.
// ─────────────────────────────────────────────────────────────────────────────

export const getWorkflowHistoryController = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { workflowId } = req.params;
    if (!workflowId) throw new ApiError(400, "workflowId is required");

    const workflow = await prisma.workflowInstance.findUnique({
      where: { id: workflowId as string },
      include: {
        template: { select: { id: true, name: true, description: true } },
        stages: {
          // No isCurrentIteration filter — return everything
          orderBy: [
            { iteration: "asc" }, // group by iteration
            { stageOrder: "asc" }, // then by stage within each iteration
          ],
          include: {
            approvals: {
              include: {
                approver: {
                  select: { id: true, first_name: true, last_name: true },
                },
                comments: { orderBy: { createdAt: "asc" } },
              },
            },
          },
        },
      },
    });

    if (!workflow) throw new ApiError(404, "Workflow not found");

    // Group stages by iteration number for easier frontend consumption
    const iterationsMap = new Map<number, typeof workflow.stages>();
    for (const stage of workflow.stages) {
      const group = iterationsMap.get(stage.iteration) ?? [];
      group.push(stage);
      iterationsMap.set(stage.iteration, group);
    }

    const iterations = Array.from(iterationsMap.entries()).map(
      ([iteration, stages]) => ({ iteration, stages }),
    );

    res.status(200).json({
      success: true,
      data: {
        ...workflow,
        stages: undefined, // replaced by the grouped structure below
        iterations, // [ { iteration: 1, stages: [...] }, { iteration: 2, ... } ]
      },
    });
  } catch (error) {
    next(error);
  }
};
