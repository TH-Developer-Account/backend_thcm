import { prisma } from "@shared/config/prisma";
import { faker } from "@faker-js/faker";
import {
	MARKETING_ACTIVITY_PLANNER,
	VENDOR_ONBOARDING,
	MEDICAL_CLAIM,
	EVENT_PLANNING_CALENDAR,
	CONTRACT_PRICE_PROCUREMENT,
	branchData,
	eventNameData,
	regionData,
	budgetCodeData,
	verticalsData,
	products,
	SAMPLE_PROFILE_TEMPLATES,
} from "./constants";
import { ProductMasterCreateManyInput } from "./generated/prisma/models";

type PermissionActionValue =
	(typeof SAMPLE_PROFILE_TEMPLATES)[number]["actions"][number];

function buildModulePermissionRows(
	profileId: string,
	moduleIds: string[],
	actions: readonly PermissionActionValue[],
) {
	return moduleIds.flatMap((moduleId) =>
		actions.map((action) => ({ profileId, moduleId, action })),
	);
}

async function createSampleProfiles(workspaceId: string): Promise<void> {
	const apps = await prisma.app.findMany({
		select: { id: true, modules: { select: { id: true } } },
	});

	for (const app of apps) {
		const moduleIds = app.modules.map((appModule) => appModule.id);

		for (const template of SAMPLE_PROFILE_TEMPLATES) {
			const profile = await prisma.profile.create({
				data: {
					workspaceId,
					appId: app.id,
					name: template.name,
					description: template.description,
				},
			});

			await prisma.profilePermission.createMany({
				data: buildModulePermissionRows(
					profile.id,
					moduleIds,
					template.actions,
				),
			});
		}
	}
}

