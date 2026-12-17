// scripts/import-factory-templates.ts
//
// One-off import: reads the 10 real "Factory Approval" checksheet
// workbooks and creates a DRAFT FactoryAuditTemplate (v1) for each
// process category, by calling the existing createFactoryAuditTemplate
// service function directly — not a database write of our own, and not
// an HTTP call. This reuses that function's own validation
// (assertValidSections / assertValidCriteria), so nothing this script
// writes can be a shape the normal admin-create-template flow would
// reject.
//
// Usage:
//   npx ts-node scripts/import-factory-templates.ts [--dir=<folder>] [--commit]
//
// Dry-run by default: prints a per-file report (sections, checkpoints,
// weights, pass thresholds, warnings) without touching the database.
// Pass --commit to actually create the templates. This writes real
// company templates straight into the DB, bypassing the admin UI's
// review-then-publish flow, so defaulting to "show me first" is
// deliberate — don't remove the --commit gate.
//
// --dir points at a folder holding the 10 source .xlsx files (default:
// ./scripts/factory-templates-source relative to the repo root). Files
// are matched to a process category by filename keyword (see
// PROCESS_CATEGORY_FILE_KEYWORDS below), not by exact filename, since
// the real filenames vary (e.g. a numeric prefix, "_Updated", "-Rev.g").
//
// Idempotent: a process category that already has a v1 template is
// skipped with a warning rather than failing on the unique constraint —
// safe to re-run after fixing one file.

import * as path from "path";
import * as fs from "fs";
import * as XLSX from "xlsx";

import {
  createFactoryAuditTemplate,
  listFactoryAuditTemplates,
} from "../modules/factory-audit/factoryAudit.services";

// ── Types mirroring factoryAudit.services.ts's own (unexported) shapes ──
//
// Not imported — they're not exported there, and TypeScript's structural
// typing means an equivalent local shape is accepted by
// createFactoryAuditTemplate without needing a shared named type. Kept
// in sync with CriteriaByLevel / CheckpointInput / SectionInput deliberately
// by hand, since importing them isn't possible.

type CriteriaByLevel = Record<string, string>;

type CheckpointInput = {
  order: number;
  label: string;
  checkPoint: string;
  weight: number;
  requiresEvidence?: boolean;
  criteria: CriteriaByLevel;
};

type SectionInput = {
  order: number;
  name: string;
  passThreshold: number;
  elevatedPassThresholdForCriticalParts?: number;
  checkpoints: CheckpointInput[];
};

// ── Process category → source file ───────────────────────────────────

const PROCESS_CATEGORY_FILE_KEYWORDS: ReadonlyArray<{
  processCategory: string;
  templateName: string;
  /** Lower-case, alnum-only keyword matched against the normalized filename. */
  keyword: string;
}> = [
  {
    processCategory: "Sheet metal",
    templateName: "Sheet Metal Factory Audit",
    keyword: "sheetmetal",
  },
  {
    processCategory: "Fabrication",
    templateName: "Fabrication Factory Audit",
    keyword: "fabrication",
  },
  {
    processCategory: "Casting",
    templateName: "Casting Factory Audit",
    keyword: "casting",
  },
  {
    processCategory: "Forging",
    templateName: "Forging Factory Audit",
    keyword: "forging",
  },
  {
    processCategory: "Heat Treatment",
    templateName: "Heat Treatment Factory Audit",
    keyword: "heattreatment",
  },
  {
    processCategory: "Machining",
    templateName: "Machining Factory Audit",
    keyword: "machining",
  },
  {
    processCategory: "Proprietary",
    templateName: "Proprietary Factory Audit",
    keyword: "proprietary",
  },
  {
    processCategory: "Electrical",
    templateName: "Electrical Wire Harness Factory Audit",
    keyword: "electrical",
  },
  {
    processCategory: "Polymer & Rubber",
    templateName: "Polymer & Rubber Factory Audit",
    keyword: "polymer",
  },
  {
    processCategory: "Painting",
    templateName: "Painting Factory Audit",
    keyword: "painting",
  },
];

const normalizeFilename = (name: string): string =>
  name.toLowerCase().replace(/[^a-z0-9]/g, "");

