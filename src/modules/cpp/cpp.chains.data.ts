// cpp.chains.data.ts — the approval chain of each of the 71 bands in "CPP Apprval Flow Matrix.xlsx".
// Every step is declared once below and reused. To change a person's title or role, edit
// the step; to change a band, edit its line. Rule ids match cpp.rules.ts (same order).
// Types live in cpp.rules.ts.
import type { CppChainRaw, CppChainStepRaw } from "./cpp.rules";

/* ===== sheets ===== */
const FTR_SHEET = "1.First time & Regular Purchase";
const PC_SHEET = "2 .Price Change";
const STL_SHEET = "3. Steel Commodity Price Change";
const EOP_SHEET = "4. Emergency Onetime Purchase";
const PRO_SHEET = "5. Prototype Development";
const IFTR_SHEET = "6. First time  Indirect Materia";
const IPV_SHEET = "7. Price Variation Indirect";
const IOTP_SHEET = "8.One Time Purchase of indirect";
const CRU_SHEET = "9. Crude Oil";

/* ===== steps ===== */
// A number suffix is the approver position printed in the workbook (SCM_HEAD_3 = "Approver-3").
const PROPOSER: CppChainStepRaw = {
	stage: "WF1",
	kind: "PROPOSER",
	label: "Proposer",
	title: "A/C Manager",
	roleKeys: ["A_C_MANAGER"],
};

const CATEGORY_HEAD: CppChainStepRaw = {
	stage: "WF1",
	kind: "RECOMMENDER",
	label: "Recommender",
	title: "Category Head KGP/DWD",
	roleKeys: ["CATEGORY_HEAD"],
};

const COMP_DEV_ALL_VARIANTS: CppChainStepRaw = {
	stage: "WF1",
	kind: "RECOMMENDER",
	label: "Recommender",
	title: "Head Component Development KGP/DWD",
	roleKeys: ["HEAD_COMP_DEV"],
	variants: {
		DOMP: "VERTICAL_HEAD_PROPRIETARY_IMPORTS",
		IMPORT_HCM: "HEAD_IMPORTS_PROCUREMENT",
		IMPORT_NON_HCM: "HEAD_IMPORTS_PROCUREMENT",
	},
};

const COST_CONTROLLER: CppChainStepRaw = {
	stage: "WF1",
	kind: "CHECKER",
	label: "Checker",
	title: "Cost Controller",
	roleKeys: ["COST_CONTROLLER"],
};

const HEAD_SCM_1: CppChainStepRaw = {
	stage: "WF1",
	kind: "APPROVER",
	label: "Approver-1",
	title: "Head SCM KGP/Head SCM DWD",
	roleKeys: ["HEAD_SCM"],
};

const SCM_HEAD_2: CppChainStepRaw = {
	stage: "WF1",
	kind: "APPROVER",
	label: "Approver-2",
	title: "SCM Head",
	roleKeys: ["SCM_HEAD"],
};

const COMMITTEE: CppChainStepRaw = {
	stage: "WF2",
	kind: "COMMITTEE",
	label: "CPP committee",
	title: "CPP committee (3 of 7)",
	roleKeys: [
		"COMMITTEE_1",
		"COMMITTEE_2",
		"COMMITTEE_3",
		"COMMITTEE_4",
		"COMMITTEE_5",
		"COMMITTEE_6",
		"COMMITTEE_7",
	],
	required: 3,
};

const ALT_CHAIRMAN_6: CppChainStepRaw = {
	stage: "WF2",
	kind: "APPROVER",
	label: "Approver-6",
	title: "Alt Chairman",
	roleKeys: ["ALT_CHAIRMAN"],
};

const CHAIRMAN_7: CppChainStepRaw = {
	stage: "WF2",
	kind: "APPROVER",
	label: "Approver-7",
	title: "Chairman",
	roleKeys: ["CHAIRMAN"],
};

