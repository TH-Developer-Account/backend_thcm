export const APP_KEY = "ACCESS_REQUEST";

export const ACCESS_REQUEST_CATEGORIES = ["ERP", "NON_ERP", "IMAC"] as const;
export type AccessRequestCategory = (typeof ACCESS_REQUEST_CATEGORIES)[number];

export const EMPLOYEE_TYPES = ["EMPLOYEE", "NON_EMPLOYEE"] as const;
export type EmployeeType = (typeof EMPLOYEE_TYPES)[number];

// Department -> approver userId. One dynamic stage in the (future) workflow
// template resolves its approver from this map; every other stage keeps a
// fixed approver like any other WorkflowTemplate. Plain code constant per
// product decision — a department's approver changes rarely enough that a
// deploy to update this is acceptable, and it avoids a master table for a
// single lookup.
//
// Fill in real userIds before wiring this into workflow assignment —
// placeholders below are NOT valid User ids.
export const DEPARTMENT_APPROVER_MAP: Record<string, string> = {
  IT: "REPLACE_WITH_IT_APPROVER_USER_ID",
  HR: "REPLACE_WITH_HR_APPROVER_USER_ID",
  FINANCE: "REPLACE_WITH_FINANCE_APPROVER_USER_ID",
};
