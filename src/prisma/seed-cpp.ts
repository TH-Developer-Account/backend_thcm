// seed-cpp.ts — adds the CPP app to an existing database.
// Safe to run more than once. It only creates what is missing and deletes nothing.
// Keep it in the same folder as the main seed file.
import { prisma } from "@shared/config/prisma";
import { SAMPLE_PROFILE_TEMPLATES } from "./constants";

const CPP_APP = { key: "CPP", name: "Contract Price Procurement" };

const CPP_MODULES = [
	{ key: "CPP_REQUEST", name: "CPP Requests" },
	{ key: "CPP_APPROVAL_MATRIX", name: "CPP Approval Matrix" },
];

async function main() {
	// 1. App
	const app =
		(await prisma.app.findFirst({ where: { key: CPP_APP.key } })) ??
		(await prisma.app.create({ data: CPP_APP }));

	// 2. Modules
	const moduleIds: string[] = [];
	for (const item of CPP_MODULES) {
		const existing = await prisma.module.findFirst({
			where: { key: item.key, appId: app.id },
		});
		const row =
			existing ??
			(await prisma.module.create({ data: { ...item, appId: app.id } }));
		moduleIds.push(row.id);
	}

	const workspaces = await prisma.workspace.findMany();
	if (workspaces.length === 0)
		throw new Error("No workspace found. Check DATABASE_URL.");

	for (const workspace of workspaces) {
		const link = { workspaceId: workspace.id, appId: app.id };

		// 3. Enable the app in the workspace
		if (!(await prisma.workspaceApp.findFirst({ where: link })))
			await prisma.workspaceApp.create({ data: link });

		// 4. Viewer / Editor profiles
		for (const template of SAMPLE_PROFILE_TEMPLATES) {
			const found = await prisma.profile.findFirst({
				where: { ...link, name: template.name },
			});
			if (found) continue;

			// One transaction, so a profile is never left without permissions.
			await prisma.$transaction(async (tx) => {
				const profile = await tx.profile.create({
					data: {
						...link,
						name: template.name,
						description: template.description,
					},
				});
				await tx.profilePermission.createMany({
					data: moduleIds.flatMap((moduleId) =>
						template.actions.map((action) => ({
							profileId: profile.id,
							moduleId,
							action,
						})),
					),
				});
			});
		}
	}

	console.log("✅ CPP app, modules, workspace link and profiles are ready");
}

main()
	.catch((error) => {
		console.error(error);
		process.exitCode = 1;
	})
	.finally(() => prisma.$disconnect());