/** Alt Chairman approves first (Approver-6), then the Chairman (Approver-7). Two sequential stages. */
const CHAIRMEN_6_7 = [ALT_CHAIRMAN_6, CHAIRMAN_7];

const HEAD_SCM_SHORT_TITLE: CppChainStepRaw = {
	stage: "WF1",
	kind: "APPROVER",
	label: "Approver-1",
	title: "Head SCM KGP/DWD",
	roleKeys: ["HEAD_SCM"],
};

const MD_7: CppChainStepRaw = {
	stage: "WF2",
	kind: "APPROVER",
	label: "Approver-7",
	title: "Managing Director (MD)-THCM",
	roleKeys: ["MD_THCM"],
};

const MD_8: CppChainStepRaw = {
	stage: "WF2",
	kind: "APPROVER",
	label: "Approver-8",
	title: "Managing Director (MD)-THCM",
	roleKeys: ["MD_THCM"],
};

const SPARES_SOURCING: CppChainStepRaw = {
	stage: "WF1",
	kind: "CHECKER",
	label: "Checker",
	title: "Category Head Spars Sourcing",
	roleKeys: ["CATEGORY_HEAD_SPARES_SOURCING"],
};

const SPARE_PARTS_2: CppChainStepRaw = {
	stage: "WF1",
	kind: "APPROVER",
	label: "Approver-2",
	title: "Head Spare Parts",
	roleKeys: ["HEAD_SPARE_PARTS"],
};

const SCM_HEAD_3: CppChainStepRaw = {
	stage: "WF1",
	kind: "APPROVER",
	label: "Approver-3",
	title: "SCM Head",
	roleKeys: ["SCM_HEAD"],
};

const ALT_CHAIRMAN_7: CppChainStepRaw = {
	stage: "WF2",
	kind: "APPROVER",
	label: "Approver-7",
	title: "Alt Chairman",
	roleKeys: ["ALT_CHAIRMAN"],
};

const CHAIRMAN_8: CppChainStepRaw = {
	stage: "WF2",
	kind: "APPROVER",
	label: "Approver-8",
	title: "Chairman",
	roleKeys: ["CHAIRMAN"],
};

/** Alt Chairman approves first (Approver-7), then the Chairman (Approver-8). Two sequential stages. */
const CHAIRMEN_7_8 = [ALT_CHAIRMAN_7, CHAIRMAN_8];

const MD_9: CppChainStepRaw = {
	stage: "WF2",
	kind: "APPROVER",
	label: "Approver-9",
	title: "Managing Director (MD)-THCM",
	roleKeys: ["MD_THCM"],
};

const COMP_DEV_DOMP_VARIANT: CppChainStepRaw = {
	stage: "WF1",
	kind: "RECOMMENDER",
	label: "Recommender",
	title: "Head Component Development KGP/DWD",
	roleKeys: ["HEAD_COMP_DEV"],
	variants: {
		DOMP: "VERTICAL_HEAD_PROPRIETARY_IMPORTS",
	},
};

const CATEGORY_HEAD_STEEL: CppChainStepRaw = {
	stage: "WF1",
	kind: "RECOMMENDER",
	label: "Recommender",
	title: "Category Head for Steel KGP/DWD",
	roleKeys: ["CATEGORY_HEAD_STEEL"],
};

const SCM_HEAD_1: CppChainStepRaw = {
	stage: "WF1",
	kind: "APPROVER",
	label: "Approver-1",
	title: "SCM Head",
	roleKeys: ["SCM_HEAD"],
};

const ALT_CHAIRMAN_5: CppChainStepRaw = {
	stage: "WF2",
	kind: "APPROVER",
	label: "Approver-5",
	title: "Alt Chairman",
	roleKeys: ["ALT_CHAIRMAN"],
};

const CHAIRMAN_6: CppChainStepRaw = {
	stage: "WF2",
	kind: "APPROVER",
	label: "Approver-6",
	title: "Chairman",
	roleKeys: ["CHAIRMAN"],
};

