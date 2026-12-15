// scripts/seedFactoryAuditApp.ts
//
// Idempotent setup for Factory Audit's RBAC rows. Factory Audit's routes
// call authorize(FACTORY_AUDIT_APP_KEY, <module>, action) (see
// modules/factory-audit/factoryAudit.routes.ts), but that App + its three
// Modules don't exist in any environment yet — every request 403s until
// they're created.
//
// Reuses upsertAppsAndModules (exported from workspace.controller.ts —
// requires the one-line change noted below) instead of re-implementing its
// three upsert calls: that's the exact same logic setupWorkspace/
// updateWorkspace already run per-workspace through the admin API, so this
// keeps exactly one place that knows how to create an App + its Modules
// and enable them for a workspace. Safe to re-run: every write is an upsert.
//
// Usage: npx ts-node scripts/seedFactoryAuditApp.ts
import { prisma } from "../shared/config/prisma";
import { upsertAppsAndModules } from "../kernel/rbac/workSpace/workspace.controller";

const FACTORY_AUDIT_APP = {
  key: "FACTORY_AUDIT",
  name: "Factory Audit",
  modules: [
    { key: "FACTORY_AUDIT_ADMIN", name: "Factory Audit - Admin" },
    { key: "FACTORY_AUDIT_AUDITOR", name: "Factory Audit - Auditor" },
    { key: "FACTORY_AUDIT_REVIEW", name: "Factory Audit - Review" },
  ],
};

async function seedFactoryAuditApp(): Promise<void> {
  const workspaces = await prisma.workspace.findMany({ select: { id: true } });

  if (!workspaces.length) {
    console.warn(
      "No workspaces exist yet — nothing to seed. Run this again after the first workspace is created.",
    );
    return;
  }

  // Enables Factory Audit for every existing workspace — the same effect as
  // an admin ticking it on via the "manage apps" screen, for all of them at
  // once, so no workspace is left unable to see Factory Audit after this runs.
  for (const { id: workspaceId } of workspaces) {
    await prisma.$transaction((tx) =>
      upsertAppsAndModules(tx, workspaceId, [FACTORY_AUDIT_APP]),
    );
  }

  console.log(
    `Factory Audit app seeded for ${workspaces.length} workspace(s).`,
  );
}

seedFactoryAuditApp()
  .catch((error) => {
    console.error("Factory Audit seed failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
