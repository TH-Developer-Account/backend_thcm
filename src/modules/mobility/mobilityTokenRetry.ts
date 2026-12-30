// modules/mobility/mobilityTokenRetry.ts
//
// Ported from helper/utils/token-retry.js — wraps any async Mobility API
// call with automatic token refresh on 401/403, same flow as the app it
// came from:
//  1. Fetch token from Redis cache (getToken)  -> no login call on a hit
//  2. Call the wrapped function with that token
//  3. On 401/403 -> evict + force a fresh login, retry once
//  4. Any second failure propagates to the caller
//
// Usage:
//   const data = await withTokenRetry((token) => fetchSomething(id, token));

import { AxiosError } from "axios";
import logger from "@shared/utils/logger";
import { getToken, forceRefreshToken } from "./mobilityTokenCache.service";

export async function withTokenRetry<T>(
  fn: (token: string) => Promise<T>,
): Promise<T> {
  const token = await getToken(); // served from Redis when valid

  try {
    return await fn(token);
  } catch (error) {
    const status = (error as AxiosError)?.response?.status;

    if (status === 401 || status === 403) {
      logger.warn(
        `[MobilityAuth] Token rejected by API (status=${status}) — forcing refresh`,
      );

      const freshToken = await forceRefreshToken(); // evict + re-login
      return await fn(freshToken); // second failure propagates to caller
    }

    throw error;
  }
}
