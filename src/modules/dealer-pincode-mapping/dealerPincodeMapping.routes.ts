// dealerPincodeMapping.routes.ts
//
// Mount in app.ts: app.use("/api/v1/dealer-pincode-mapping", dealerPincodeMappingRoutes)
//
// Only the resolve route remains — the import endpoints were removed along
// with the queue/worker (see scripts/importDealerPincodeMapping.ts).
//
// NOTE: `authorize("ADMIN", "DEALER_PINCODE_MAPPING", "read")` below uses a
// placeholder app/module key — swap these two strings for whatever
// app+module key your admin screens should gate this behind (see
// crf-shop.routes.ts or notification.routes.ts for how other modules wire
// `authorize`).
import { Router } from "express";
import asyncHandler from "@shared/middleware/async.middleware";
import { requireAuth, authorize } from "@auth/auth.middleware";
import { resolveDealerForPincodeHandler } from "./dealerPincodeMapping.controller";

const router = Router();

router.use(requireAuth);

router.get(
  "/resolve",
  authorize("ADMIN", "DEALER_PINCODE_MAPPING", "read"),
  asyncHandler(resolveDealerForPincodeHandler),
);

export default router;