function findSourceFile(dir: string, keyword: string): string | null {
  const files = fs.readdirSync(dir).filter((f) => /\.xlsx$/i.test(f));
  const match = files.find((f) => normalizeFilename(f).includes(keyword));
  return match ? path.join(dir, match) : null;
}

// ── Sheet resolution ──────────────────────────────────────────────────
//
// Tab names are NOT consistent across the 10 real workbooks (most have
// "Score Sheet" + "Summary Sheet-<Category>"; Fabrication has no "Score
// Sheet" at all — its data is in "Fabrication factory audit sheet"; the
// Sheetmetal file has a second, unrelated legacy sheet — "Sheetmetal
// factory audit sheet" — left over from an older revision, which also
// happens to contain a 4,3,2,1,0 row). So the score sheet is found
// structurally (the row of 5 descending-by-1 integers, scanned across
// every non-Summary/non-Annexure sheet), with a name-containing-"score"
// tiebreak when more than one sheet matches, and a row-count tiebreak
// if that's still tied.

type Grid = unknown[][];

function sheetToGrid(workbook: XLSX.WorkBook, sheetName: string): Grid {
  return XLSX.utils.sheet_to_json<unknown[]>(workbook.Sheets[sheetName], {
    header: 1,
    raw: true,
    defval: null,
    blankrows: true,
  });
}

/** Column index of the start of a run of 5 cells counting down by 1 (typically 4,3,2,1,0), or -1. */
function findDescendingRunStart(row: unknown[]): number {
  for (let i = 0; i <= row.length - 5; i++) {
    const a = row[i];
    if (typeof a !== "number") continue;
    if (
      row[i + 1] === a - 1 &&
      row[i + 2] === a - 2 &&
      row[i + 3] === a - 3 &&
      row[i + 4] === a - 4
    ) {
      return i;
    }
  }
  return -1;
}

type ScoreSheetLocation = {
  sheetName: string;
  grid: Grid;
  levelRow: number;
  levelCol: number;
};

function resolveScoreSheet(workbook: XLSX.WorkBook): ScoreSheetLocation {
  const candidates: ScoreSheetLocation[] = [];

  for (const sheetName of workbook.SheetNames) {
    if (/^summary/i.test(sheetName) || /^annexure/i.test(sheetName)) continue;
    const grid = sheetToGrid(workbook, sheetName);
    for (let r = 0; r < grid.length; r++) {
      const col = findDescendingRunStart(grid[r]);
      if (col !== -1) {
        candidates.push({ sheetName, grid, levelRow: r, levelCol: col });
        break; // one hit per sheet is enough to make it a candidate
      }
    }
  }

  if (candidates.length === 0) {
    throw new Error(
      "No sheet with a 5-level score header (e.g. 4,3,2,1,0) was found",
    );
  }
  if (candidates.length === 1) return candidates[0];

  const named = candidates.filter((c) => /score/i.test(c.sheetName));
  if (named.length === 1) return named[0];

  const pool = named.length > 1 ? named : candidates;
  return pool.reduce((best, c) =>
    c.grid.length > best.grid.length ? c : best,
  );
}

// ── Score Sheet → sections/checkpoints ───────────────────────────────

type ParsedCheckpoint = {
  label: string;
  weight: number;
  criteria: CriteriaByLevel;
};

type ParsedSection = {
  name: string;
  checkpoints: ParsedCheckpoint[];
};

function isBlankRow(row: unknown[] | undefined): boolean {
  if (!row) return true;
  return row.every(
    (cell) => cell === null || cell === undefined || cell === "",
  );
}

function textOf(cell: unknown): string {
  return cell === null || cell === undefined
    ? ""
    : String(cell).replace(/\s+/g, " ").trim();
}

