// ─────────────────────────────────────────────────────────────────────────────
// Fetches every machine InSite (Trimble) knows about, in bulk, paginated —
// same shape as ConSite's Common_Machine_Info_Search (see
// consiteMachineInfo.service.ts), NOT the old one-call-per-machine C4C
// pattern it replaces. assetDetail returns a page of assets plus a
// totalCount, walked via start/limit instead of a nextFlg.
//
// PAGE_SIZE below is a starting point, not a confirmed-safe value — an
// unbounded or too-large `limit` was observed to return an empty array in
// manual testing (cause not yet isolated: could be a server-side cap, a
// timeout, or something else). Verify this value against the real API
// before relying on it in production; the pagination loop also defends
// itself against a short/empty page regardless of what PAGE_SIZE turns
// out to be, so a wrong value here fails safely (just does more, smaller
// pages) rather than silently dropping machines.
// ─────────────────────────────────────────────────────────────────────────────

import axios from "axios";
import ApiError from "@shared/utils/apiError";
import logger from "@shared/utils/logger";
import { getInsiteAccessToken } from "./insiteAuth.service";
import { withRetry } from "./utils/withRetry";

const PAGE_SIZE = 500; // TODO: confirm against the real API — see header note

const RETRY_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1000;

// OEM/client identifier — fixed per the confirmed sample call, not expected
// to vary by environment (it identifies Tata Hitachi as the OEM, not QA
// vs. prod), so hardcoded rather than an env var, same convention as
// ConSite's fixed division codes.
const INSITE_OEM_CODE = "VEhD";

const ASSET_DETAIL_PATH = "/assetDetail";

// Trimmed to the fields this codebase actually reads (VIN/lat/lon/
// RuntimeHours/LastReportedDate) plus an index signature for the rest —
// assetDetail returns many more display-only fields (Model, CustomerName,
// DealerName, etc.) that nothing here stores, same "don't type what we
// don't use" convention as ConSite's ConSiteMachineRecord.
//
// LastReportedDate: confirmed ISO 8601 format (e.g.
// "2026-12-21T09:31:09.000Z") — the date this specific reading was taken,
// used for MachineTelemetry.operationDate (raw passthrough) and
// lastReportedAt (parsed, for dailyOperationHrs' gap check) — see
// machineTelemetryInsiteSync.service.ts and utils/reportedDate.ts.
export type InsiteAssetRecord = {
  VIN: string;
  Latitude: number;
  Longitude: number;
  RuntimeHours: number;
  LastReportedDate: string;
  [key: string]: unknown;
};

type InsiteAssetDetailResponse = {
  code: string;
  status: string;
  // Tuple shape confirmed from a real response: result[0] is a one-element
  // array carrying totalCount, result[1] is this page's asset records.
  result: [{ totalCount: number }[], InsiteAssetRecord[]];
};

function readInsiteApiBaseUrl(): string {
  const url = process.env.INSITE_API_BASE_URL;
  if (!url) {
    throw new ApiError(500, "INSITE_API_BASE_URL must be configured");
  }
  return url;
}

async function fetchAssetDetailPage(
  start: number,
  limit: number,
): Promise<InsiteAssetDetailResponse> {
  const accessToken = await getInsiteAccessToken();

  const { data } = await axios.get<InsiteAssetDetailResponse>(
    `${readInsiteApiBaseUrl()}${ASSET_DETAIL_PATH}`,
    {
      params: { OEM: INSITE_OEM_CODE, start, limit },
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
    },
  );

  return data;
}

// Fetches every page until the running count reaches the API's own
// totalCount, or a page comes back shorter than requested / empty
// (whichever happens first) — the latter is a safety net against an
// infinite loop if totalCount and the actual data ever disagree, same
// spirit as ConSite's nextFlg-plus-empty-page guard.
export async function fetchAllInsiteMachines(): Promise<InsiteAssetRecord[]> {
  const allMachines: InsiteAssetRecord[] = [];
  let start = 0;
  let totalCount: number | null = null;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const page = await withRetry(() => fetchAssetDetailPage(start, PAGE_SIZE), {
      attempts: RETRY_ATTEMPTS,
      delayMs: RETRY_DELAY_MS,
    });

    const records = page.result?.[1] ?? [];
    if (totalCount === null) {
      totalCount = page.result?.[0]?.[0]?.totalCount ?? null;
    }

    allMachines.push(...records);

    if (records.length === 0 || records.length < PAGE_SIZE) break;
    if (totalCount !== null && allMachines.length >= totalCount) break;

    start += records.length;
  }

  if (totalCount !== null && allMachines.length !== totalCount) {
    logger.error(
      `[InsiteMachineInfo] Fetched ${allMachines.length} machine(s) but the API reported totalCount=${totalCount} — ` +
        `pagination may have stopped early (short/empty page) or the count and data disagree. Check PAGE_SIZE and the API response.`,
    );
  }

  return allMachines;
}
