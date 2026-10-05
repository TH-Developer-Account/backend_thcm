import { Router } from "express";
import asyncHandler from "@shared/middleware/async.middleware";
import { firstAuthRequestPerDay } from "@shared/middleware/dailyActiveUsers.middleware";
import { requireAuth } from "@auth/auth.middleware";

import {
  createAccessRequest,
  listAccessRequests,
  getAccessRequestById,
} from "./access-request.controller";

const router = Router();

// Every access-request endpoint requires an authenticated staff user —
// unlike vendor onboarding / medical claims, there is no public/guest-token
// phase here, so there's nothing to mount ahead of requireAuth.
router.use(requireAuth);
router.use(firstAuthRequestPerDay);

router.post("/", asyncHandler(createAccessRequest));
router.get("/", asyncHandler(listAccessRequests));
router.get("/:id", asyncHandler(getAccessRequestById));

export default router;
