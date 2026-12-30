// modules/mobility/mobilityActivities.service.ts
//
// GetActivities — the one Mobility endpoint this feature needs (see the
// Activity API doc: GET /api/Activity/GetActivities, filtered by a
// creation-date range + BPCode, paginated). Kept separate from
// mobilityTokenCache/mobilityTokenRetry (auth concerns) and from
// businessPartnerDashboard.service.ts (which decides WHICH BPCode to use
// and shapes the result for the frontend) — this file only knows how to
// call the endpoint itself and what it returns.

import axios from "axios";
import ApiError from "@shared/utils/apiError";
import { withTokenRetry } from "./mobilityTokenRetry";

// Trimmed to the fields the sample response documents — same "don't type
// what we don't use" convention as consiteMachineInfo.service.ts /
// insiteMachineInfo.service.ts.
export type MobilityActivity = {
  activityId: number;
  activityTypeName: string;
  activityStatusName: string;
  plannedDateTime: string;
  opportunityMCode: string;
  accountMcode: string;
  accountName: string;
  accountPhoneNumber: string;
  contactMcode: string;
  contactNo: string;
  contactName: string;
  remarks: string;
  createdOn: string;
  updatedOn: string;
  assignedUserName: string;
  closingDateTime: string;
};

export type MobilityActivitiesResponse = {
  data: MobilityActivity[];
  totalCount: number;
  success: boolean;
  message: string;
};

export type GetActivitiesOptions = {
  fromDate: string; // yyyy-MM-dd
  toDate: string; // yyyy-MM-dd
  pageNumber: number;
  pageSize: number;
};

function readMobilityBaseUrl(): string {
  const url = process.env.MOBILITY_BASE_URL;
  if (!url) {
    throw new ApiError(500, "MOBILITY_BASE_URL must be configured");
  }
  return url;
}

export async function fetchActivitiesForBPCode(
  bpCode: string,
  options: GetActivitiesOptions,
): Promise<MobilityActivitiesResponse> {
  return withTokenRetry(async (token) => {
    const { data } = await axios.get<MobilityActivitiesResponse>(
      `${readMobilityBaseUrl()}/api/Activity/GetActivities`,
      {
        params: {
          CreatedOnFromDate: options.fromDate,
          CreatedOnToDate: options.toDate,
          // BPCode: bpCode,
          BPCode: "95902",
          PageNumber: options.pageNumber,
          PageSize: options.pageSize,
        },
        headers: {
          accept: "application/json",
          Authorization: `Bearer ${token}`,
        },
      },
    );
    return data;
  });
}