/** Alt Chairman approves first (Approver-5), then the Chairman (Approver-6). Two sequential stages. */
const CHAIRMEN_5_6 = [ALT_CHAIRMAN_5, CHAIRMAN_6];

const PLANT_HEAD: CppChainStepRaw = {
	stage: "WF1",
	kind: "APPROVER",
	label: "Approver-2",
	title: "Plant Head KGP/DWD",
	roleKeys: ["PLANT_HEAD"],
};

const DESIGN_HEAD: CppChainStepRaw = {
	stage: "WF1",
	kind: "APPROVER",
	label: "Approver-2",
	title: "Design Head KGP/DWD",
	roleKeys: ["DESIGN_HEAD"],
};

const COMP_DEV: CppChainStepRaw = {
	stage: "WF1",
	kind: "RECOMMENDER",
	label: "Recommender",
	title: "Head Component Development KGP/DWD",
	roleKeys: ["HEAD_COMP_DEV"],
};

const SPARE_PARTS_3: CppChainStepRaw = {
	stage: "WF1",
	kind: "APPROVER",
	label: "Approver-3",
	title: "Head Spare Parts",
	roleKeys: ["HEAD_SPARE_PARTS"],
};

const SCM_HEAD_4: CppChainStepRaw = {
	stage: "WF1",
	kind: "APPROVER",
	label: "Approver-4",
	title: "SCM Head",
	roleKeys: ["SCM_HEAD"],
};

const ALT_CHAIRMAN_8: CppChainStepRaw = {
	stage: "WF2",
	kind: "APPROVER",
	label: "Approver-8",
	title: "Alt Chairman",
	roleKeys: ["ALT_CHAIRMAN"],
};

const CHAIRMAN_9: CppChainStepRaw = {
	stage: "WF2",
	kind: "APPROVER",
	label: "Approver-9",
	title: "Chairman",
	roleKeys: ["CHAIRMAN"],
};

/** Alt Chairman approves first (Approver-8), then the Chairman (Approver-9). Two sequential stages. */
const CHAIRMEN_8_9 = [ALT_CHAIRMAN_8, CHAIRMAN_9];

const MD_10: CppChainStepRaw = {
	stage: "WF2",
	kind: "APPROVER",
	label: "Approver-10",
	title: "Managing Director (MD)-THCM",
	roleKeys: ["MD_THCM"],
};

const INDIRECT_HEAD: CppChainStepRaw = {
	stage: "WF1",
	kind: "RECOMMENDER",
	label: "Recommender",
	title: "Indirect Head KGP/DWD",
	roleKeys: ["INDIRECT_HEAD"],
};

const HEAD_SCM_FEEDING: CppChainStepRaw = {
	stage: "WF1",
	kind: "APPROVER",
	label: "Approver",
	title: "Head SCM KGP/Head SCM DWD",
	roleKeys: ["HEAD_SCM"],
	alsoPriceFeeding: true,
};

const SPARES_HEAD: CppChainStepRaw = {
	stage: "WF1",
	kind: "APPROVER",
	label: "Approver-2",
	title: "Spares Head",
	roleKeys: ["SPARES_HEAD"],
};

const SCM_HEAD_FEEDING: CppChainStepRaw = {
	stage: "WF1",
	kind: "APPROVER",
	label: "Approver",
	title: "SCM Head",
	roleKeys: ["SCM_HEAD"],
	alsoPriceFeeding: true,
};

const MD_THCM_REPORTING: CppChainStepRaw = {
	stage: "WF1",
	kind: "REPORTING",
	label: "Reporting",
	title: "Managing Director (MD)-THCM",
	roleKeys: ["MD_THCM"],
};

/* ===== chains ===== */
/** hasWf2 follows from the steps. `implied` = the workbook does not show price feeding. */
const chain = (
	ruleId: string,
	sheet: string,
	steps: CppChainStepRaw[],
	feedingRole: string,
	implied = false,
): CppChainRaw => ({
	ruleId,
	sheet,
	block: ruleId.includes("-S-") ? "SPARES" : "MAIN",
	steps,
	priceFeeding: { roleKey: feedingRole, implied },
	hasWf2: steps.some((step) => step.stage === "WF2"),
});

