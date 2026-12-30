// modules/mobility/mobilityTokenCache.service.ts
//
// Redis-backed token cache for the Mobility (Sales Activity) API — ported
// from an existing app (helper/utils/token-cache.js) where this exact
// login+cache+evict flow is already proven in production. Adapted to this
// codebase's conventions: @shared/config/redis instead of a bespoke client,
// @shared/utils/logger, ApiError for config problems, and plain axios for
// the login call (same as consiteAuth.service.ts/insiteAuth.service.ts use
// for their own login calls — no separate http-client wrapper in this repo).
//
// Strategy (unchanged from the original):
//  - getToken()          -> return cached token if present, else login and cache it
//  - forceRefreshToken() -> delete the cached key, login, and re-cache
//  - TTL is MOBILITY_TOKEN_TTL_SECONDS (default 1200s = 20 min), set to
//    expire a little before the real token does — same reasoning as the
//    original file's comment.
//
// NOTE (flagged, not silently changed): unlike this codebase's own
// consiteAuth.service.ts, there is no in-flight-request guard here, so two
// concurrent cache-misses could both call loginAndGetToken() at once. The
// ported file didn't have one either. If that becomes a real problem here,
// add a module-level in-flight promise the way consiteAuth.service.ts does.

import axios from "axios";
import { redis } from "@shared/config/redis";
import logger from "@shared/utils/logger";
import ApiError from "@shared/utils/apiError";

const REDIS_KEY = "mobility-bp-activites:access_token";
const TOKEN_TTL_SECONDS = Number(
  process.env.MOBILITY_TOKEN_TTL_SECONDS ?? 1200,
);

type MobilityConfig = {
  baseUrl: string;
  username: string;
  password: string;
};

function readMobilityConfig(): MobilityConfig {
  const baseUrl = process.env.MOBILITY_BASE_URL;
  const username = process.env.MOBILITY_USERNAME;
  const password = process.env.MOBILITY_PASSWORD;

  if (!baseUrl || !username || !password) {
    throw new ApiError(
      500,
      "MOBILITY_BASE_URL, MOBILITY_USERNAME and MOBILITY_PASSWORD must be configured",
    );
  }
  return { baseUrl, username, password };
}

async function loginAndGetToken(): Promise<string> {
  const { baseUrl, username, password } = readMobilityConfig();

  let token: string | undefined;
  try {
    const { data } = await axios.post(`${baseUrl}/api/User/Login`, {
      username,
      password,
    });
    token = data?.idToken;
  } catch (error) {
    logger.error(
      `[MobilityAuth] Login request failed: ${
        error instanceof Error ? error.message : error
      }`,
    );
    throw new ApiError(502, "Error while logging into Mobility");
  }

  if (!token) {
    throw new ApiError(502, "Mobility login succeeded but returned no token");
  }
  return token;
}

async function loginAndCache(): Promise<string> {
  const token = await loginAndGetToken();

  // NX: only set if the key isn't already there — mirrors the ported file
  // exactly. If a concurrent caller already cached a token first, this SET
  // is simply a no-op; both callers still return a valid token (each holds
  // the one it fetched), even though only one of the two tokens ends up
  // cached. See the header note above re: no in-flight guard.
  // ioredis's `set` overloads enumerate the SET command's flags in
  // Redis's own declared order — [EX|PX|...] before [NX|XX] — so the
  // expiry clause has to come first here, not "NX" then "EX" (that order
  // doesn't match any generated overload and fails to type-check).
  await redis.set(REDIS_KEY, token, "EX", TOKEN_TTL_SECONDS, "NX");
  logger.info(`[MobilityAuth] Token cached (ttl=${TOKEN_TTL_SECONDS}s)`);
  return token;
}

export async function getToken(): Promise<string> {
  const cached = await redis.get(REDIS_KEY);
  if (cached) {
    logger.debug("[MobilityAuth] Token served from cache");
    return cached;
  }

  logger.info("[MobilityAuth] Token cache miss — logging in");
  return loginAndCache();
}

export async function forceRefreshToken(): Promise<string> {
  await redis.del(REDIS_KEY);
  logger.warn("[MobilityAuth] Token evicted from cache — refreshing");
  return loginAndCache();
}
