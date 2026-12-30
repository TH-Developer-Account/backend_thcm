// modules/machine-telemetry/machineTelemetryDashboard.validation.ts
//
// Query-param parsing for the dashboard read endpoints. Same shape as
// dealerAuditTemplate.validation.ts's parseListQuery: collect every
// problem into one ValidationError instead of failing on the first bad
// field, so the FE can show all of them at once.

import ValidationError, { FieldError } from "@shared/utils/validationError";
import {
  FLEET_CLASSIFICATIONS,
  type FleetClassification,
  MACHINE_STATUSES,
  type MachineStatus,
} from "../machineTelemetryDashboard.service";

function one(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

// Accepts either a repeated query param (?x=a&x=b, which Express parses
// as an array already) or a single comma-separated string (?x=a,b) — FE
// callers shouldn't have to know which one this API expects.
function splitCommaList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) return value.map((item) => String(item).trim());
  const str = one(value);
  return str ? str.split(",").map((item) => item.trim()) : undefined;
}

// ── Fleet locations ──────────────────────────────────────────────────────

export type FleetLocationsQuery = {
  plant?: string;
  isKeyAccount?: boolean;
  modelIds?: string[];
  classifications?: FleetClassification[];
  custCodes?: string[];
  machineSerialNumber?: string;
};

function isFleetClassification(value: string): value is FleetClassification {
  return (FLEET_CLASSIFICATIONS as readonly string[]).includes(value);
}

// Pulled out of parseFleetLocationsQuery so a future second parser
// taking a `classifications` param doesn't have to redo this validation —
// parses the comma list and pushes one error onto the caller's shared
// `errors` array if any value isn't one of the three known
// classifications.
function parseClassificationsParam(
  value: unknown,
  errors: FieldError[],
): FleetClassification[] | undefined {
  const classifications = splitCommaList(value);
  const hasInvalidValue = classifications?.some(
    (classification) => !isFleetClassification(classification),
  );
  if (hasInvalidValue) {
    errors.push({
      path: "classifications",
      message: `Must be one of: ${FLEET_CLASSIFICATIONS.join(", ")}`,
    });
  }
  return classifications as FleetClassification[] | undefined;
}

export function parseFleetLocationsQuery(
  q: Record<string, unknown>,
): FleetLocationsQuery {
  const errors: FieldError[] = [];
  const isKeyAccountRaw = one(q.isKeyAccount).toLowerCase();

  if (isKeyAccountRaw && !["true", "false"].includes(isKeyAccountRaw)) {
    errors.push({ path: "isKeyAccount", message: "Must be 'true' or 'false'" });
  }

  const classifications = parseClassificationsParam(q.classifications, errors);

  if (errors.length) throw new ValidationError(errors);

  return {
    plant: one(q.plant) || undefined,
    isKeyAccount: isKeyAccountRaw ? isKeyAccountRaw === "true" : undefined,
    modelIds: splitCommaList(q.modelIds),
    classifications,
    custCodes: splitCommaList(q.custCodes),
    machineSerialNumber: one(q.machineSerialNumber) || undefined,
  };
}

// ── Utilization trends ───────────────────────────────────────────────────

const DEFAULT_UTILIZATION_WINDOW_DAYS = 30;

export type UtilizationQuery = {
  dateFrom: Date;
  dateTo: Date;
  machineSerialNumbers?: string[];
};

export function parseUtilizationQuery(
  q: Record<string, unknown>,
): UtilizationQuery {
  const errors: FieldError[] = [];

  const dateTo = one(q.dateTo) ? new Date(one(q.dateTo)) : new Date();
  if (isNaN(dateTo.getTime())) {
    errors.push({ path: "dateTo", message: "Invalid date" });
  }

  // Default window is relative to dateTo, not "now" — so an explicit
  // dateTo in the past still gets a sensible 30-day dateFrom instead of
  // one anchored to today.
  const defaultDateFrom = new Date(dateTo);
  defaultDateFrom.setDate(
    defaultDateFrom.getDate() - DEFAULT_UTILIZATION_WINDOW_DAYS,
  );
  const dateFrom = one(q.dateFrom)
    ? new Date(one(q.dateFrom))
    : defaultDateFrom;
  if (isNaN(dateFrom.getTime())) {
    errors.push({ path: "dateFrom", message: "Invalid date" });
  }

  if (!errors.length && dateFrom > dateTo) {
    errors.push({ path: "dateFrom", message: "Must be before dateTo" });
  }

  if (errors.length) throw new ValidationError(errors);

  return {
    dateFrom,
    dateTo,
    machineSerialNumbers: splitCommaList(q.machineSerialNumbers),
  };
}

// ── Data health ──────────────────────────────────────────────────────────

const DEFAULT_STALE_THRESHOLD_DAYS = 7;

