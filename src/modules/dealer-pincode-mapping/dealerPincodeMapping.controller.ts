// dealerPincodeMapping.controller.ts
//
// Only one endpoint remains here: the general-purpose pincode → dealer
// lookup. The one-time workbook load is now scripts/importDealerPincodeMapping.ts
// (plain CLI, no HTTP), so the enqueue/status/error-file handlers that used
// to live here were removed along with the queue they depended on — nothing
// else in the codebase called them.
//
// Endpoint:
//   GET /dealer-pincode-mapping/resolve?pincode= → exact-match / district-
//   fallback / unresolved dealer lookup for a given pincode.
import { Request, Response, NextFunction } from "express";
import ApiError from "@shared/utils/apiError";
import { resolveDealerForPincode } from "./dealerResolver.service";

export const resolveDealerForPincodeHandler = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const pincode =
      typeof req.query.pincode === "string" ? req.query.pincode.trim() : "";
    if (!pincode) {
      throw new ApiError(400, "pincode query parameter is required");
    }

    const resolved = await resolveDealerForPincode(pincode);
    res.status(200).json({ success: true, pincode, ...resolved });
  } catch (error) {
    next(error);
  }
};
