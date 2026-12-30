import { Request, Response, NextFunction } from "express";
import ApiError from "@shared/utils/apiError";
import { BusinessPartnerOfficeType } from "../../prisma/generated/prisma/client";
import * as businessPartnerService from "./businessPartner.services";
import * as businessPartnerDashboardService from "./businessPartnerDashboard.service";

// All handlers here just call the service and hand any error to next(err) —
// status-code mapping (ApiError.statusCode -> HTTP response) already lives
// once, centrally, in error.middleware.ts. No reason to repeat it per handler.

// -----------------------------------------------------------------------------
// listBusinessPartners query parsing helpers
//
// Express only gives you an array for a query key when it's repeated
// (?bpType=DEALER&bpType=CUSTOMER) or bracketed (?bpType[]=DEALER) — a single
// occurrence comes through as a plain string. The filter bar always wants
// "the selected values", so normalize both shapes to one array here instead
// of repeating this ternary at every call site below.
// -----------------------------------------------------------------------------

const toStringArray = (value: unknown): string[] | undefined => {
  if (value === undefined) return undefined;
  const values = Array.isArray(value) ? value : [value];
  return values.map(String).filter(Boolean);
};

// "status" on the listing filter bar is really Active/Inactive, and that's
// exactly what the isActive column already is — so it's translated here
// rather than becoming a second, parallel column. Both selected (or neither)
// means "no opinion", same as leaving the filter untouched.
const resolveIsActiveFromStatus = (
  status: string[] | undefined,
): boolean | undefined => {
  if (!status || status.length === 0) return undefined;
  const hasActive = status.includes("Active");
  const hasInactive = status.includes("Inactive");
  if (hasActive === hasInactive) return undefined;
  return hasActive;
};

// -----------------------------------------------------------------------------
// POST /business-partners
// -----------------------------------------------------------------------------

export const createBusinessPartner = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { officeType, bpType } = req.body;

    if (!officeType || !(officeType in BusinessPartnerOfficeType)) {
      throw new ApiError(
        400,
        "A valid officeType (HEAD_OFFICE | BRANCH_OFFICE) is required",
      );
    }
    if (!bpType) {
      throw new ApiError(
        400,
        "A valid bpType (DEALER | CUSTOMER | THCM) is required",
      );
    }

    const businessPartner = await businessPartnerService.createBusinessPartner(
      req.body,
    );
    res.status(201).json({ success: true, data: businessPartner });
  } catch (err) {
    next(err);
  }
};

// -----------------------------------------------------------------------------
// GET /business-partners/:id
// -----------------------------------------------------------------------------

export const getBusinessPartnerById = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const businessPartner = await businessPartnerService.getBusinessPartnerById(
      req.params.id as string,
    );
    res.status(200).json({ success: true, data: businessPartner });
  } catch (err) {
    next(err);
  }
};

// -----------------------------------------------------------------------------
// GET /business-partners
//
// Query params: search, officeType (repeatable), bpType (repeatable),
// status (repeatable: "Active" | "Inactive" -> isActive), isKeyAccount,
// parentId, page, limit
// -----------------------------------------------------------------------------

export const listBusinessPartners = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const {
      search,
      officeType,
      bpType,
      status,
      isKeyAccount,
      parentId,
      page,
      limit,
    } = req.query;

    const result = await businessPartnerService.listBusinessPartners({
      search: search as string | undefined,
      officeType: toStringArray(officeType) as
        | BusinessPartnerOfficeType[]
        | undefined,
      bpType: toStringArray(bpType),
      isActive: resolveIsActiveFromStatus(toStringArray(status)),
      isKeyAccount:
        isKeyAccount === undefined ? undefined : isKeyAccount === "true",
      parentId:
        parentId === undefined ? undefined : (parentId as string) || null,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });

    res.status(200).json({ success: true, ...result });
  } catch (err) {
    next(err);
  }
};

// -----------------------------------------------------------------------------
// PATCH /business-partners/:id
// -----------------------------------------------------------------------------

export const updateBusinessPartner = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const businessPartner = await businessPartnerService.updateBusinessPartner(
      req.params.id as string,
      req.body,
    );
    res.status(200).json({ success: true, data: businessPartner });
  } catch (err) {
    next(err);
  }
};

// -----------------------------------------------------------------------------
// DELETE /business-partners/:id  (soft delete: isActive = false)
// -----------------------------------------------------------------------------

export const deactivateBusinessPartner = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const businessPartner =
      await businessPartnerService.deactivateBusinessPartner(
        req.params.id as string,
      );
    res.status(200).json({ success: true, data: businessPartner });
  } catch (err) {
    next(err);
  }
};

// -----------------------------------------------------------------------------
// POST /business-partner/:businessPartnerId/contacts
// -----------------------------------------------------------------------------

export const createBusinessPartnerContact = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (!req.body.userId && !req.body.name?.trim()) {
      throw new ApiError(400, "name is required");
    }

    const contact = await businessPartnerService.createBusinessPartnerContact(
      req.params.businessPartnerId as string,
      req.body,
    );
    res.status(201).json({ success: true, data: contact });
  } catch (err) {
    next(err);
  }
};

// -----------------------------------------------------------------------------
// GET /business-partner/:businessPartnerId/contacts
// -----------------------------------------------------------------------------

