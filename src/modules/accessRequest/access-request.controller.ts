import { Request, Response, NextFunction } from "express";
import { prisma } from "@shared/config/prisma";
import ApiError from "@shared/utils/apiError";
import { parsePaginationParams } from "@shared/utils/helpers";

import { resolveWorkspaceId } from "@import-export/export.controller";
import {
  validateAccessRequestPayload,
  generateAccessRequestReferenceNumber,
  buildAccessRequestWhereClause,
} from "./access-request.helper";
import { APP_KEY } from "./access-request.contants";

// POST /access-requests
// Create + ActivityLog write happen in one transaction so the audit trail
// can never go missing for a persisted request. Workflow assignment
// (assignWorkflow, templateMatchResolvers entry, etc.) is still deferred —
// that depends on the template/approver-resolution discussion, which is
// separate from simply being able to record that the request happened.
export const createAccessRequest = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user?.id;
    if (!userId) throw new ApiError(401, "Unauthorized");

    const workspaceId = await resolveWorkspaceId(userId);

    const {
      category,
      employeeType,
      description,
      details,
      applicantFirstName,
      applicantMiddleName,
      applicantLastName,
      applicantDesignation,
      applicantEmployeeId,
      applicantAgencyName,
      applicantLocation,
      applicantDepartment,
      applicantTelOffice,
      applicantMobileNumber,
      applicantEmail,
    } = req.body;

    validateAccessRequestPayload({
      category,
      employeeType,
      description,
      details,
      applicantFirstName,
      applicantMiddleName,
      applicantLastName,
      applicantDesignation,
      applicantEmployeeId,
      applicantAgencyName,
      applicantLocation,
      applicantDepartment,
      applicantTelOffice,
      applicantMobileNumber,
      applicantEmail,
    });

    const requester = await prisma.user.findUnique({
      where: { id: userId },
      select: { first_name: true, last_name: true },
    });
    if (!requester) throw new ApiError(404, "Requester not found");

    const referenceNumber = generateAccessRequestReferenceNumber(
      `${requester.first_name}${requester.last_name}`,
    );

    const created = await prisma.$transaction(async (tx) => {
      const createdRequest = await tx.accessRequest.create({
        data: {
          workspaceId,
          requesterId: userId,
          referenceNumber,
          category,
          employeeType,
          description,
          details,
          applicantFirstName,
          applicantMiddleName,
          applicantLastName,
          applicantDesignation,
          applicantEmployeeId,
          applicantAgencyName,
          applicantLocation,
          applicantDepartment,
          applicantTelOffice,
          applicantMobileNumber,
          applicantEmail,
        },
      });

      await tx.activityLog.create({
        data: {
          subjectType: APP_KEY,
          subjectId: createdRequest.id,
          actorId: userId,
          action: "ACCESS_REQUEST_CREATED",
        },
      });

      return createdRequest;
    });

    res.status(201).json({
      success: true,
      message: "Access request created successfully",
      data: created,
    });
  } catch (error) {
    next(error);
  }
};

// GET /access-requests
// Workspace-scoped listing, not restricted to the caller's own requests —
// same visibility convention as listMedicalClaims. No approval-tab/pendingOn
// logic yet (unlike medical claims) since workflow assignment for
// ACCESS_REQUEST is still deferred — there is no active workflow to compute
// "pending on" from yet.
export const listAccessRequests = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user?.id;
    if (!userId) throw new ApiError(401, "Unauthorized");

    const workspaceId = await resolveWorkspaceId(userId);

    const search = (req.query.search as string) || undefined;
    const { reqPageIndex, reqPageSize } = parsePaginationParams(
      req.query.page_index as string,
      req.query.page_size as string,
    );

    const where = buildAccessRequestWhereClause(workspaceId, req.query, search);

    const [items, total] = await Promise.all([
      prisma.accessRequest.findMany({
        where,
        skip: reqPageIndex * reqPageSize,
        take: reqPageSize,
        orderBy: { created_at: "desc" },
      }),
      prisma.accessRequest.count({ where }),
    ]);

    res.status(200).json({
      success: true,
      data: items,
      total,
      page_index: reqPageIndex,
      page_size: reqPageSize,
    });
  } catch (error) {
    next(error);
  }
};

// GET /access-requests/:id
export const getAccessRequestById = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user?.id;
    if (!userId) throw new ApiError(401, "Unauthorized");

    const workspaceId = await resolveWorkspaceId(userId);
    const { id } = req.params;

    const accessRequest = await prisma.accessRequest.findUnique({
      where: { id: id as string },
    });
    if (!accessRequest) throw new ApiError(404, "Access request not found");
    if (accessRequest.workspaceId !== workspaceId) {
      throw new ApiError(
        403,
        "This access request does not belong to your workspace",
      );
    }

    res.status(200).json({ success: true, data: accessRequest });
  } catch (error) {
    next(error);
  }
};
