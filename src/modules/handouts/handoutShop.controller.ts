import { Request, Response, NextFunction } from "express";

import ApiError from "@shared/utils/apiError";
import { prisma } from "@shared/config/prisma";
import { thcmShopClient } from "@modules/map/crf/shopify";
import type {
  ThcmListStockOrder,
  ThcmListStockSort,
  ThcmStockRow,
} from "@modules/map/crf/shopify";
import type { Actor } from "./handoutsAccess.helper";
import { resolveHandoutAllowedTags } from "./handoutShopTags.helper";

/**
 * modules/handouts/handoutShop.controller.ts
 *
 * Read-only Handouts catalog browsing — same shape of endpoint as
 * crf-shop.controller.ts's getCrfShopCatalog, with one deliberate
 * difference: which products are visible is decided here, server-side,
 * from the requester's own User.division (see resolveHandoutAllowedTags),
 * and is never something the client can influence — there is no `tag`
 * query param read anywhere in this file.
 *
 * THCM's Get Stock only accepts one `tag` filter per call (no OR across
 * tags — see ThcmListStockOptions in thcmShop.ts), so a requester whose
 * division needs the union of several Handout_* tags can't be served by a
 * single upstream call with a tag filter. Instead this walks upstream pages
 * with no tag filter at all, keeps only rows whose own `tags` intersect the
 * requester's allowed set, and re-paginates that filtered set with its own
 * opaque cursor — THCM's own cursor/total describe the *unfiltered*
 * catalog and stop meaning anything once rows have been dropped.
 *
 * Deliberately simple (KISS) for a catalog this size: re-fetches and
 * re-filters from THCM on every call rather than caching. If the upstream
 * catalog ever grows large enough for this to be slow, add a short-TTL
 * in-process cache keyed by the allowed-tag set — not needed yet.
 */

const MAX_PAGE_SIZE = 100; // mirrors THCM Get Stock's own page cap
const DEFAULT_PAGE_SIZE = 20;
// Safety bound on how many upstream pages we'll walk looking for matching
// rows — prevents an unbounded loop if the catalog is large and mostly
// non-matching tags. 100 rows/page × 20 pages = 2000 upstream rows.
const MAX_UPSTREAM_PAGES = 20;

const SORT_VALUES: ThcmListStockSort[] = [
  "relevance",
  "title",
  "price",
  "stock",
  "newest",
];
const ORDER_VALUES: ThcmListStockOrder[] = ["asc", "desc"];