const FTR_M_WF1 = [
	PROPOSER,
	CATEGORY_HEAD,
	COMP_DEV_ALL_VARIANTS,
	COST_CONTROLLER,
	HEAD_SCM_1,
	SCM_HEAD_2,
];
const WF2_CH6_7 = [COMMITTEE, ...CHAIRMEN_6_7];
const WF2_CH6_7_MD8 = [COMMITTEE, ...CHAIRMEN_6_7, MD_8];
const FTR_S_WF1 = [
	PROPOSER,
	SPARES_SOURCING,
	CATEGORY_HEAD,
	COMP_DEV_ALL_VARIANTS,
	COST_CONTROLLER,
	HEAD_SCM_1,
	SPARE_PARTS_2,
	SCM_HEAD_3,
];
const WF2_CH7_8 = [COMMITTEE, ...CHAIRMEN_7_8];
const WF2_CH7_8_MD9 = [COMMITTEE, ...CHAIRMEN_7_8, MD_9];
const PC_M_WF1 = [
	PROPOSER,
	CATEGORY_HEAD,
	COMP_DEV_DOMP_VARIANT,
	COST_CONTROLLER,
	HEAD_SCM_1,
	SCM_HEAD_2,
];
const PC_S_WF1 = [
	PROPOSER,
	SPARES_SOURCING,
	CATEGORY_HEAD,
	COMP_DEV_DOMP_VARIANT,
	COST_CONTROLLER,
	HEAD_SCM_1,
	SPARE_PARTS_2,
	SCM_HEAD_3,
];
const STL_M_WF1 = [PROPOSER, CATEGORY_HEAD_STEEL, COST_CONTROLLER, SCM_HEAD_1];
const EOP_M_WF1 = [
	PROPOSER,
	CATEGORY_HEAD,
	COMP_DEV_DOMP_VARIANT,
	COST_CONTROLLER,
	HEAD_SCM_1,
	PLANT_HEAD,
	SCM_HEAD_3,
];
const PRO_M_WF1 = [
	PROPOSER,
	CATEGORY_HEAD,
	COMP_DEV,
	COST_CONTROLLER,
	HEAD_SCM_1,
	DESIGN_HEAD,
	SCM_HEAD_3,
];
const PRO_S_WF1 = [
	PROPOSER,
	SPARES_SOURCING,
	CATEGORY_HEAD,
	COMP_DEV,
	COST_CONTROLLER,
	HEAD_SCM_1,
	DESIGN_HEAD,
	SPARE_PARTS_3,
	SCM_HEAD_4,
];
const WF2_CH8_9 = [COMMITTEE, ...CHAIRMEN_8_9];
const WF2_CH8_9_MD10 = [COMMITTEE, ...CHAIRMEN_8_9, MD_10];
const IFTR_M_WF1 = [PROPOSER, INDIRECT_HEAD, HEAD_SCM_FEEDING];
const IFTR_M_WF1_2 = [PROPOSER, INDIRECT_HEAD, HEAD_SCM_1, SCM_HEAD_2];
const IFTR_S_WF1 = [
	PROPOSER,
	INDIRECT_HEAD,
	HEAD_SCM_1,
	SPARES_HEAD,
	SCM_HEAD_FEEDING,
];
const IFTR_S_WF1_2 = [
	PROPOSER,
	INDIRECT_HEAD,
	HEAD_SCM_1,
	SPARES_HEAD,
	SCM_HEAD_3,
];
const IOTP_M_WF1 = [PROPOSER, INDIRECT_HEAD, HEAD_SCM_1];

