// Adds one module, DEALER_AUDIT_APPROVER, to the Dealer Audit app. Create-only:
// nothing existing is changed, and no profile is created or edited. After
// running it, tick the module's read/write boxes on a profile in the admin
// screen to make an approver profile.
//
// Preview: npx tsx --env-file=.env.production src/scripts/addApproverModule.ts
// Apply:   npx ts-node src/scripts/addApproverModule.ts --apply

import { prisma } from "../shared/config/prisma";

const APP_KEY = "DEALER_AUDIT";
const MODULE_KEY = "DEALER_AUDIT_APPROVER";
const MODULE_NAME = "Dealer Audit Approver";

const ROLLBACK = new Error("PREVIEW_ROLLBACK");

/** Host and database name only, never the user or password. */
function describeDatabase() {
	try {
		const url = new URL(process.env.DATABASE_URL ?? "");
		return `${url.host}${url.pathname}`;
	} catch {
		return "(unknown)";
	}
}

async function main() {
	const apply = process.argv.includes("--apply");
	console.log(`Database: ${describeDatabase()}`);
	console.log(apply ? "Mode: APPLY" : "Mode: PREVIEW (nothing will be saved)");

	await prisma.$transaction(
		async (tx) => {
			const app = await tx.app.findUnique({ where: { key: APP_KEY } });
			if (!app) throw new Error(`App ${APP_KEY} does not exist.`);

			const existing = await tx.module.findUnique({
				where: { appId_key: { appId: app.id, key: MODULE_KEY } },
			});
			if (existing) {
				console.log(`exists  module ${MODULE_KEY} (left unchanged)`);
			} else {
				await tx.module.create({
					data: { appId: app.id, key: MODULE_KEY, name: MODULE_NAME },
				});
				console.log(`CREATE  module ${MODULE_KEY} "${MODULE_NAME}"`);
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
