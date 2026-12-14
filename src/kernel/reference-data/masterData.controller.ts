// backend - controller
import { prisma } from "@shared/config/prisma";
import ApiError from "@shared/utils/apiError";
import { getCurrentFiscalYear } from "@shared/utils/helpers";

import { Prisma, ProductType } from "../../prisma/generated/prisma/client";
import { Request, Response, NextFunction } from "express";
import { handleCreate, handleUpdate } from "./masterData.helper";
import {
  computeAvailableAmount,
  getAllocatedAmounts,
  getBudgetSummary as getBudgetSummaryForMaster,
} from "../budget/budgetTransaction.service";
import { pullBudgetFromSap } from "../budget/budgetSapSync.service";

const formatOptions = <T>(
  data: T[],
  config: {
    label: (item: T) => string;
    value?: (item: T) => string;
    extra?: (item: T) => Record<string, any>;
  },
) => {
  return data.map((item) => ({
    value: config.value ? config.value(item) : (item as any).id,
    label: config.label(item),
    ...(config.extra ? config.extra(item) : {}),
  }));
};

const MODEL_MAP: Record<string, any> = {
  branch: prisma.branch,
  eventName: prisma.eventName,
  budgetMaster: prisma.budgetMaster,
  division: prisma.division,
  designation: prisma.designation,
  costCenter: prisma.costCenter,
  zone: prisma.zone,
  vertical: prisma.vertical,
  gradeEligibility: prisma.gradeEligibility,
};