async function main() {
	console.log("🌱 Seeding database...");

	// ─────────────────────────────────────────────
	// STEP 1: CLEAN ALL TABLES
	// ─────────────────────────────────────────────
	await prisma.importExportLog.deleteMany();
	await prisma.notification.deleteMany();
	await prisma.vendorOnboardingDocument.deleteMany();
	await prisma.vendorOnboarding.deleteMany();
	await prisma.medicalClaim.deleteMany();
	await prisma.medicalClaimBill.deleteMany();
	await prisma.cppAttachment.deleteMany();
	await prisma.cppRequest.deleteMany();
	await prisma.cppSlotAssignment.deleteMany();
	await prisma.approval.deleteMany();
	await prisma.stageInstance.deleteMany();
	await prisma.workflowInstance.deleteMany();
	await prisma.templateApprover.deleteMany();
	await prisma.templateStage.deleteMany();
	await prisma.workflowTemplate.deleteMany();

	await prisma.userProfile.deleteMany();
	await prisma.appAdministrator.deleteMany();
	await prisma.profilePermission.deleteMany();
	await prisma.profile.deleteMany();
	await prisma.workspaceUser.deleteMany();
	await prisma.workspaceApp.deleteMany();
	await prisma.module.deleteMany();
	await prisma.app.deleteMany();
	await prisma.workspace.deleteMany();
	await prisma.lineItem.deleteMany();
	await prisma.productMaster.deleteMany();
	await prisma.cRF.deleteMany();
	await prisma.ePF.deleteMany();
	await prisma.activityLog.deleteMany();
	await prisma.lead.deleteMany();
	await prisma.comment.deleteMany();

	// ✅ NEW — clean vendor onboarding tables too
	await prisma.accessToken.deleteMany();
	await prisma.vendorOnboardingDocument.deleteMany();
	await prisma.vendorOnboarding.deleteMany();

	await prisma.eventProposal.deleteMany();
	await prisma.branch.deleteMany();
	// Region was renamed to Zone (same table — EventProposal's business
	// region and User's zone are the same concept, unified into one master).
	await prisma.zone.deleteMany();
	await prisma.vertical.deleteMany();
	// Department was removed — Division is the single org-unit master now
	// (see schema.prisma's Division/Vertical model comments).
	await prisma.division.deleteMany();
	await prisma.budgetMaster.deleteMany();
	await prisma.eventName.deleteMany();
	await prisma.user.deleteMany();

	// ─────────────────────────────────────────────────────────────────────────
	// STEP 2: WORKSPACE
	// ─────────────────────────────────────────────────────────────────────────

	const workspace = await prisma.workspace.create({
		data: { name: "Tata Hitachi Workspace" },
	});
	console.log("✅ Workspace created:", workspace.name);

	// ─────────────────────────────────────────────────────────────────────────
	// STEP 3: APPS — MAP, Vendor Onboarding, Medical Claim and CPP
	// ─────────────────────────────────────────────────────────────────────────

	const mapApp = await prisma.app.create({
		data: { key: "MAP", name: MARKETING_ACTIVITY_PLANNER },
	});

	const vendorApp = await prisma.app.create({
		data: { key: "VENDOR_ONBOARDING", name: VENDOR_ONBOARDING },
	});
	const mediclaimApp = await prisma.app.create({
		data: { key: "MEDICAL_CLAIM", name: MEDICAL_CLAIM },
	});

	const cppApp = await prisma.app.create({
		data: { key: "CPP", name: CONTRACT_PRICE_PROCUREMENT },
	});

	await prisma.workspaceApp.createMany({
		data: [
			{ workspaceId: workspace.id, appId: mapApp.id },
			{ workspaceId: workspace.id, appId: vendorApp.id },
			{ workspaceId: workspace.id, appId: mediclaimApp.id },
			{ workspaceId: workspace.id, appId: cppApp.id },
		],
	});
	console.log("✅ Apps enabled: MAP, Vendor Onboarding, Medical Claim, CPP");

	await prisma.module.create({
		data: { key: "EPC", name: EVENT_PLANNING_CALENDAR, appId: mapApp.id },
	});
	await prisma.module.create({
		data: { key: "EPF", name: "Event Proposal Form", appId: mapApp.id },
	});
	await prisma.module.create({
		data: { key: "CRF", name: "Customer Response Form", appId: mapApp.id },
	});

	await prisma.module.create({
		data: {
			key: "VENDOR_INITIATION",
			name: "Vendor Initiation",
			appId: vendorApp.id,
		},
	});
	await prisma.module.create({
		data: {
			key: "MEDICAL_CLAIM_INITIATION",
			name: "Medical Claim Initiation",
			appId: mediclaimApp.id,
		},
	});
	await prisma.module.create({
		data: {
			key: "MEDICAL_CLAIM_ENROLLMENT",
			name: "Medical Retiree Enrollment",
			appId: mediclaimApp.id,
		},
	});

	await prisma.module.createMany({
		data: [
			{ key: "CPP_REQUEST", name: "CPP Requests", appId: cppApp.id },
			{
				key: "CPP_APPROVAL_MATRIX",
				name: "CPP Approval Matrix",
				appId: cppApp.id,
			},
		],
	});

	console.log("✅ Modules created for every app");

	await createSampleProfiles(workspace.id);
	console.log("✅ Sample Viewer / Editor profiles created for every app");

	// Division is the single org-unit master (Department was removed — see
	// schema.prisma). It only has a `name` column, no code, so there's no
	// department_code equivalent to seed here anymore.
	const divisions = await Promise.all(
		[
			"Marketing",
			"Service",
			"Corporate",
			"Parts",
			"Sales",
			"Manufacturing and Plant Administration",
		].map((name) => prisma.division.create({ data: { name } })),
	);

	for (const item of verticalsData) {
		const division = divisions.find((d) => d.name === item.departmentName);
		if (!division) continue;

		await prisma.vertical.createMany({
			data: item.verticals.map((v) => ({
				name: v,
				code: v.slice(0, 3).toUpperCase(),
				divisionId: division.id,
			})),
		});
	}

	// regionData still uses region_code/region_name — unchanged, Zone kept
	// those column names when it absorbed the old Region model.
	await prisma.zone.createMany({ data: regionData, skipDuplicates: true });

	await prisma.branch.createMany({ data: branchData, skipDuplicates: true });

	await prisma.budgetMaster.createMany({
		data: budgetCodeData,
		skipDuplicates: true,
	});

	await prisma.eventName.createMany({
		data: eventNameData,
		skipDuplicates: true,
	});

	await prisma.productMaster.createMany({
		data: products as ProductMasterCreateManyInput[],
		skipDuplicates: true,
	});

	console.log("✅ Products created");
	console.log("\n🎉 Seeding completed successfully\n");
}

main()
	.catch(console.error)
	.finally(() => prisma.$disconnect());