export const CPP_CHAINS_RAW: CppChainRaw[] = [
	// 1.First time & Regular Purchase
	chain("FTR-M-01", FTR_SHEET, [...FTR_M_WF1], "SCM_HEAD", true),
	chain("FTR-M-02", FTR_SHEET, [...FTR_M_WF1, ...WF2_CH6_7], "SCM_HEAD"),
	chain(
		"FTR-M-03",
		FTR_SHEET,
		[
			PROPOSER,
			CATEGORY_HEAD,
			COMP_DEV_ALL_VARIANTS,
			COST_CONTROLLER,
			HEAD_SCM_SHORT_TITLE,
			SCM_HEAD_2,
			...WF2_CH6_7_MD8,
		],
		"SCM_HEAD",
	),
	chain("FTR-M-04", FTR_SHEET, [...FTR_M_WF1, ...WF2_CH6_7], "SCM_HEAD"),
	chain("FTR-M-05", FTR_SHEET, [...FTR_M_WF1, ...WF2_CH6_7_MD8], "SCM_HEAD"),
	chain("FTR-M-06", FTR_SHEET, [...FTR_M_WF1, ...WF2_CH6_7_MD8], "SCM_HEAD"),
	chain("FTR-S-01", FTR_SHEET, [...FTR_S_WF1], "SCM_HEAD", true),
	chain("FTR-S-02", FTR_SHEET, [...FTR_S_WF1, ...WF2_CH7_8], "SCM_HEAD"),
	chain("FTR-S-03", FTR_SHEET, [...FTR_S_WF1, ...WF2_CH7_8_MD9], "SCM_HEAD"),
	chain("FTR-S-04", FTR_SHEET, [...FTR_S_WF1, ...WF2_CH7_8], "SCM_HEAD"),
	chain("FTR-S-05", FTR_SHEET, [...FTR_S_WF1, ...WF2_CH7_8_MD9], "SCM_HEAD"),
	chain("FTR-S-06", FTR_SHEET, [...FTR_S_WF1, ...WF2_CH7_8_MD9], "SCM_HEAD"),
	// 2 .Price Change
	chain("PC-M-01", PC_SHEET, [...FTR_M_WF1], "SCM_HEAD", true),
	chain("PC-M-02", PC_SHEET, [...FTR_M_WF1, ...WF2_CH6_7], "SCM_HEAD"),
	chain("PC-M-03", PC_SHEET, [...FTR_M_WF1, ...WF2_CH6_7_MD8], "SCM_HEAD"),
	chain("PC-M-04", PC_SHEET, [...FTR_M_WF1], "SCM_HEAD", true),
	chain("PC-M-05", PC_SHEET, [...FTR_M_WF1, ...WF2_CH6_7], "SCM_HEAD"),
	chain("PC-M-06", PC_SHEET, [...FTR_M_WF1, ...WF2_CH6_7_MD8], "SCM_HEAD"),
	chain("PC-M-07", PC_SHEET, [...PC_M_WF1], "SCM_HEAD", true),
	chain("PC-M-08", PC_SHEET, [...PC_M_WF1, ...WF2_CH6_7_MD8], "SCM_HEAD"),
	chain("PC-S-01", PC_SHEET, [...PC_S_WF1], "SCM_HEAD", true),
	chain("PC-S-02", PC_SHEET, [...PC_S_WF1, ...WF2_CH7_8], "SCM_HEAD"),
	chain("PC-S-03", PC_SHEET, [...PC_S_WF1, ...WF2_CH7_8_MD9], "SCM_HEAD"),
	chain("PC-S-04", PC_SHEET, [...PC_S_WF1], "SCM_HEAD", true),
	chain("PC-S-05", PC_SHEET, [...PC_S_WF1, ...WF2_CH7_8], "SCM_HEAD"),
	chain("PC-S-06", PC_SHEET, [...PC_S_WF1, ...WF2_CH7_8_MD9], "SCM_HEAD"),
	chain("PC-S-07", PC_SHEET, [...PC_S_WF1], "SCM_HEAD", true),
	chain("PC-S-08", PC_SHEET, [...PC_S_WF1, ...WF2_CH7_8_MD9], "SCM_HEAD"),
	// 3. Steel Commodity Price Change
	chain("STL-M-01", STL_SHEET, [...STL_M_WF1], "SCM_HEAD", true),
	chain(
		"STL-M-02",
		STL_SHEET,
		[...STL_M_WF1, COMMITTEE, ...CHAIRMEN_5_6],
		"SCM_HEAD",
	),
	chain(
		"STL-M-03",
		STL_SHEET,
		[...STL_M_WF1, COMMITTEE, ...CHAIRMEN_5_6, MD_7],
		"SCM_HEAD",
	),
	// 4. Emergency Onetime Purchase
	chain("EOP-M-01", EOP_SHEET, [...EOP_M_WF1], "SCM_HEAD", true),
	chain("EOP-M-02", EOP_SHEET, [...EOP_M_WF1, ...WF2_CH7_8], "SCM_HEAD"),
	chain("EOP-M-03", EOP_SHEET, [...EOP_M_WF1, ...WF2_CH7_8_MD9], "SCM_HEAD"),
	chain("EOP-S-01", EOP_SHEET, [...PC_S_WF1], "SCM_HEAD", true),
	chain("EOP-S-02", EOP_SHEET, [...PC_S_WF1, ...WF2_CH7_8], "SCM_HEAD"),
	chain(
		"EOP-S-03",
		EOP_SHEET,
		[...PC_S_WF1, ...WF2_CH7_8_MD9],
		"SCM_HEAD",
		true,
	),
	// 5. Prototype Development
	chain(
		"PRO-M-01",
		PRO_SHEET,
		[
			PROPOSER,
			CATEGORY_HEAD,
			COMP_DEV_DOMP_VARIANT,
			COST_CONTROLLER,
			HEAD_SCM_1,
			DESIGN_HEAD,
			SCM_HEAD_3,
		],
		"SCM_HEAD",
		true,
	),
	chain("PRO-M-02", PRO_SHEET, [...PRO_M_WF1, ...WF2_CH7_8], "SCM_HEAD"),
	chain("PRO-M-03", PRO_SHEET, [...PRO_M_WF1, ...WF2_CH7_8_MD9], "SCM_HEAD"),
	chain("PRO-M-04", PRO_SHEET, [...PRO_M_WF1, ...WF2_CH7_8], "SCM_HEAD"),
	chain("PRO-M-05", PRO_SHEET, [...PRO_M_WF1, ...WF2_CH7_8_MD9], "SCM_HEAD"),
	chain("PRO-M-06", PRO_SHEET, [...PRO_M_WF1, ...WF2_CH7_8_MD9], "SCM_HEAD"),
	chain(
		"PRO-S-01",
		PRO_SHEET,
		[
			PROPOSER,
			SPARES_SOURCING,
			CATEGORY_HEAD,
			COMP_DEV_DOMP_VARIANT,
			COST_CONTROLLER,
			HEAD_SCM_1,
			DESIGN_HEAD,
			SPARE_PARTS_3,
			SCM_HEAD_4,
		],
		"SCM_HEAD",
		true,
	),
	chain("PRO-S-02", PRO_SHEET, [...PRO_S_WF1, ...WF2_CH8_9], "SCM_HEAD"),
	chain("PRO-S-03", PRO_SHEET, [...PRO_S_WF1, ...WF2_CH8_9_MD10], "SCM_HEAD"),
	chain("PRO-S-04", PRO_SHEET, [...PRO_S_WF1, ...WF2_CH8_9], "SCM_HEAD"),
	chain("PRO-S-05", PRO_SHEET, [...PRO_S_WF1, ...WF2_CH8_9_MD10], "SCM_HEAD"),
	chain(
		"PRO-S-06",
		PRO_SHEET,
		[
			PROPOSER,
			CATEGORY_HEAD,
			COMP_DEV,
			COST_CONTROLLER,
			HEAD_SCM_1,
			DESIGN_HEAD,
			SPARE_PARTS_3,
			SCM_HEAD_4,
			...WF2_CH8_9_MD10,
		],
		"SCM_HEAD",
	),
	// 6. First time  Indirect Materia
	chain("IFTR-M-01", IFTR_SHEET, [...IFTR_M_WF1], "HEAD_SCM"),
	chain("IFTR-M-02", IFTR_SHEET, [...IFTR_M_WF1_2, ...WF2_CH6_7], "SCM_HEAD"),
	chain(
		"IFTR-M-03",
		IFTR_SHEET,
		[...IFTR_M_WF1_2, ...WF2_CH6_7_MD8],
		"SCM_HEAD",
	),
	chain("IFTR-S-01", IFTR_SHEET, [...IFTR_S_WF1], "SCM_HEAD"),
	chain("IFTR-S-02", IFTR_SHEET, [...IFTR_S_WF1_2, ...WF2_CH6_7], "SCM_HEAD"),
	chain(
		"IFTR-S-03",
		IFTR_SHEET,
		[...IFTR_S_WF1_2, ...WF2_CH6_7_MD8],
		"SCM_HEAD",
	),
	// 7. Price Variation Indirect
	chain("IPV-M-01", IPV_SHEET, [...IFTR_M_WF1], "HEAD_SCM"),
	chain("IPV-M-02", IPV_SHEET, [...IFTR_M_WF1_2, ...WF2_CH6_7], "SCM_HEAD"),
	chain("IPV-M-03", IPV_SHEET, [...IFTR_M_WF1_2, ...WF2_CH6_7_MD8], "SCM_HEAD"),
	chain("IPV-S-01", IPV_SHEET, [...IFTR_S_WF1], "SCM_HEAD"),
	chain("IPV-S-02", IPV_SHEET, [...IFTR_S_WF1_2, ...WF2_CH6_7], "SCM_HEAD"),
	chain("IPV-S-03", IPV_SHEET, [...IFTR_S_WF1_2, ...WF2_CH6_7_MD8], "SCM_HEAD"),
	// 8.One Time Purchase of indirect
	chain("IOTP-M-01", IOTP_SHEET, [...IOTP_M_WF1], "SCM_HEAD", true),
	chain("IOTP-M-02", IOTP_SHEET, [...IFTR_M_WF1_2, ...WF2_CH6_7], "HEAD_SCM"),
	chain(
		"IOTP-M-03",
		IOTP_SHEET,
		[...IFTR_M_WF1_2, ...WF2_CH6_7_MD8],
		"HEAD_SCM",
	),
	chain("IOTP-S-01", IOTP_SHEET, [...IFTR_S_WF1], "SCM_HEAD"),
	chain("IOTP-S-02", IOTP_SHEET, [...IFTR_S_WF1_2, ...WF2_CH6_7], "HEAD_SCM"),
	chain(
		"IOTP-S-03",
		IOTP_SHEET,
		[...IFTR_S_WF1_2, ...WF2_CH6_7_MD8],
		"HEAD_SCM",
	),
	// 9. Crude Oil
	chain("CRU-M-01", CRU_SHEET, [...IOTP_M_WF1], "SCM_HEAD", true),
	chain(
		"CRU-M-02",
		CRU_SHEET,
		[PROPOSER, INDIRECT_HEAD, HEAD_SCM_1, MD_THCM_REPORTING],
		"SCM_HEAD",
		true,
	),
	chain("CRU-S-01", CRU_SHEET, [...IFTR_S_WF1], "SCM_HEAD"),
	chain(
		"CRU-S-02",
		CRU_SHEET,
		[
			PROPOSER,
			INDIRECT_HEAD,
			HEAD_SCM_1,
			SPARES_HEAD,
			SCM_HEAD_3,
			MD_THCM_REPORTING,
		],
		"SCM_HEAD",
		true,
	),
];
