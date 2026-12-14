import { Prisma } from "../../prisma/generated/prisma/client";

// Shared offset-pagination parser for list endpoints. Clamps to sane bounds
// so a missing/garbage query param can't turn into an unbounded findMany.
export function parsePaginationParams(
  pageIndex: string | undefined,
  pageSize: string | undefined,
) {
  const reqPageIndex = Math.max(0, parseInt(pageIndex as string, 10) || 0);
  const reqPageSize = Math.min(
    100,
    Math.max(1, parseInt(pageSize as string, 10) || 20),
  );

  return { reqPageIndex, reqPageSize };
}

// Turns a set of "if present in query, filter by exact match" params into
// Prisma AND-clause conditions. Only handles plain equality on scalar
// columns — relation lookups (like profile-by-name) don't fit this shape
// and should stay hand-written alongside it.
export function buildEqualityFilters(
  query: Record<string, unknown>,
  fields: string[],
): Record<string, unknown>[] {
  return fields
    .filter((field) => query[field] !== undefined && query[field] !== "")
    .map((field) => ({ [field]: query[field] }));
}

export const businessPartnerSelect = {
  id: true,
  bpName: true,
  bpShortName: true,
  bpType: true,
  officeType: true,
  vendorCode: true,
} satisfies Prisma.BusinessPartnerSelect;

// India has a single fixed UTC+5:30 offset (no DST), so this is a plain
// constant rather than a timezone-library lookup.
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

// getCurrentFiscalYear
//
// Returns the current fiscal year as "YYYY-YY" (e.g. "2026-27") — the same
// string shape already stored in BudgetMaster.fiscal_year and used as the
// placeholder on the Budget Master admin form (masters.config.ts). Boundary
// is April-March, the same boundary already documented on
// BudgetMaster.isActive in schema.prisma ("Flips false once this fiscal
// year's window closes (default boundary: April–March)").
//
// Computed in India time regardless of the server's own timezone — same
// reasoning as dealerAuditDeadline.job.ts's endOfDayIndia/indiaDate: a
// server running in UTC (or anywhere else) must not misjudge which fiscal
// year it is for the few hours around midnight IST on the April 1
// boundary. Pure and parameter-free by default so callers (e.g.
// getMasterData) can just call it, but accepts an explicit `ref` for
// testing.
export function getCurrentFiscalYear(ref: Date = new Date()): string {
  const ist = new Date(ref.getTime() + IST_OFFSET_MS);
  const year = ist.getUTCFullYear();
  const month = ist.getUTCMonth(); // 0-indexed; 3 = April
  const startYear = month >= 3 ? year : year - 1;
  const endYear = String(startYear + 1);
  return `${startYear}-${endYear}`;
}
