// Target: app.ts
import express from "express";
import cookieParser from "cookie-parser";
import cors from "cors";

// Import routes
import userRoutes from "@users/user.routes";
import authRoutes from "@auth/auth.routes";
import workspaceRoutes from "@kernel/rbac/workSpace/workspace.routes";
import profileRoutes from "@rbac/profile/profile.routes";
import appRoutes from "@rbac/app/app.routes";
import pdfRoutes from "@pdf/pdf.routes";
import notificationRoutes from "@notifications/notification.routes";
import pincodeRoutes from "@reference-data/pincode.routes";
import masterDataRoutes from "@reference-data/masterData.routes";
import operatorRoutes from "@reference-data/operator.routes";
import importRoutes from "@import-export/import.routes";
import exportRoutes from "@import-export/export.routes";
import importExportLogRoutes from "@import-export/importExportLog.routes";
import workflowTemplateRoutes from "@workflow/workflowTemplate.routes";
import workflowRoutes from "@workflow/workflow.routes";
import "@mail/mail.queue";
import commentRoutes from "@comments/comments.routes";
import vendorOnboardRoutes from "@vendor-onboarding/vendorOnboarding.routes";
import mediClaimRoutes from "@medi-claim/mediclaim.routes";
import leadRoutes from "@leads/leads.routes";
import reportRoutes from "@modules/map/reports/report.routes";
import epcRoutes from "@map/epc.routes";
import efpRoutes from "@modules/map/epf/epf.routes";
import crfRoutes from "@modules/map/crf/crf.routes";
import guestRoutes from "@guest/guest.routes";
import bpRoutes from "@business-partner/businessPartner.routes";
import healthRouter from "@kernel/health/health.routes";
import dealerAuditRoutes from "@dealerAudit/dealerAudit.routes";
import machineStudyRoutes from "@map/reports/machineStudy.routes";
import crfShopRoutes from "@modules/map/crf/crf-shop.routes";
import cppRoutes from "@modules/cpp/cpp.routes";
import machineTelemetryDashboardRoutes from "@modules/machine-telemetry/machineTelemetryDashboard.routes";
// Was never mounted — handouts.routes.ts existed but nothing in app.ts
// registered it, so every /api/v1/handouts call 404'd at the catch-all
// below regardless of auth or RBAC.
import handoutsRoutes from "@modules/handouts/handouts.routes";
// Same situation as handouts above: the module, its service/controller and
// its routes all exist, but nothing mounted them, so every
// /api/v1/factory-audit call 404'd at the catch-all below.
import factoryAuditRoutes from "@modules/factory-audit/factoryAudit.routes";
import errorHandler from "@shared/middleware/error.middleware";
import ApiError from "@shared/utils/apiError";
import { startJobs } from "@shared/jobs/scheduler";
import { shopifyAuth } from "@kernel/auth/internalAuth.middleware";
// Moved out of crf-order.controller.ts — this callback now serves both CRF
// and Handouts, dispatched by `channel` (see shopifyTracking.controller.ts).
import { postShopifyOrderTracking } from "@modules/map/shopifyTracking.controller";

const corsOptions = {
  origin: process.env.FRONTEND_URL, // frontend URL
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
  allowedHeaders: ["Content-Type", "Authorization"],
  credentials: true, // allow cookies / auth headers
};

const publicApiCors = cors({
  origin: "https://www.brandshop.tatahitachi.co.in", // the one extra origin for this endpoint
  methods: ["GET", "POST"],
  credentials: true,
});

const app = express();

//Middlewares
app.use(cookieParser());
app.use(express.json());

// Same path as before — kept as-is for now (no THCM-side URL change);
// the handler behind it now serves both CRF and Handouts tracking
// callbacks, picked by the `channel` field in the body.
app.use(
  "/api/v1/shopify/order-tracking",
  publicApiCors,
  shopifyAuth,
  postShopifyOrderTracking,
);

app.use(cors(corsOptions));

app.use("/api", healthRouter);
app.use("/api/v1/auth", authRoutes);
app.use("/api/v1/users", userRoutes);
app.use("/api/v1/epc", epcRoutes);
app.use("/api/v1/workspaces", workspaceRoutes);
app.use("/api/v1/profile", profileRoutes);
app.use("/api/v1/master-data", masterDataRoutes);
app.use("/api/v1/work-flow", workflowTemplateRoutes);
app.use("/api/v1/soa", workflowRoutes);
app.use("/api/v1/epf", efpRoutes);
app.use("/api/v1/crf", crfRoutes);
app.use("/api/v1/comment", commentRoutes);
app.use("/api/v1/operator", operatorRoutes);
app.use("/api/v1/leads", leadRoutes);
app.use("/api/v1/pincodes", pincodeRoutes);
app.use("/api/v1/report", reportRoutes);
app.use("/api/v1/import", importRoutes);
app.use("/api/v1/export", exportRoutes);
app.use("/api/v1/import-export-logs", importExportLogRoutes);
app.use("/api/v1/notifications", notificationRoutes);
app.use("/api/v1/vendor-onboarding", vendorOnboardRoutes);
app.use("/api/v1/medi-claim", mediClaimRoutes);
app.use("/api/v1/pdf", pdfRoutes);
app.use("/api/v1/guest", guestRoutes);
app.use("/api/v1/business-partner", bpRoutes);
app.use("/api/v1/apps", appRoutes);
app.use("/api/v1/machine-studies", machineStudyRoutes);
app.use("/api/v1/crf-shop", crfShopRoutes);
app.use("/api/v1/dealer-audit", dealerAuditRoutes);
app.use("/api/v1/handouts", handoutsRoutes);
app.use("/api/v1/factory-audit", factoryAuditRoutes);
app.use("/api/v1/machine-telemetry", machineTelemetryDashboardRoutes);

app.use("/api/v1/cpp", cppRoutes);
// Scheduler
startJobs();

/* 404 */
app.use((req, res, next) => {
  next(new ApiError(404, `Route not found: ${req.originalUrl}`));
});

/* Global error handler */
app.use(errorHandler);

export default app;
