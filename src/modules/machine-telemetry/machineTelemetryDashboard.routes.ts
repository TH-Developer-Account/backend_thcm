// modules/machine-telemetry/machineTelemetryDashboard.routes.ts
//
// Mount in app.ts the same way crf.routes.ts / handouts.routes.ts are:
//   app.use("/api/v1/machine-telemetry", machineTelemetryDashboardRoutes);
//
// NOTE — deliberately NOT following the authorize(appKey, moduleKey, action)
// RBAC pattern every other route file here uses (handouts.routes.ts,
// factoryAudit.routes.ts, crf.routes.ts). There's no existing app/module key
// for machine telemetry to reuse, and inventing one wasn't part of what we
// discussed — flag this before shipping if these dashboards need narrower
// access than "any authenticated MAP user."

import { Router } from "express";
import asyncHandler from "@shared/middleware/async.middleware";
import { firstAuthRequestPerDay } from "@shared/middleware/dailyActiveUsers.middleware";
import { requireAuth } from "@auth/auth.middleware";
import {
  getFleetLocationsHandler,
  getFleetMachineListHandler,
  getFleetModelOptionsHandler,
  getFleetCustomerOptionsHandler,
  getUtilizationTrendsHandler,
  getDataHealthHandler,
  getMachineDirectoryHandler,
  getMachineDetailHandler,
  getBusinessPartnerMachineAnalyticsHandler,
  getBusinessPartnerActivityAnalyticsHandler,
} from "./machineTelemetryDashboard.controller";

const router = Router();

router.use(requireAuth); // sets req.user
router.use(firstAuthRequestPerDay);

router.get("/fleet/locations", asyncHandler(getFleetLocationsHandler));
router.get("/fleet/machines", asyncHandler(getFleetMachineListHandler));
router.get("/fleet/models", asyncHandler(getFleetModelOptionsHandler));
router.get("/fleet/customers", asyncHandler(getFleetCustomerOptionsHandler));
router.get("/utilization", asyncHandler(getUtilizationTrendsHandler));
router.get("/health", asyncHandler(getDataHealthHandler));
router.get("/health/machines", asyncHandler(getMachineDirectoryHandler));
router.get(
  "/machines/:machineSerialNumber",
  asyncHandler(getMachineDetailHandler),
);
// Two independent routes replacing the old single combined
// "/business-partner/:businessPartnerId/analytics" — see
// machineTelemetryDashboard.service.ts section 5's header comment for why
// the BP Analytics page now reads from two endpoints instead of one.
router.get(
  "/business-partner/:businessPartnerId/analytics/machines",
  asyncHandler(getBusinessPartnerMachineAnalyticsHandler),
);
router.get(
  "/business-partner/:businessPartnerId/analytics/activities",
  asyncHandler(getBusinessPartnerActivityAnalyticsHandler),
);

export default router;
