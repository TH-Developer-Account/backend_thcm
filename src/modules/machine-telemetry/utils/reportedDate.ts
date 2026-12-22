// ─────────────────────────────────────────────────────────────────────────────
// Parses each source's own "when was this reading actually taken" date into
// a real Date, for use ONLY in dailyOperationHrs's gap/plausibility math
// (see utils/dailyOperation.ts) — never shown directly in a report. The raw
// strings these parse are also stored as-is in MachineTelemetry.operationDate
// for display/audit; these functions exist because gap math needs a real
// Date to do arithmetic on, and that column's format differs by source.
//
// Confirmed sample formats (not guessed — taken from real responses):
//   ConSite operationTmDate:   "2002/12/12"               (date-only, YYYY/MM/DD)
//   InSite  LastReportedDate:  "2026-12-21T09:31:09.000Z" (ISO 8601 datetime)
//
// Both return null on anything that doesn't match — never a best-effort
// guess, never an Invalid Date silently flowing downstream into gap math.
// ─────────────────────────────────────────────────────────────────────────────

const CONSITE_DATE_PATTERN = /^(\d{4})\/(\d{2})\/(\d{2})$/;

export function parseConSiteOperationDate(raw: string | null): Date | null {
  if (!raw) return null;

  const match = CONSITE_DATE_PATTERN.exec(raw);
  if (!match) return null;

  const [, year, month, day] = match;
  // Built in UTC, not local time — operationTmDate carries no time
  // component, so UTC midnight is the one unambiguous choice. Using local
  // time here would make the gap calculation in utils/dailyOperation.ts
  // pick up a spurious +/-1 day depending on whatever timezone the
  // process happens to run in.
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  return Number.isNaN(date.getTime()) ? null : date;
}

export function parseInsiteLastReportedDate(raw: string | null): Date | null {
  if (!raw) return null;

  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date;
}
