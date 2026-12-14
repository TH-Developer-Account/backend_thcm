// ─────────────────────────────────────────────────────────────────────────────
// InSite (Trimble) OAuth token management.
//
// Auth is a pre-issued Basic token (not a client_id/secret pair we encode
// ourselves) sent as-is in the Authorization header, with
// Content-Type: application/x-www-form-urlencoded and
// grant_type=client_credentials sent as a query param — confirmed against
// a working Postman request, not guessed. client_credentials grant only: Trimble's token
// response doesn't include a refresh_token, so there's no refresh variant
// to maintain here, unlike ConSite's auth (see consiteAuth.service.ts) —
// just a plain re-request on expiry.
//
// Cached in Redis (not in-process memory) so it survives worker-process
// restarts and is shared across every call in a sync run — one token
// fetch per ~hour-long expiry window, not one per page.
//
// Concurrency: a module-level in-flight promise guards against two
// concurrent callers both triggering a re-auth at once. Same reasoning as
// consiteAuth.service.ts — the machine-telemetry worker runs with
// concurrency: 1, so this is enough for what the codebase actually does
// today (KISS); revisit if a second concurrent consumer appears.
// ─────────────────────────────────────────────────────────────────────────────

import axios from "axios";
import { redis } from "@shared/config/redis";
import ApiError from "@shared/utils/apiError";

const REDIS_TOKEN_KEY = "insite:token";

// Re-authenticate this many seconds before the token's real expiry, so a
// call that's in-flight right as the token would otherwise expire still
// succeeds with the token it already has.
const EXPIRY_SAFETY_BUFFER_SECONDS = 60;

type InsiteTokenResponse = {
  access_token: string;
  token_type: string; // "Bearer" — confirmed
  expires_in: number; // seconds — confirmed 3600
};

type CachedToken = {
  accessToken: string;
  expiresAt: number; // epoch ms, already adjusted by the safety buffer
};

// ── Config ────────────────────────────────────────────────────────────────────

function readInsiteBasicAuthToken(): string {
  // Already the full "Basic <...>" string — sent verbatim, not built from
  // separate client_id/client_secret parts (confirmed: that's what was
  // issued here).
  const token = process.env.INSITE_BASIC_AUTH_TOKEN;
  if (!token) {
    throw new ApiError(500, "INSITE_BASIC_AUTH_TOKEN must be configured");
  }
  return token;
}

function readInsiteTokenUrl(): string {
  // Base token URL only — e.g. "https://id.trimble.com/oauth/token", with
  // no query string. grant_type=client_credentials is added explicitly in
  // requestNewToken below, not folded into this env var: a required query
  // param living only inside a URL string is one missing "?grant_type=..."
  // away from silently breaking auth, with no type error to catch it.
  const url = process.env.INSITE_OAUTH_TOKEN_URL;
  if (!url) {
    throw new ApiError(500, "INSITE_OAUTH_TOKEN_URL must be configured");
  }
  return url;
}

// ── Redis cache ───────────────────────────────────────────────────────────────

async function readCachedToken(): Promise<CachedToken | null> {
  const raw = await redis.get(REDIS_TOKEN_KEY);
  return raw ? (JSON.parse(raw) as CachedToken) : null;
}

async function writeCachedToken(
  response: InsiteTokenResponse,
): Promise<CachedToken> {
  const cached: CachedToken = {
    accessToken: response.access_token,
    expiresAt:
      Date.now() + (response.expires_in - EXPIRY_SAFETY_BUFFER_SECONDS) * 1000,
  };

  // TTL matches the token's real (unbuffered) lifetime, so a Redis entry
  // never outlives the credential it represents even if the safety-buffer
  // logic above is ever changed.
  await redis.set(
    REDIS_TOKEN_KEY,
    JSON.stringify(cached),
    "EX",
    response.expires_in,
  );

  return cached;
}

// ── Token endpoint call ──────────────────────────────────────────────────────

async function requestNewToken(): Promise<InsiteTokenResponse> {
  const { data } = await axios.post<InsiteTokenResponse>(
    readInsiteTokenUrl(),
    undefined,
    {
      params: { grant_type: "client_credentials" },
      headers: {
        Authorization: readInsiteBasicAuthToken(),
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
    },
  );

  return data;
}

// ── Public API ───────────────────────────────────────────────────────────────

// In-flight guard shared across concurrent callers within this process —
// see module header for why this (and not a Redis lock) is enough today.
let inFlightTokenFetch: Promise<CachedToken> | null = null;

// Returns a valid InSite access token, transparently re-authenticating as
// needed. Safe to call before every outbound InSite request — in the
// common case this is just a Redis GET, not a network round-trip.
export async function getInsiteAccessToken(): Promise<string> {
  const cached = await readCachedToken();
  if (cached && cached.expiresAt > Date.now()) {
    return cached.accessToken;
  }

  if (inFlightTokenFetch) {
    return (await inFlightTokenFetch).accessToken;
  }

  inFlightTokenFetch = (async () => {
    try {
      const response = await requestNewToken();
      return await writeCachedToken(response);
    } finally {
      inFlightTokenFetch = null;
    }
  })();

  return (await inFlightTokenFetch).accessToken;
}
