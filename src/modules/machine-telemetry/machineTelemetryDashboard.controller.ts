// modules/machine-telemetry/machineTelemetryDashboard.controller.ts
//
// Thin HTTP layer: parse query params (machineTelemetryDashboard.validation),
// call the read service (machineTelemetryDashboard.service), shape the
// response. Same envelope convention as report.controller.ts/
// getReportFormConfig: { success: true, data }.

import { Request, Response, NextFunction } from "express";
import {
  getFleetLocations,
  getFleetMachineList,
  getFleetModelOptions,
  getFleetCustomerOptions,
  getUtilizationTrends,
  getDataHealth,
  getMachineDirectory,
  getMachineDetail,
  getBusinessPartnerAnalytics,
} from "./machineTelemetryDashboard.service";
import {
  parseFleetLocationsQuery,
  parseUtilizationQuery,
  parseDataHealthQuery,
  parseMachineDirectoryQuery,
  parseBusinessPartnerAnalyticsQuery,
} from "./utils/machineTelemetryDashboard.validation";

export const getFleetLocationsHandler = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const filters = parseFleetLocationsQuery(req.query);
    const data = await getFleetLocations(filters);
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};

export const getFleetMachineListHandler = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const data = await getFleetMachineList();
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};

export const getFleetModelOptionsHandler = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const data = await getFleetModelOptions();
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};

export const getFleetCustomerOptionsHandler = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const data = await getFleetCustomerOptions();
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};

export const getUtilizationTrendsHandler = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const filters = parseUtilizationQuery(req.query);
    const data = await getUtilizationTrends(filters);
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};

export const getDataHealthHandler = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { staleThresholdDays } = parseDataHealthQuery(req.query);
    const data = await getDataHealth(new Date(), staleThresholdDays);
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};

export const getMachineDirectoryHandler = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const filters = parseMachineDirectoryQuery(req.query);
    const data = await getMachineDirectory(filters);
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};

export const getMachineDetailHandler = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    // req.params values type as string | string[] (repeated-segment routes
    // support array params) even though a single :machineSerialNumber
    // segment only ever yields one — same cast dealerAudit.controller.ts's
    // idParam helper uses for the same situation.
    const machineSerialNumber = req.params.machineSerialNumber as string;
    const data = await getMachineDetail(machineSerialNumber);
    if (!data) {
      res.status(404).json({ success: false, message: "Machine not found" });
      return;
    }
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};

export const getBusinessPartnerAnalyticsHandler = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    // Same req.params cast as getMachineDetailHandler's machineSerialNumber
    // above, for the same reason — a single :businessPartnerId segment
    // only ever yields one string, but Express types it as string | string[].
    const businessPartnerId = req.params.businessPartnerId as string;
    const { dateFrom, dateTo } = parseBusinessPartnerAnalyticsQuery(req.query);
    const data = await getBusinessPartnerAnalytics(
      businessPartnerId,
      dateFrom,
      dateTo,
    );
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
};