export const getMasterData = async (req: Request, res: Response) => {
  try {
    const [
      verticals,
      zones,
      branches,
      budgetMasters,
      eventNames,
      divisions,
      designations,
      costCenters,
      gradeEligibilities,
      allocatedAmounts,
    ] = await Promise.all([
      prisma.vertical.findMany({
        // where: { status: "active" },
        select: {
          id: true,
          name: true,
          divisionId: true,
          code: true,
        },
        // where: { status: "active" },
        orderBy: { name: "asc" },
      }),

      prisma.zone.findMany({
        where: { isActive: true },
        select: {
          id: true,
          region_name: true,
          region_code: true,
        },
        orderBy: { region_name: "asc" },
      }),

      prisma.branch.findMany({
        // where: { status: "active" },
        select: {
          id: true,
          branch_name: true,
          branch_code: true,
        },
        orderBy: { branch_name: "asc" },
      }),

      // Not filtered by isActive, unlike zone/division/designation/costCenter
      // below. This is the one shared feed both the EPC-form budget dropdown
      // and the Masters admin screen read from — filtering here would also
      // hide a past fiscal year's budgets from the admin screen, where they
      // still need to be visible (to edit/reactivate). isActive is returned
      // as a field instead; the EPC-side dropdown filters it out client-side,
      // the same way it already filters budget options by zone — and, as of
      // this pass, by fiscal year too (see currentFiscalYear below).
      prisma.budgetMaster.findMany({
        select: {
          id: true,
          code: true,
          fiscal_year: true,
          id_desc: true,
          value: true,
          budgetType: true,
          zoneId: true,
          verticalId: true,
          isActive: true,
          sapTotalAmount: true,
          sapCommittedAmount: true,
          sapAllocatedAmount: true,
          sapAvailableAmount: true,
          mapCommittedAmount: true,
        },
        orderBy: [{ fiscal_year: "desc" }, { code: "asc" }],
      }),

      prisma.eventName.findMany({
        // where: { status: "active" },
        select: {
          id: true,
          title: true,
        },
      }),

      prisma.division.findMany({
        where: { isActive: true },
        select: { id: true, name: true },
        orderBy: { name: "asc" },
      }),

      prisma.designation.findMany({
        where: { isActive: true },
        select: { id: true, name: true },
        orderBy: { name: "asc" },
      }),

      prisma.costCenter.findMany({
        where: { isActive: true },
        select: { id: true, code: true, name: true },
        orderBy: { code: "asc" },
      }),

      // Grade Eligibility has no isActive/status column (see schema.prisma) —
      // every row is shown; the Masters admin screen is the only place that
      // edits annualCap once updateUserHrData.ts has seeded a grade with
      // annualCap = null.
      prisma.gradeEligibility.findMany({
        select: { id: true, grade: true, annualCap: true },
        orderBy: { grade: "asc" },
      }),

      // MAP's "allocated" figure for every BudgetMaster at once — see
      // budgetTransaction.service.ts's getAllocatedAmounts for what it
      // means (same definition getBudgetSummary uses for a single budget
      // elsewhere in this file). Parameter-free, so it runs here in
      // parallel instead of needing budgetMasters' ids first.
      getAllocatedAmounts(),
    ]);

    const zoneOptions = formatOptions(zones, {
      label: (z) => z.region_name,
      extra: (z) => ({ code: z.region_code }),
    });

    res.json({
      // ✅ NEW — "YYYY-YYYY" (e.g. "2026-2027"), same shape as
      // budgetMasters[].fiscalYear below, so a consumer can filter the
      // list with a plain string compare (fiscalYear === currentFiscalYear)
      // instead of re-deriving "what's the current fiscal year" itself.
      // See shared/utils/helpers.ts's getCurrentFiscalYear for the
      // Apr-Mar boundary and IST-safety rationale.
      currentFiscalYear: getCurrentFiscalYear(),
      regions: zoneOptions,
      branches: formatOptions(branches, {
        label: (b) => b.branch_name,
        extra: (b) => ({ code: b.branch_code }),
      }),
      eventNames: formatOptions(eventNames, {
        label: (e) => e.title,
      }),
      // budgetType/zoneId/verticalId/isActive are new (budget commit/
      // replenish feature). zoneId/verticalId are passed through as-is
      // (only one of the two is populated, per budgetType — see
      // schema.prisma's BudgetMaster comment) rather than resolved to a
      // zone/vertical name here, since the consuming form already has its
      // own zones/vertical option lists to resolve against. The four
      // sap*Amount fields plus mapCommittedAmount are BudgetMaster's own
      // columns; mapAllocatedAmount/mapAvailableAmount are the two derived
      // figures for the SAP-vs-MAP comparison — computed per row below via
      // budgetTransaction.service's getAllocatedAmounts/
      // computeAvailableAmount (the same helpers getBudgetSummary uses for
      // a single budget), not stored, so they can never drift out of sync
      // with the ledger they're derived from.
      budgetMasters: budgetMasters.map((b) => ({
        value: b.id,
        label: b.code,
        description: b.id_desc ?? undefined,
        budgetAmount: b.value,
        fiscalYear: b.fiscal_year,
        budgetType: b.budgetType,
        zoneId: b.zoneId ?? undefined,
        verticalId: b.verticalId ?? undefined,
        isActive: b.isActive,
        sapTotalAmount: b.sapTotalAmount,
        sapCommittedAmount: b.sapCommittedAmount,
        sapAllocatedAmount: b.sapAllocatedAmount,
        sapAvailableAmount: b.sapAvailableAmount,
        mapCommittedAmount: b.mapCommittedAmount,
        mapAllocatedAmount: allocatedAmounts.get(b.id) ?? new Prisma.Decimal(0),
        mapAvailableAmount: computeAvailableAmount(
          b.sapTotalAmount,
          b.mapCommittedAmount,
        ),
      })),
      vertical: verticals.map((b) => ({
        value: b.id,
        label: b.name,
        code: b.code ?? undefined,
        divisionId: b.divisionId,
      })),
      divisions: formatOptions(divisions, {
        label: (d) => d.name,
      }),
      designations: formatOptions(designations, {
        label: (d) => d.name,
      }),
      costCenters: formatOptions(costCenters, {
        label: (c) => c.name,
        extra: (c) => ({ code: c.code }),
      }),
      zones: zoneOptions,
      gradeEligibilities: formatOptions(gradeEligibilities, {
        label: (g) => g.grade,
        extra: (g) => ({ annualCap: g.annualCap }),
      }),
    });
  } catch (error) {
    res.status(500).json({ message: "Failed to fetch master data" });
  }
};