function parseScoreSheet(
  location: ScoreSheetLocation,
  warnings: string[],
): ParsedSection[] {
  const { grid, levelRow, levelCol } = location;

  const categoryCol = levelCol - 4;
  const checkpointCol = levelCol - 3;
  const weightCol = levelCol - 1;
  // levelCol - 2 is the Reference column — deliberately ignored (no field for it yet).
  const levelKeys = grid[levelRow]
    .slice(levelCol, levelCol + 5)
    .map((v) => String(v));

  const sections: ParsedSection[] = [];
  let currentSection: ParsedSection | null = null;

  for (let r = levelRow + 1; r < grid.length; r++) {
    const row = grid[r];
    if (isBlankRow(row)) continue;

    const checkpointLabel = textOf(row[checkpointCol]);
    const categoryText = textOf(row[categoryCol]);

    if (!checkpointLabel) {
      // Forward-fill guards against a stray non-data row (e.g. a merged-cell
      // artifact); nothing usable on this row, so skip rather than guess.
      continue;
    }

    if (categoryText) {
      currentSection = { name: categoryText, checkpoints: [] };
      sections.push(currentSection);
    }
    if (!currentSection) {
      warnings.push(
        `Checkpoint "${checkpointLabel}" (row ${r + 1}) has no section above it — skipped`,
      );
      continue;
    }

    const weightRaw = row[weightCol];
    const weight =
      typeof weightRaw === "number" && weightRaw > 0 ? weightRaw : 1;
    if (typeof weightRaw !== "number" || weightRaw <= 0) {
      warnings.push(
        `Checkpoint "${checkpointLabel}" (row ${r + 1}): weight missing/invalid — defaulted to 1`,
      );
    }

    const criteria: CriteriaByLevel = {};
    for (let i = 0; i < 5; i++) {
      const text = textOf(row[levelCol + i]);
      if (text) criteria[levelKeys[i]] = text;
    }
    if (Object.keys(criteria).length < 5) {
      warnings.push(
        `Checkpoint "${checkpointLabel}" (row ${r + 1}): only ${Object.keys(criteria).length}/5 criteria cells filled`,
      );
    }

    currentSection.checkpoints.push({
      label: checkpointLabel,
      weight,
      criteria,
    });
  }

  return sections;
}

// ── Summary Sheet → per-section pass thresholds ──────────────────────

function resolveSummarySheet(workbook: XLSX.WorkBook): Grid {
  const name = workbook.SheetNames.find((n) => /^summary/i.test(n));
  if (!name) throw new Error('No sheet starting with "Summary" was found');
  return sheetToGrid(workbook, name);
}

function parsePassThresholds(grid: Grid): number[] {
  let headerRow = -1;
  let minCol = -1;
  let nameCol = -1;

  for (let r = 0; r < grid.length; r++) {
    const row = grid[r];
    const idx = row.findIndex((cell) => /minimum score/i.test(textOf(cell)));
    if (idx !== -1) {
      headerRow = r;
      minCol = idx;
      nameCol = row.findIndex((cell) => /^parameter$/i.test(textOf(cell)));
      break;
    }
  }
  if (headerRow === -1) {
    throw new Error(
      'No "Minimum Score requirement" column found on the Summary sheet',
    );
  }
  if (nameCol === -1) nameCol = minCol - 6 >= 0 ? minCol - 6 : 1; // fallback to the usual position

  const thresholds: number[] = [];
  for (let r = headerRow + 1; r < grid.length; r++) {
    const name = textOf(grid[r][nameCol]);
    if (!name) break;
    if (/^total score/i.test(name)) break;
    const raw = grid[r][minCol];
    if (typeof raw === "number") thresholds.push(raw);
  }
  return thresholds;
}

// ── Assembly ──────────────────────────────────────────────────────────

function buildSectionInputs(
  sections: ParsedSection[],
  thresholds: number[],
  warnings: string[],
): SectionInput[] {
  if (sections.length !== thresholds.length) {
    throw new Error(
      `Score Sheet has ${sections.length} section(s) but Summary Sheet lists ${thresholds.length} ` +
        `pass-threshold row(s) — can't safely join them positionally. Fix the file or the parser before importing it.`,
    );
  }

  return sections
    .map((section, i) => {
      if (section.checkpoints.length === 0) {
        warnings.push(
          `Section "${section.name}" has no checkpoints — skipped entirely`,
        );
      }
      return {
        order: i + 1,
        name: section.name,
        passThreshold: thresholds[i],
        checkpoints: section.checkpoints.map((checkpoint, j) => ({
          order: j + 1,
          label: checkpoint.label,
          checkPoint: checkpoint.label,
          weight: checkpoint.weight,
          requiresEvidence: true,
          criteria: checkpoint.criteria,
        })),
      };
    })
    .filter((section) => section.checkpoints.length > 0);
}

