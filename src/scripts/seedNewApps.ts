// Adds the CPP and Dealer Audit apps. Create-only: existing rows are never changed.
//
// Preview: npx tsx --env-file=.env.production src/scripts/seedNewApps.ts
// Apply:   npx tsx --env-file=.env.production src/scripts/seedNewApps.ts --apply

import { prisma } from "../shared/config/prisma";

const ACTIONS = ["read", "write"] as const;

type SeedApp = {
	key: string;
	name: string;
	modules: { key: string; name: string }[];
	/** Each listed module gets read + write. */
	profiles: { name: string; description: string; modules: string[] }[];
};

const APPS: SeedApp[] = [
	{
		key: "CPP",
		name: "Contract Price Procurement",
		modules: [
			{ key: "CPP_REQUEST", name: "CPP Requests" },
			{ key: "CPP_APPROVAL_MATRIX", name: "CPP Approval Matrix" },
		],
		profiles: [
			{
				name: "CPP Admin",
				description: "Admin access to every module in this app.",
				modules: ["CPP_REQUEST", "CPP_APPROVAL_MATRIX"],
			},
			{
				name: "CPP User",
				description:
					"Read and write access in this app.\n(proposers, approvers, checkers, recommenders)",
				modules: ["CPP_REQUEST"],
			},
		],
	},
	{
		key: "DEALER_AUDIT",
		name: "Dealer Audit",
		modules: [
			{ key: "DEALER_AUDIT_ADMIN", name: "Dealer Audit Admin" },
			{ key: "DEALER_AUDIT_REVIEW", name: "Dealer Audit Review" },
			{ key: "DEALER_AUDIT_DEALER", name: "Dealer Audit Dealer" },
		],
		profiles: [], // pending: names and permissions from local
	},
];

const ROLLBACK = new Error("PREVIEW_ROLLBACK");

/** Host and database name only, never the user or password. */
function describeDatabase() {
	try {
		const url = new URL(process.env.DATABASE_URL ?? "");
		return `${url.host}${url.pathname}`;
	} catch {
		throw new Error("DATABASE_URL not readable. Check the --env-file path.");
	}
}

async function main() {
	const apply = process.argv.includes("--apply");
	console.log(`Database: ${describeDatabase()}`);
	console.log(apply ? "Mode: APPLY" : "Mode: PREVIEW (nothing will be saved)");

	const workspaces = await prisma.workspace.findMany({ select: { id: true } });
	if (workspaces.length !== 1) {
		throw new Error(
			`Expected exactly one workspace, found ${workspaces.length}.`,
		);
	}
	const workspaceId = workspaces[0].id;

	// One transaction: all or nothing. Preview runs the same steps, then rolls back.
	await prisma.$transaction(
		async (tx) => {
			for (const seed of APPS) {
				let app = await tx.app.findUnique({ where: { key: seed.key } });
				console.log(`\n${app ? "exists " : "CREATE "} app ${seed.key}`);
				app ??= await tx.app.create({
					data: { key: seed.key, name: seed.name },
				});

				const moduleIds = new Map<string, string>();
				for (const m of seed.modules) {
					let row = await tx.module.findUnique({
						where: { appId_key: { appId: app.id, key: m.key } },
					});
					console.log(
						`${row ? "exists " : "CREATE "} module ${m.key} "${row?.name ?? m.name}"`,
					);
					row ??= await tx.module.create({
						data: { appId: app.id, key: m.key, name: m.name },
					});
					moduleIds.set(m.key, row.id);
				}

				const link = await tx.workspaceApp.findUnique({
					where: { workspaceId_appId: { workspaceId, appId: app.id } },
				});
				console.log(
					link
						? `exists  workspace access (enabled: ${link.enabled})`
						: "CREATE  workspace access",
				);
				if (!link) {
					await tx.workspaceApp.create({
						data: { workspaceId, appId: app.id, enabled: true },
					});
				}

				for (const p of seed.profiles) {
					const existing = await tx.profile.findUnique({
						where: {
							workspaceId_appId_name: {
								workspaceId,
								appId: app.id,
								name: p.name,
							},
						},
					});
					if (existing) {
						console.log(`exists  profile ${p.name} (left unchanged)`);
						continue;
					}

					const profile = await tx.profile.create({
						data: {
							workspaceId,
							appId: app.id,
							name: p.name,
							description: p.description,
						},
					});
					const permissions = p.modules.flatMap((key) => {
						const moduleId = moduleIds.get(key);
						if (!moduleId)
							throw new Error(`Unknown module ${key} in ${p.name}.`);
						return ACTIONS.map((action) => ({
							profileId: profile.id,
							moduleId,
							action,
						}));
					});
					await tx.profilePermission.createMany({ data: permissions });
					console.log(
						`CREATE  profile ${p.name}: ${p.modules.join(", ")} (read, write)`,
					);
				}
			}

			if (!apply) throw ROLLBACK;
		},
		{ timeout: 60_000 },
	);

	console.log("\nDone.");
}

main()
	.catch((err) => {
		if (err === ROLLBACK) {
			console.log("\nPreview complete. Add --apply to save.");
			return;
		}
		console.error(err);
		process.exitCode = 1;
	})
	.finally(() => prisma.$disconnect());