export const manageMasterData = async (req: Request, res: Response) => {
  try {
    const { type, action, data } = req.body;

    const model = MODEL_MAP[type];

    if (!model) throw new ApiError(400, "Invalid master data type");

    let result;

    switch (action) {
      case "create":
        result = await handleCreate(model, type, data);
        break;

      case "update":
        if (!data?.id) throw new ApiError(400, "ID is required for update");
        result = await handleUpdate(model, type, data);
        break;

      default:
        throw new ApiError(400, "Invalid action");
    }

    res.status(200).json({
      message: `Master data ${action} successful`,
      data: result,
    });
  } catch (error: any) {
    console.error("manageMasterData error:", error);
    res.status(500).json({
      message: "Failed to manage master data",
      error: error.message,
    });
  }
};

export const getProductsByType = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { productType } = req.query;

    if (!productType || typeof productType !== "string") {
      throw new ApiError(400, "productType is required");
    }

    const type = productType.toUpperCase() as keyof typeof ProductType;

    if (!ProductType[type]) {
      throw new ApiError(400, "Invalid productType");
    }

    const products = await prisma.productMaster.findMany({
      where: {
        productType: ProductType[type], // ensures EPF/CRF match
      },
      orderBy: {
        name: "asc",
      },
    });

    res.status(200).json({
      success: true,
      count: products.length,
      data: products,
    });
  } catch (error) {
    next(error);
  }
};

// getBudgetSummary — replaces the removed getBudgetOData (the live SAP
// OData lookup below: hardcoded S4 QAS credentials, single hardcoded
// BudgetCode filter — superseded by the budget commit/replenish feature,
// since SAP's figures are now pulled once a year into BudgetMaster's
// sap*Amount columns via the Masters admin screen above, instead of being
// hit live on every read).
//
// Used by the EPF/Handout "Budget Summary" panels (GET /master-data/budget
// ?budgetId=...) to show the live MAP-calculated available/allotted amounts
// alongside the annual figure. The arithmetic lives in
// kernel/budget/budgetTransaction.service.ts, next to the ledger it reads
// from — this handler only resolves the query param and shapes the
// response.
export const getBudgetSummary = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { budgetId } = req.query;

    if (!budgetId || typeof budgetId !== "string") {
      throw new ApiError(400, "budgetId is required");
    }

    const summary = await getBudgetSummaryForMaster(budgetId);

    if (!summary) {
      throw new ApiError(404, "Budget not found");
    }

    res.json({ data: summary });
  } catch (error) {
    next(error);
  }
};

// Manual annual SAP pull for ONE budget — the Masters admin screen's
// Budget Master detail header ("Pull from SAP" button). Unlike the old
// getBudgetOData below, this parses SAP's response into the four
// sap*Amount columns and writes them (see budgetSapSync.service.ts for the
// field mapping and the one unverified assumption it depends on).
export const postBudgetSapSync = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { budgetMasterId } = req.params;
    await pullBudgetFromSap(budgetMasterId as string);
    res.status(200).json({ message: "Pulled latest figures from SAP" });
  } catch (error) {
    next(error);
  }
};

// ❌ REMOVED — getBudgetOData (live SAP OData budget lookup, hardcoded S4
// QAS credentials, single hardcoded BudgetCode filter).
//
// Superseded by the budget commit/replenish feature: budgets are now pulled
// from SAP once a year (manually, for now) into BudgetMaster's sap*Amount
// columns via the Masters admin screen above, instead of being hit live on
// every read. Per your earlier call ("we can remove it entirely").
//
// The `axios` import this function was the only user of has been removed
// too. If a route still points at `getBudgetOData`, that registration needs
// removing as well — not located from the files read in this pass, so grep
// the routes file for `getBudgetOData` before deploying.