// ── Per-file pipeline ─────────────────────────────────────────────────

type FileResult = {
  processCategory: string;
  templateName: string;
  filePath: string;
  sections: SectionInput[];
  warnings: string[];
  error?: string;
};

function processFile(
  filePath: string,
  processCategory: string,
  templateName: string,
): FileResult {
  const warnings: string[] = [];
  try {
    const workbook = XLSX.readFile(filePath);
    const scoreLocation = resolveScoreSheet(workbook);
    const summaryGrid = resolveSummarySheet(workbook);

    const parsedSections = parseScoreSheet(scoreLocation, warnings);
    const thresholds = parsePassThresholds(summaryGrid);
    const sections = buildSectionInputs(parsedSections, thresholds, warnings);

    if (sections.length === 0) {
      throw new Error(
        "No sections with checkpoints were parsed from this file",
      );
    }

    return { processCategory, templateName, filePath, sections, warnings };
  } catch (err) {
    return {
      processCategory,
      templateName,
      filePath,
      sections: [],
      warnings,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ── Reporting ─────────────────────────────────────────────────────────

function printReport(result: FileResult): void {
  const checkpointCount = result.sections.reduce(
    (n, s) => n + s.checkpoints.length,
    0,
  );
  console.log(
    `\n── ${result.processCategory} ── ${path.basename(result.filePath)}`,
  );
  if (result.error) {
    console.log(`  ERROR: ${result.error}`);
    return;
  }
  console.log(
    `  ${result.sections.length} section(s), ${checkpointCount} checkpoint(s)`,
  );
  for (const section of result.sections) {
    console.log(
      `    - ${section.name}: ${section.checkpoints.length} checkpoint(s), passThreshold=${section.passThreshold}`,
    );
  }
  for (const warning of result.warnings) {
    console.log(`  warning: ${warning}`);
  }
}

// ── Entry point ───────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);
  const commit = args.includes("--commit");
  const dirArg = args.find((a) => a.startsWith("--dir="));
  const dir = dirArg
    ? path.resolve(dirArg.slice("--dir=".length))
    : path.resolve(__dirname, "factory-templates");

  if (!fs.existsSync(dir)) {
    console.error(`Source folder not found: ${dir}`);
    console.error(
      `Put the 10 checksheet .xlsx files there, or pass --dir=<folder>.`,
    );
    process.exitCode = 1;
    return;
  }

  const results: FileResult[] = [];

  for (const {
    processCategory,
    templateName,
    keyword,
  } of PROCESS_CATEGORY_FILE_KEYWORDS) {
    const filePath = findSourceFile(dir, keyword);
    if (!filePath) {
      results.push({
        processCategory,
        templateName,
        filePath: "(not found)",
        sections: [],
        warnings: [],
        error: `No .xlsx file in ${dir} matched keyword "${keyword}"`,
      });
      continue;
    }
    results.push(processFile(filePath, processCategory, templateName));
  }

  for (const result of results) printReport(result);

  const ok = results.filter((r) => !r.error);
  const failed = results.filter((r) => r.error);

  console.log(
    `\n${ok.length}/${results.length} file(s) parsed cleanly, ${failed.length} failed.`,
  );

  if (!commit) {
    console.log(
      "\nDry run only — re-run with --commit to write these templates.",
    );
    return;
  }

  if (failed.length > 0) {
    console.log(
      "\nNot committing: fix the failed file(s) above first (a partial import would leave some categories without a template).",
    );
    process.exitCode = 1;
    return;
  }

  for (const result of ok) {
    const existing = await listFactoryAuditTemplates({
      processCategory: result.processCategory,
    });
    if (existing.length > 0) {
      console.log(
        `Skipped "${result.processCategory}": a template already exists for it.`,
      );
      continue;
    }
    await createFactoryAuditTemplate({
      processCategory: result.processCategory,
      name: result.templateName,
      sections: result.sections,
    });
    console.log(`Created DRAFT template for "${result.processCategory}".`);
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => process.exit());