const parseOptionalString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const parseOptionalNumber = (value: unknown): number | undefined => {
  if (value === undefined || value === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

const parseOptionalBoolean = (value: unknown): boolean | undefined => {
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
};

const parseSort = (value: unknown): ThcmListStockSort | undefined =>
  SORT_VALUES.includes(value as ThcmListStockSort)
    ? (value as ThcmListStockSort)
    : undefined;

const parseOrder = (value: unknown): ThcmListStockOrder | undefined =>
  ORDER_VALUES.includes(value as ThcmListStockOrder)
    ? (value as ThcmListStockOrder)
    : undefined;

// Same local-actor-extraction convention handouts.controller.ts uses
// (requireActor reading req.user) — the Actor type itself is imported
// rather than redeclared, since handoutsAccess.helper.ts already exports
// the single source of truth for it.
const requireActor = (req: Request): Actor => {
  const actor = req.user as Actor | undefined;
  if (!actor?.id) throw new ApiError(401, "Unauthorized");
  return actor;
};

// Our own re-pagination cursor over the filtered row set — distinct from
// THCM's upstream cursor, which describes a position in the *unfiltered*
// catalog and can't mean anything once rows have been dropped. Opaque to
// the client, same convention THCM's own cursors follow (thcmShop.ts:
// "never build or edit them").
type HandoutShopCursor = { skip: number };

const encodeCursor = (cursor: HandoutShopCursor): string =>
  Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");

const decodeCursor = (value: string | undefined): HandoutShopCursor => {
  if (!value) return { skip: 0 };
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    const skip = Number(parsed?.skip);
    return { skip: Number.isFinite(skip) && skip >= 0 ? skip : 0 };
  } catch {
    throw new ApiError(400, "Invalid pagination cursor");
  }
};

type UpstreamFilters = {
  q?: string;
  category?: string;
  vendor?: string;
  color?: string;
  size?: string;
  minPrice?: number;
  maxPrice?: number;
  inStock?: boolean;
  sort?: ThcmListStockSort;
  order?: ThcmListStockOrder;
  fresh?: boolean;
};

// Fetches upstream pages (no tag filter — THCM can't OR-match our allowed
// set) until either MAX_UPSTREAM_PAGES is hit or THCM has no more pages,
// keeping only rows tagged with one of allowedTags. Returns every matching
// row found in that walk; the caller slices out the page it actually wants.
async function fetchAllowedRows(
  allowedTags: Set<string>,
  upstreamFilters: UpstreamFilters,
): Promise<ThcmStockRow[]> {
  const matched: ThcmStockRow[] = [];
  let after: string | undefined;

  for (let page = 0; page < MAX_UPSTREAM_PAGES; page++) {
    const { rows, pageInfo } = await thcmShopClient.listStock({
      ...upstreamFilters,
      limit: MAX_PAGE_SIZE,
      after,
    });

    for (const row of rows) {
      if (row.tags.some((tag) => allowedTags.has(tag))) {
        matched.push(row);
      }
    }

    if (!pageInfo.hasNextPage || !pageInfo.nextCursor) break;
    after = pageInfo.nextCursor;
  }

  return matched;
}

// GET /handouts/catalog
// Query: limit?, after?, q?, category?, vendor?, color?, size?, minPrice?,
//        maxPrice?, inStock?, sort?, order?, fresh?
//
// Deliberately no `tag` query param — which tags a requester may see comes
// only from their own Division, resolved below, never from the request.
export const getHandoutShopCatalog = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const actor = requireActor(req);

    const user = await prisma.user.findUnique({
      where: { id: actor.id },
      select: { division: { select: { name: true } } },
    });
    const allowedTags = new Set(
      resolveHandoutAllowedTags(user?.division?.name ?? null),
    );

    const limit = Math.min(
      MAX_PAGE_SIZE,
      Math.max(
        1,
        Number(req.query.limit ?? DEFAULT_PAGE_SIZE) || DEFAULT_PAGE_SIZE,
      ),
    );
    const { skip } = decodeCursor(parseOptionalString(req.query.after));

    const matched = await fetchAllowedRows(allowedTags, {
      q: parseOptionalString(req.query.q),
      category: parseOptionalString(req.query.category),
      vendor: parseOptionalString(req.query.vendor),
      color: parseOptionalString(req.query.color),
      size: parseOptionalString(req.query.size),
      minPrice: parseOptionalNumber(req.query.minPrice),
      maxPrice: parseOptionalNumber(req.query.maxPrice),
      inStock: parseOptionalBoolean(req.query.inStock),
      sort: parseSort(req.query.sort),
      order: parseOrder(req.query.order),
      fresh: req.query.fresh === "true",
    });

    const pageRows = matched.slice(skip, skip + limit);
    const hasNextPage = skip + limit < matched.length;

    res.status(200).json({
      success: true,
      data: pageRows,
      pageInfo: {
        limit,
        offset: skip,
        total: matched.length,
        hasNextPage,
        hasPreviousPage: skip > 0,
        nextCursor: hasNextPage ? encodeCursor({ skip: skip + limit }) : null,
        previousCursor:
          skip > 0 ? encodeCursor({ skip: Math.max(0, skip - limit) }) : null,
      },
    });
  } catch (error) {
    next(error);
  }
};