export type DataHealthQuery = {
  staleThresholdDays: number;
};

export function parseDataHealthQuery(
  q: Record<string, unknown>,
): DataHealthQuery {
  const errors: FieldError[] = [];
  const raw = one(q.staleThresholdDays);
  const staleThresholdDays = raw
    ? parseInt(raw, 10)
    : DEFAULT_STALE_THRESHOLD_DAYS;

  if (raw && (isNaN(staleThresholdDays) || staleThresholdDays < 1)) {
    errors.push({
      path: "staleThresholdDays",
      message: "Must be a positive integer",
    });
  }

  if (errors.length) throw new ValidationError(errors);

  return { staleThresholdDays };
}

// ── Machine directory ────────────────────────────────────────────────────

const DEFAULT_DIRECTORY_PAGE = 1;
const DEFAULT_DIRECTORY_PAGE_SIZE = 20;
const MAX_DIRECTORY_PAGE_SIZE = 100;

export type MachineDirectoryQuery = {
  custCodes?: string[];
  modelIds?: string[];
  classifications?: FleetClassification[];
  statuses?: MachineStatus[];
  page: number;
  pageSize: number;
};

function isMachineStatus(value: string): value is MachineStatus {
  return (MACHINE_STATUSES as readonly string[]).includes(value);
}

// Same shape as parseClassificationsParam above — parses the comma list,
// pushes one shared error if any value isn't a known status.
function parseStatusesParam(
  value: unknown,
  errors: FieldError[],
): MachineStatus[] | undefined {
  const statuses = splitCommaList(value);
  const hasInvalidValue = statuses?.some((status) => !isMachineStatus(status));
  if (hasInvalidValue) {
    errors.push({
      path: "statuses",
      message: `Must be one of: ${MACHINE_STATUSES.join(", ")}`,
    });
  }
  return statuses as MachineStatus[] | undefined;
}

export function parseMachineDirectoryQuery(
  q: Record<string, unknown>,
): MachineDirectoryQuery {
  const errors: FieldError[] = [];

  const classifications = parseClassificationsParam(q.classifications, errors);
  const statuses = parseStatusesParam(q.statuses, errors);

  const pageRaw = one(q.page);
  const page = pageRaw ? parseInt(pageRaw, 10) : DEFAULT_DIRECTORY_PAGE;
  if (pageRaw && (isNaN(page) || page < 1)) {
    errors.push({ path: "page", message: "Must be a positive integer" });
  }

  const pageSizeRaw = one(q.pageSize);
  const pageSize = pageSizeRaw
    ? parseInt(pageSizeRaw, 10)
    : DEFAULT_DIRECTORY_PAGE_SIZE;
  if (
    pageSizeRaw &&
    (isNaN(pageSize) || pageSize < 1 || pageSize > MAX_DIRECTORY_PAGE_SIZE)
  ) {
    errors.push({
      path: "pageSize",
      message: `Must be between 1 and ${MAX_DIRECTORY_PAGE_SIZE}`,
    });
  }

  if (errors.length) throw new ValidationError(errors);

  return {
    custCodes: splitCommaList(q.custCodes),
    modelIds: splitCommaList(q.modelIds),
    classifications,
    statuses,
    page,
    pageSize,
  };
}

// ── Business Partner analytics ────────────────────────────────────────────
//
// A single optional dateFrom/dateTo pair, applied by the service to both
// the usage-trend window and the activities window when given — same
// "no override -> sensible per-chart default" shape as the rest of this
// file, just without a hardcoded single window here since the two charts
// behind this endpoint have different natural defaults (see
// getBusinessPartnerAnalytics).

export type BusinessPartnerAnalyticsQuery = {
  dateFrom?: Date;
  dateTo?: Date;
};

export function parseBusinessPartnerAnalyticsQuery(
  q: Record<string, unknown>,
): BusinessPartnerAnalyticsQuery {
  const errors: FieldError[] = [];

  const dateToRaw = one(q.dateTo);
  const dateTo = dateToRaw ? new Date(dateToRaw) : undefined;
  if (dateTo && isNaN(dateTo.getTime())) {
    errors.push({ path: "dateTo", message: "Invalid date" });
  }

  const dateFromRaw = one(q.dateFrom);
  const dateFrom = dateFromRaw ? new Date(dateFromRaw) : undefined;
  if (dateFrom && isNaN(dateFrom.getTime())) {
    errors.push({ path: "dateFrom", message: "Invalid date" });
  }

  if (!errors.length && dateFrom && dateTo && dateFrom > dateTo) {
    errors.push({ path: "dateFrom", message: "Must be before dateTo" });
  }

  if (errors.length) throw new ValidationError(errors);

  return { dateFrom, dateTo };
}
