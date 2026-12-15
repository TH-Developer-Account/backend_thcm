// Medical Reimbursement: adds the retiree-enrollment module and three profiles
// (Medical HR, Medical Approver, Medical TCS). Create-only: existing rows are
// never changed, so it is safe to run more than once.
//
// Preview: npx tsx --env-file=.env.production src/scripts/seedMedicalProfiles.ts
// Apply:   npx tsx --env-file=.env.production src/scripts/seedMedicalProfiles.ts --apply
//
// The retiree list (add / import / edit / initiate) moved to its own module,
// MEDICAL_CLAIM_ENROLLMENT, so approvers and TCS reviewers can review claims
// without being able to edit the list. Anyone who already had access to the
// medical app keeps their list access: every existing profile of this app that
// has an action on MEDICAL_CLAIM_INITIATION gets the same actions on the new
// module.

import { prisma } from "../shared/config/prisma";

const APP_KEY = "MEDICAL_CLAIM";
const CLAIMS = "MEDICAL_CLAIM_INITIATION";
const ENROLLMENT = "MEDICAL_CLAIM_ENROLLMENT";

type Action = "read" | "write";

const NEW_MODULES = [{ key: ENROLLMENT, name: "Medical Retiree Enrollment" }];

const PROFILES: {
	name: string;
	description: string;
	grants: Record<string, Action[]>;
}[] = [
	{
		name: "Medical HR",
		description:
			"Maintains the retiree list (add, import, edit) and starts claims. Can also open and follow claims.",
		grants: { [ENROLLMENT]: ["read", "write"], [CLAIMS]: ["read", "write"] },
	},
	{
		name: "Medical Approver",
		description:
			"Reviews and approves claims in the workflow. No access to the retiree list.",
		grants: { [CLAIMS]: ["read", "write"] },
	},
	{
		name: "Medical TCS",
		description:
			"External checker (TCS): reviews and approves line items on claims sent to them. No access to the retiree list.",
		grants: { [CLAIMS]: ["read", "write"] },
	},
];

const ROLLBACK = new Error("PREVIEW_ROLLBACK");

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
		throw new Error(`Expected exactly one workspace, found ${workspaces.length}.`);
	}
	const workspaceId = workspaces[0].id;

	await prisma.$transaction(
		async (tx) => {
			const app = await tx.app.findUnique({ where: { key: APP_KEY } });
			if (!app) throw new Error(`App ${APP_KEY} not found.`);

			const moduleIds = new Map<string, string>();
			const claims = await tx.module.findUnique({
				where: { appId_key: { appId: app.id, key: CLAIMS } },
			});
			if (!claims) throw new Error(`Module ${CLAIMS} not found.`);
			moduleIds.set(CLAIMS, claims.id);

			for (const m of NEW_MODULES) {
				let row = await tx.module.findUnique({
					where: { appId_key: { appId: app.id, key: m.key } },
				});
				console.log(`${row ? "exists " : "CREATE "} module ${m.key}`);
				row ??= await tx.module.create({
					data: { appId: app.id, key: m.key, name: m.name },
				});
				moduleIds.set(m.key, row.id);
			}
			const enrollmentId = moduleIds.get(ENROLLMENT)!;

			// Keep current access: whoever could use the medical app can still
			// reach the retiree list.
			const existing = await tx.profilePermission.findMany({
				where: { moduleId: claims.id, profile: { appId: app.id } },
				select: { profileId: true, action: true },
			});
			const have = await tx.profilePermission.findMany({
				where: { moduleId: enrollmentId },
				select: { profileId: true, action: true },
			});
			const haveKey = new Set(have.map((p) => `${p.profileId}:${p.action}`));
			const carry = existing.filter(
				(p) => !haveKey.has(`${p.profileId}:${p.action}`),
			);
			console.log(
				`${carry.length ? "COPY   " : "exists "} ${carry.length} existing permission(s) to ${ENROLLMENT}`,
			);
			if (carry.length) {
				await tx.profilePermission.createMany({
					data: carry.map((p) => ({
						profileId: p.profileId,
						moduleId: enrollmentId,
						action: p.action,
					})),
				});
			}

			for (const p of PROFILES) {
				const found = await tx.profile.findUnique({
					where: {
						workspaceId_appId_name: { workspaceId, appId: app.id, name: p.name },
					},
				});
				if (found) {
					console.log(`exists  profile ${p.name} (left unchanged)`);
					continue;
				}
				const profile = await tx.profile.create({
					data: { workspaceId, appId: app.id, name: p.name, description: p.description },
				});
				const rows = Object.entries(p.grants).flatMap(([key, actions]) =>
					actions.map((action) => ({
						profileId: profile.id,
						moduleId: moduleIds.get(key)!,
						action,
					})),
				);
				await tx.profilePermission.createMany({ data: rows });
				console.log(
					`CREATE  profile ${p.name}: ${Object.entries(p.grants)
						.map(([key, actions]) => `${key} (${actions.join(", ")})`)
						.join("; ")}`,
				);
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
	.finally(async () => {
		await prisma.$disconnect();
	});