export const listBusinessPartnerContacts = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const contacts = await businessPartnerService.listBusinessPartnerContacts(
      req.params.businessPartnerId as string,
    );
    res.status(200).json({ success: true, data: contacts });
  } catch (err) {
    next(err);
  }
};

// -----------------------------------------------------------------------------
// GET /business-partner/:businessPartnerId/contacts/:id
// -----------------------------------------------------------------------------

export const getBusinessPartnerContactById = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const contact = await businessPartnerService.getBusinessPartnerContactById(
      req.params.businessPartnerId as string,
      req.params.id as string,
    );
    res.status(200).json({ success: true, data: contact });
  } catch (err) {
    next(err);
  }
};

// -----------------------------------------------------------------------------
// PATCH /business-partner/:businessPartnerId/contacts/:id
// -----------------------------------------------------------------------------

export const updateBusinessPartnerContact = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const contact = await businessPartnerService.updateBusinessPartnerContact(
      req.params.businessPartnerId as string,
      req.params.id as string,
      req.body,
    );
    res.status(200).json({ success: true, data: contact });
  } catch (err) {
    next(err);
  }
};

// -----------------------------------------------------------------------------
// DELETE /business-partner/:businessPartnerId/contacts/:id
// -----------------------------------------------------------------------------

export const deleteBusinessPartnerContact = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    await businessPartnerService.deleteBusinessPartnerContact(
      req.params.businessPartnerId as string,
      req.params.id as string,
    );
    res.status(204).send();
  } catch (err) {
    next(err);
  }
};

// -----------------------------------------------------------------------------
// POST /business-partner/:businessPartnerId/addresses
// -----------------------------------------------------------------------------

export const createBusinessPartnerAddress = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const address = await businessPartnerService.createBusinessPartnerAddress(
      req.params.businessPartnerId as string,
      req.body,
    );
    res.status(201).json({ success: true, data: address });
  } catch (err) {
    next(err);
  }
};

// -----------------------------------------------------------------------------
// GET /business-partner/:businessPartnerId/addresses
// -----------------------------------------------------------------------------

export const listBusinessPartnerAddresses = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const addresses = await businessPartnerService.listBusinessPartnerAddresses(
      req.params.businessPartnerId as string,
    );
    res.status(200).json({ success: true, data: addresses });
  } catch (err) {
    next(err);
  }
};

// -----------------------------------------------------------------------------
// GET /business-partner/:businessPartnerId/addresses/:id
// -----------------------------------------------------------------------------

export const getBusinessPartnerAddressById = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const address = await businessPartnerService.getBusinessPartnerAddressById(
      req.params.businessPartnerId as string,
      req.params.id as string,
    );
    res.status(200).json({ success: true, data: address });
  } catch (err) {
    next(err);
  }
};

// -----------------------------------------------------------------------------
// PATCH /business-partner/:businessPartnerId/addresses/:id
// -----------------------------------------------------------------------------

export const updateBusinessPartnerAddress = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const address = await businessPartnerService.updateBusinessPartnerAddress(
      req.params.businessPartnerId as string,
      req.params.id as string,
      req.body,
    );
    res.status(200).json({ success: true, data: address });
  } catch (err) {
    next(err);
  }
};

// -----------------------------------------------------------------------------
// DELETE /business-partner/:businessPartnerId/addresses/:id
// -----------------------------------------------------------------------------

export const deleteBusinessPartnerAddress = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    await businessPartnerService.deleteBusinessPartnerAddress(
      req.params.businessPartnerId as string,
      req.params.id as string,
    );
    res.status(204).send();
  } catch (err) {
    next(err);
  }
};

// -----------------------------------------------------------------------------
// GET /business-partner/:businessPartnerId/machines
//
// Query params: pageNumber, pageSize (defaults: 1, 25)
// -----------------------------------------------------------------------------

export const getBusinessPartnerMachines = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { pageNumber, pageSize } = req.query;

    const result =
      await businessPartnerDashboardService.getMachinesForBusinessPartner(
        req.params.businessPartnerId as string,
        {
          pageNumber: pageNumber ? Number(pageNumber) : 1,
          pageSize: pageSize ? Number(pageSize) : 25,
        },
      );

    res.status(200).json({
      success: true,
      data: result.rows,
      totalCount: result.totalCount,
    });
  } catch (err) {
    next(err);
  }
};

// -----------------------------------------------------------------------------
// GET /business-partner/:businessPartnerId/activities
//
// Query params: fromDate, toDate (yyyy-MM-dd), pageNumber, pageSize
// -----------------------------------------------------------------------------

export const getBusinessPartnerActivities = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { fromDate, toDate, pageNumber, pageSize } = req.query;

    if (!fromDate || !toDate) {
      throw new ApiError(400, "fromDate and toDate are required");
    }

    const result =
      await businessPartnerDashboardService.getActivitiesForBusinessPartner(
        req.params.businessPartnerId as string,
        {
          fromDate: fromDate as string,
          toDate: toDate as string,
          pageNumber: pageNumber ? Number(pageNumber) : 1,
          pageSize: pageSize ? Number(pageSize) : 20,
        },
      );

    if (!result.resolvable) {
      res.status(200).json({
        success: true,
        resolvable: false,
        data: [],
        totalCount: 0,
      });
      return;
    }

    res.status(200).json({
      success: true,
      resolvable: true,
      data: result.response.data,
      totalCount: result.response.totalCount,
    });
  } catch (err) {
    next(err);
  }
};
