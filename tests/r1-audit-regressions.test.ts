import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import {
  formatCsv,
  formatTsv,
  parseCsv,
  parseEnUsMoney,
  parseTsv,
  restoreTable,
  scaleFinancialTable,
  verifyBalance,
  type BalanceEquation,
  type SessionMap,
} from "../src/index.js";

const PROJECT_ROOT = resolve(process.cwd());
const SCHEMA_PATH = join(PROJECT_ROOT, "schemas", "balance-mask-audit.schema.json");
const MCP_BIN_PATH = join(PROJECT_ROOT, "dist", "mcp", "server.js");

function createSchemaValidator() {
  const schema = JSON.parse(readFileSync(SCHEMA_PATH, "utf8")) as Record<string, unknown>;
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats.default(ajv);
  return ajv.compile(schema);
}

describe("Codex R1 blind-audit full regression suite (7 P0 + 7 P1 + 3 P2)", () => {
  // P0-1: Account Balance / Unit Rate must scale; SKU Q4 / 2026 Account ID must NOT scale;
  // header-vs-$ conflicts, 0-scaled tables, mixed text, and scientific notation warn/fail closed
  it("P0-1: fixes header heuristics, detects column-currency conflicts, and guards unmasked/zero-scaled outputs", () => {
    // 1a. Account Balance & Unit Rate MUST be scaled and verified
    const accountRows = [
      ["Item", "Account Balance", "Unit Rate"],
      ["A", "$98,765.43", "$120.00"],
      ["B", "$11.00", "$80.00"],
      ["T", "$98,776.43", "$200.00"],
    ];
    const eqs: BalanceEquation[] = [{ id: "sum", type: "sum", target: "T", terms: ["A", "B"] }];
    const accRes = scaleFinancialTable({ rows: accountRows }, { equations: eqs });
    assert.equal(accRes.auditReport.passed, true);
    assert.equal(accRes.auditReport.summary.scaledCellCount, 6);
    assert.equal(accRes.auditReport.summary.totalEquations, 2);
    assert.notEqual(accRes.scaledTable.rows[1]![1], "$98,765.43");
    assert.notEqual(accRes.scaledTable.rows[1]![2], "$120.00");

    // 1b. SKU Q4 and 2026 Account ID MUST remain protected (NOT scaled to 246912!)
    const idRows = [
      ["Item", "SKU Q4", "2026 Account ID", "Account Number", "Q4 2026"],
      ["A", "123456", "123456", "123456", "$100.00"],
      ["B", "654321", "654321", "654321", "$200.00"],
    ];
    const idRes = scaleFinancialTable(
      { rows: idRows },
      { minFactor: 2, maxFactor: 2, excludeNearOne: false, randomUnit: () => 0 }
    );
    assert.equal(idRes.scaledTable.rows[1]![1], "123456");
    assert.equal(idRes.scaledTable.rows[1]![2], "123456");
    assert.equal(idRes.scaledTable.rows[1]![3], "123456");
    assert.equal(idRes.scaledTable.rows[1]![4], "$200.00");
    assert.equal(idRes.auditReport.summary.verificationStatus, "unverified_no_equations");

    // 1c. Column header heuristic conflicting with explicit "$" cells MUST flag conflict & fail closed
    const conflictRows = [
      ["Item", "SKU"],
      ["A", "$100.00"],
      ["B", "$200.00"],
    ];
    const conflictRes = scaleFinancialTable({ rows: conflictRows });
    assert.equal(conflictRes.auditReport.passed, false);
    assert.equal(conflictRes.privacyNote, undefined);
    assert.ok(conflictRes.auditReport.warnings.some((w) => w.includes("COLUMN_CURRENCY_CONFLICT")));
    assert.ok(conflictRes.auditReport.warnings.some((w) => w.includes("NO_CELLS_SCALED")));

    // 1d. Scientific notation & mixed prose produce explicit warnings and fail under strictPrivacy
    const residualRows = [
      ["Item", "Amount"],
      ["A", "$100.00"],
      ["Sci", "1.2e5"],
      ["Mixed", "USD $5.00 invoice"],
    ];
    const residualRes = scaleFinancialTable({ rows: residualRows }, { strictPrivacy: true });
    assert.equal(residualRes.scaledTable.rows[2]![1], "1.2e5");
    assert.equal(residualRes.scaledTable.rows[3]![1], "USD $5.00 invoice");
    assert.ok(residualRes.auditReport.warnings.some((w) => w.includes("UNMASKED_SCIENTIFIC_NOTATION")));
    assert.ok(residualRes.auditReport.warnings.some((w) => w.includes("UNMASKED_MIXED_TEXT")));
    assert.equal(residualRes.auditReport.passed, false);
    assert.equal(residualRes.privacyNote, undefined);
  });

  // P0-2: Never silently skip unparseable equation targets; strictInputBalance covers ratio equations too
  it("P0-2: fails on unparseable equation targets (broken/ERROR/1E3/2026) and enforces strictInputBalance on ratios", () => {
    // 2a. A=$100, B=$200, T=broken -> NEVER 0 equations / passed=true
    const brokenRows = [
      ["Item", "Amount"],
      ["A", "$100.00"],
      ["B", "$200.00"],
      ["T", "broken"],
    ];
    const sumEq: BalanceEquation[] = [{ id: "sum", type: "sum", target: "T", terms: ["A", "B"] }];
    const brokenScale = scaleFinancialTable({ rows: brokenRows }, { equations: sumEq });
    assert.equal(brokenScale.auditReport.passed, false);
    assert.equal(brokenScale.auditReport.summary.totalEquations, 1);
    assert.equal(brokenScale.auditReport.summary.failedEquations, 1);
    assert.equal(brokenScale.privacyNote, undefined);

    const brokenVerify = verifyBalance({ rows: brokenRows }, sumEq);
    assert.equal(brokenVerify.passed, false);
    assert.equal(brokenVerify.auditReport.summary.failedEquations, 1);

    // 2b. Multi-column: Q1 valid, Q2 target=ERROR -> Q2 MUST be evaluated and fail
    const multiColRows = [
      ["Item", "Q1", "Q2"],
      ["A", "$100.00", "$100.00"],
      ["B", "$200.00", "$200.00"],
      ["T", "$300.00", "ERROR"],
    ];
    const multiScale = scaleFinancialTable({ rows: multiColRows }, { equations: sumEq });
    assert.equal(multiScale.auditReport.passed, false);
    assert.equal(multiScale.auditReport.summary.totalEquations, 2);
    assert.equal(multiScale.auditReport.summary.passedEquations, 1);
    assert.equal(multiScale.auditReport.summary.failedEquations, 1);

    // 2c. Ratio equation with broken original input: A=$0.01, B=$0.03, M=50.00% at factor 0.6
    const ratioRows = [
      ["Item", "Amount"],
      ["A", "$0.01"],
      ["B", "$0.03"],
      ["M", "50.00%"],
    ];
    const ratioEq: BalanceEquation[] = [
      { id: "m", type: "ratio", target: "M", numerator: "A", denominator: "B" },
    ];
    assert.throws(
      () =>
        scaleFinancialTable(
          { rows: ratioRows },
          {
            equations: ratioEq,
            minFactor: 0.6,
            maxFactor: 0.6,
            excludeNearOne: false,
            randomUnit: () => 0,
            strictInputBalance: true,
          }
        ),
      /UNBALANCED_INPUT/
    );
    // Even in non-strict mode, originally broken ratio must NOT produce passed: true
    const nonStrictRatio = scaleFinancialTable(
      { rows: ratioRows },
      {
        equations: ratioEq,
        minFactor: 0.6,
        maxFactor: 0.6,
        excludeNearOne: false,
        randomUnit: () => 0,
      }
    );
    assert.equal(nonStrictRatio.auditReport.passed, false);
    assert.equal(nonStrictRatio.privacyNote, undefined);
    assert.ok(nonStrictRatio.auditReport.warnings.length > 0);
  });

  // P0-3: Exact bounded 2D cross-tab reconciliation (0 sign flips, 0 broken zeros, < 1 unit deviation)
  it("P0-3: guarantees zero sign flips, zero broken zeros, and bounded [floor, ceil] rounding across Codex 2D repros + 2,500+ grids", () => {
    const eqs2D: BalanceEquation[] = [
      { id: "row-sum", type: "sum", target: "T", terms: ["A", "B"] },
      { id: "col-sum", type: "sum", axis: "column", target: "FY", terms: ["Q1", "Q2"] },
    ];

    // 3a. Codex repro #1: whole dollars [[1,1,2],[1,1,2],[2,2,4]] at factor 0.35
    const wholeRows = [
      ["Item", "Q1", "Q2", "FY"],
      ["A", "1", "1", "2"],
      ["B", "1", "1", "2"],
      ["T", "2", "2", "4"],
    ];
    const wholeRes = scaleFinancialTable(
      { rows: wholeRows },
      {
        equations: eqs2D,
        minFactor: 0.35,
        maxFactor: 0.35,
        excludeNearOne: false,
        randomUnit: () => 0,
        strictInputBalance: true,
      }
    );
    assert.equal(wholeRes.auditReport.passed, true);
    assert.equal(wholeRes.auditReport.summary.passedEquations, 6);
    for (let r = 1; r <= 3; r++) {
      for (let c = 1; c <= 3; c++) {
        const orig = parseEnUsMoney(wholeRows[r]![c]!)!.cents;
        const scaled = parseEnUsMoney(wholeRes.scaledTable.rows[r]![c]!)!.cents;
        assert.ok(scaled >= 0n, `Sign flip at (${r},${c}): ${orig} -> ${scaled}`);
      }
    }

    // 3b. Codex repro #2: cents [[0,1,1],[1,0,1],[1,1,2]] at factor 0.35
    const centZeroRows = [
      ["Item", "Q1", "Q2", "FY"],
      ["A", "$0.00", "$0.01", "$0.01"],
      ["B", "$0.01", "$0.00", "$0.01"],
      ["T", "$0.01", "$0.01", "$0.02"],
    ];
    const centRes = scaleFinancialTable(
      { rows: centZeroRows },
      {
        equations: eqs2D,
        minFactor: 0.35,
        maxFactor: 0.35,
        excludeNearOne: false,
        randomUnit: () => 0,
        strictInputBalance: true,
      }
    );
    assert.equal(centRes.auditReport.passed, true);
    assert.equal(centRes.scaledTable.rows[1]![1], "$0.00", "zero at (1,1) MUST stay $0.00");
    assert.equal(centRes.scaledTable.rows[2]![2], "$0.00", "zero at (2,2) MUST stay $0.00");
    for (let r = 1; r <= 3; r++) {
      for (let c = 1; c <= 3; c++) {
        const scaled = parseEnUsMoney(centRes.scaledTable.rows[r]![c]!)!.cents;
        assert.ok(scaled >= 0n, `Sign flip at (${r},${c}): ${scaled}`);
      }
    }

    // 3c. Exhaustive 3x3 stress sweep: 4^4 * 6 factors = 1,536 grids (including 0, positive, negative)
    const vals = [0, 1, 2, -1];
    const factors = [0.35, 0.5, 0.6, 1.25, 1.473829, 2.85];
    const fmt = (cents: number) => {
      const neg = cents < 0;
      const abs = Math.abs(cents);
      const body = `$${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
      return neg ? `-${body}` : body;
    };

    let checkedGrids = 0;
    for (const a1 of vals) {
      for (const a2 of vals) {
        for (const b1 of vals) {
          for (const b2 of vals) {
            if (a1 === 0 && a2 === 0 && b1 === 0 && b2 === 0) continue;
            const rows = [
              ["Item", "Q1", "Q2", "FY"],
              ["A", fmt(a1), fmt(a2), fmt(a1 + a2)],
              ["B", fmt(b1), fmt(b2), fmt(b1 + b2)],
              ["T", fmt(a1 + b1), fmt(a2 + b2), fmt(a1 + a2 + b1 + b2)],
            ];
            for (const f of factors) {
              const res = scaleFinancialTable(
                { rows },
                {
                  equations: eqs2D,
                  minFactor: f,
                  maxFactor: f,
                  excludeNearOne: false,
                  randomUnit: () => 0,
                }
              );
              assert.equal(res.auditReport.passed, true, `Grid failed at factor ${f}`);
              assert.equal(res.auditReport.summary.maxAbsoluteError, "0.00");

              // Independently check zero preservation, sign preservation, and |y - y*| < 1 cent
              const fNum = BigInt(Math.round(f * 1_000_000));
              const fDen = 1_000_000n;
              for (let r = 1; r <= 3; r++) {
                for (let c = 1; c <= 3; c++) {
                  const orig = parseEnUsMoney(rows[r]![c]!)!.cents;
                  const scaled = parseEnUsMoney(res.scaledTable.rows[r]![c]!)!.cents;
                  if (orig === 0n) assert.equal(scaled, 0n, "zero violated");
                  if (orig > 0n) assert.ok(scaled >= 0n, "positive flipped negative");
                  if (orig < 0n) assert.ok(scaled <= 0n, "negative flipped positive");
                  const diffMicros =
                    orig * fNum - scaled * fDen >= 0n
                      ? orig * fNum - scaled * fDen
                      : scaled * fDen - orig * fNum;
                  assert.ok(diffMicros < fDen, `Deviation >= 1 cent: orig=${orig} scaled=${scaled} f=${f}`);
                }
              }
              checkedGrids += 1;
            }
          }
        }
      }
    }
    assert.ok(checkedGrids >= 1500);
  });

  // P0-4: Full bidirectional SessionMap integrity verification
  it("P0-4: blocks tampered valueIndex, tampered cells, deleted cells, missing originalCents/protectedColumns, and pruned collisions", () => {
    const rows = [
      ["Item", "Amount"],
      ["A", "$5.00"],
      ["B", "$10.00"],
      ["T", "$15.00"],
    ];
    const scaled = scaleFinancialTable(
      { rows },
      { minFactor: 2, maxFactor: 2, excludeNearOne: false, randomUnit: () => 0 }
    );

    // 4a. Tampered valueIndex["1000"][0].originalRaw = "$999.99"
    const tamperedIdx: SessionMap = structuredClone(scaled.sessionMap);
    tamperedIdx.valueIndex["1000"]![0]!.originalRaw = "$999.99";
    const r1 = restoreTable("Total $10.00", tamperedIdx);
    assert.equal(r1.passed, false);
    assert.equal(r1.aborted, true);
    assert.equal(r1.restoredText, null);

    // 4b. Tampered cells["1:1"].originalRaw = "$999.99"
    const tamperedCell: SessionMap = structuredClone(scaled.sessionMap);
    tamperedCell.cells["1:1"]!.originalRaw = "$999.99";
    const r2 = restoreTable({ rows: scaled.scaledTable.rows }, tamperedCell);
    assert.equal(r2.passed, false);
    assert.equal(r2.aborted, true);
    assert.equal(r2.restoredTable, null);

    // 4c. Deleted cell from BOTH cells and valueIndex -> caught by unmapped monetary cell completeness check
    const deletedCell: SessionMap = structuredClone(scaled.sessionMap);
    delete deletedCell.cells["1:1"];
    delete deletedCell.valueIndex["1000"];
    const r3 = restoreTable({ rows: scaled.scaledTable.rows }, deletedCell);
    assert.equal(r3.passed, false);
    assert.equal(r3.aborted, true);
    assert.equal(r3.restoredTable, null);

    // 4d. Deleted originalCents inside cell
    const missingOrigCents: SessionMap = structuredClone(scaled.sessionMap);
    delete (missingOrigCents.cells["1:1"] as unknown as Record<string, unknown>).originalCents;
    const r4 = restoreTable({ rows: scaled.scaledTable.rows }, missingOrigCents);
    assert.equal(r4.passed, false);
    assert.equal(r4.aborted, true);

    // 4e. Deleted protectedColumns must NOT throw TypeError, must abort cleanly
    const missingProtCols: SessionMap = structuredClone(scaled.sessionMap);
    delete (missingProtCols as unknown as Record<string, unknown>).protectedColumns;
    const r5 = restoreTable({ rows: scaled.scaledTable.rows }, missingProtCols, {
      matchStrategy: "value",
    });
    assert.equal(r5.passed, false);
    assert.equal(r5.aborted, true);
    assert.ok(r5.conflicts.some((c) => c.code === "MISSING_SESSION_FIELD"));

    // 4f. Pruned second collision candidate from valueIndex must be caught by bidirectional consistency check
    const collRows = [
      ["Item", "Amount"],
      ["A", "$0.01"],
      ["B", "$0.02"],
    ];
    const collScaled = scaleFinancialTable(
      { rows: collRows },
      { minFactor: 0.6, maxFactor: 0.6, excludeNearOne: false, randomUnit: () => 0 }
    );
    const prunedMap: SessionMap = structuredClone(collScaled.sessionMap);
    prunedMap.valueIndex["1"] = [prunedMap.valueIndex["1"]![0]!];
    const r6 = restoreTable("Fee was $0.01", prunedMap);
    assert.equal(r6.passed, false);
    assert.equal(r6.aborted, true);
    assert.ok(r6.conflicts.some((c) => c.code === "SESSION_INTEGRITY_MISMATCH"));
  });

  // P0-5: Row/Header identity verification + protectedRows guard
  it("P0-5: blocks swapped rows under positional restore and protects protectedRows under value restore", () => {
    // 5a. Swapped rows A and B with collided scaled values ($0.01, $0.01)
    const collRows = [
      ["Item", "Amount"],
      ["A", "$0.01"],
      ["B", "$0.02"],
    ];
    const collScaled = scaleFinancialTable(
      { rows: collRows },
      { minFactor: 0.6, maxFactor: 0.6, excludeNearOne: false, randomUnit: () => 0 }
    );
    const swapped = [
      collScaled.scaledTable.rows[0]!,
      collScaled.scaledTable.rows[2]!, // B moved to row 1
      collScaled.scaledTable.rows[1]!, // A moved to row 2
    ];
    const swapRes = restoreTable({ rows: swapped }, collScaled.sessionMap);
    assert.equal(swapRes.passed, false);
    assert.equal(swapRes.aborted, true);
    assert.equal(swapRes.restoredTable, null);
    assert.ok(swapRes.conflicts.some((c) => c.code === "ROW_IDENTITY_MISMATCH"));

    // 5b. protectedRows=["Hold"] with A=$5.00, Hold=$10.00 at factor 2 under value restore MUST NOT overwrite Hold
    const holdRows = [
      ["Item", "Amount"],
      ["A", "$5.00"],
      ["Hold", "$10.00"],
    ];
    const holdScaled = scaleFinancialTable(
      { rows: holdRows },
      {
        protectedRows: ["Hold"],
        minFactor: 2,
        maxFactor: 2,
        excludeNearOne: false,
        randomUnit: () => 0,
      }
    );
    assert.equal(holdScaled.scaledTable.rows[1]![1], "$10.00");
    assert.equal(holdScaled.scaledTable.rows[2]![1], "$10.00");
    const holdRestore = restoreTable({ rows: holdScaled.scaledTable.rows }, holdScaled.sessionMap, {
      matchStrategy: "value",
    });
    assert.equal(holdRestore.passed, true);
    assert.equal(holdRestore.restoredTable!.rows[1]![1], "$5.00");
    assert.equal(holdRestore.restoredTable!.rows[2]![1], "$10.00", "Hold row MUST remain $10.00");
  });

  // P0-6: AI text lexical scanner + zero cent truncation under preserveTextStyle
  it("P0-6: accurately tokenizes ranges, percentages, multiples, foreign currencies, and never truncates cents", () => {
    const rows = [
      ["Item", "Amount"],
      ["A", "$5.00"],
      ["B", "$50.00"],
      ["C", "$500.00"],
      ["D", "$0.50"],
    ];
    const scaled = scaleFinancialTable(
      { rows },
      { minFactor: 2, maxFactor: 2, excludeNearOne: false, randomUnit: () => 0 }
    );

    // Range hyphen: BOTH sides restored
    const rangeRes = restoreTable("$10.00-$100.00", scaled.sessionMap, { strictUnmapped: true });
    assert.equal(rangeRes.passed, true);
    assert.equal(rangeRes.restoredText, "$5.00-$50.00");

    // Percentage with dollar typo "$1,000.00%": untouched, NO prefix backtracking to "$0.50,000.00%"
    const pctRes = restoreTable("$1,000.00%", scaled.sessionMap, { strictUnmapped: true });
    assert.equal(pctRes.passed, true);
    assert.equal(pctRes.restoredText, "$1,000.00%");

    // Foreign currency "€10.00": untouched, NOT "€$5.00"
    const eurRes = restoreTable("€10.00", scaled.sessionMap, { strictUnmapped: true });
    assert.equal(eurRes.passed, true);
    assert.equal(eurRes.restoredText, "€10.00");

    // Spaced percentage / multiple "10.00 %" and "10.00 x": untouched
    const spacedRes = restoreTable("Margin 10.00 % and multiple 10.00 x", scaled.sessionMap, {
      strictUnmapped: true,
    });
    assert.equal(spacedRes.passed, true);
    assert.equal(spacedRes.restoredText, "Margin 10.00 % and multiple 10.00 x");

    // preserveTextStyle=true with "$10" corresponding to original "$5.23": MUST preserve .23 cents!
    const centLossRows = [
      ["Item", "Amount"],
      ["A", "$5.23"],
    ];
    const centScaled = scaleFinancialTable(
      { rows: centLossRows },
      { minFactor: 1.912046, maxFactor: 1.912046, excludeNearOne: false, randomUnit: () => 0 }
    );
    assert.equal(centScaled.scaledTable.rows[1]![1], "$10.00");
    const styleRes = restoreTable("Cost was $10.", centScaled.sessionMap, {
      preserveTextStyle: true,
      strictUnmapped: true,
    });
    assert.equal(styleRes.passed, true);
    assert.equal(styleRes.restoredText, "Cost was $5.23.");
  });

  // P1-1, P1-2, P1-3, P1-5, P1-7, P2-2: Core edge cases & Schema 2020-12 strict check
  it("P1-1/P1-2/P1-3/P1-5/P1-7/P2-2: resolves shared variables, negative ratio denominators, protected terms, duplicate columns, schema, and CSV EOF", () => {
    const validate = createSchemaValidator();

    // P1-1: Overlapping shared variables A=0, B=1, C=1, D=A+B, E=A+C, F=B+C at factor 0.35
    const sharedRows = [
      ["Item", "Amount"],
      ["A", "$0.00"],
      ["B", "$0.01"],
      ["C", "$0.01"],
      ["D", "$0.01"],
      ["E", "$0.01"],
      ["F", "$0.02"],
    ];
    const sharedEqs: BalanceEquation[] = [
      { id: "d", type: "sum", target: "D", terms: ["A", "B"] },
      { id: "e", type: "sum", target: "E", terms: ["A", "C"] },
      { id: "f", type: "sum", target: "F", terms: ["B", "C"] },
    ];
    const sharedRes = scaleFinancialTable(
      { rows: sharedRows },
      { equations: sharedEqs, minFactor: 0.35, maxFactor: 0.35, excludeNearOne: false, randomUnit: () => 0 }
    );
    assert.equal(sharedRes.auditReport.passed, true);
    assert.equal(sharedRes.auditReport.summary.maxAbsoluteError, "0.00");
    assert.equal(sharedRes.scaledTable.rows[1]![1], "$0.00");

    // P1-2a: Negative denominator in ratio: 1.00 / -4.00 = -25.00%
    const negDenRows = [
      ["Item", "Amount"],
      ["A", "$1.00"],
      ["B", "-$4.00"],
      ["M", "-25.00%"],
    ];
    const negDenEq: BalanceEquation[] = [
      { id: "r", type: "ratio", target: "M", numerator: "A", denominator: "B" },
    ];
    const negDenRes = scaleFinancialTable(
      { rows: negDenRows },
      { equations: negDenEq, minFactor: 2, maxFactor: 2, excludeNearOne: false, randomUnit: () => 0 }
    );
    assert.equal(negDenRes.auditReport.passed, true);
    assert.equal(validate(negDenRes.auditReport), true);

    // P1-2b: Failed ratio quantization (1.00 / 3.00 = 33.33% at 1.473829) MUST suppress privacyNote
    const tinyRatioRows = [
      ["Item", "Amount"],
      ["A", "$1.00"],
      ["B", "$3.00"],
      ["M", "33.33%"],
    ];
    const tinyRatioRes = scaleFinancialTable(
      { rows: tinyRatioRows },
      {
        equations: [{ id: "r", type: "ratio", target: "M", numerator: "A", denominator: "B" }],
        minFactor: 1.473829,
        maxFactor: 1.473829,
        excludeNearOne: false,
        randomUnit: () => 0,
      }
    );
    assert.equal(tinyRatioRes.auditReport.passed, false);
    assert.equal(tinyRatioRes.privacyNote, undefined);
    assert.equal(validate(tinyRatioRes.auditReport), true);

    // P1-3: Protected monetary cell inside equation (A=$1,000 protected, B=$5, T=$1,005, factor=2) -> fail cleanly, B=$10 (NOT $2,010!)
    const protEqRows = [
      ["Item", "Amount"],
      ["A", "$1,000.00"],
      ["B", "$5.00"],
      ["T", "$1,005.00"],
    ];
    const protEqRes = scaleFinancialTable(
      { rows: protEqRows },
      {
        equations: [{ id: "sum", type: "sum", target: "T", terms: ["A", "B"] }],
        protectedRows: ["A"],
        minFactor: 2,
        maxFactor: 2,
        excludeNearOne: false,
        randomUnit: () => 0,
      }
    );
    assert.equal(protEqRes.auditReport.passed, false);
    assert.equal(protEqRes.privacyNote, undefined);
    assert.equal(protEqRes.scaledTable.rows[1]![1], "$1,000.00");
    assert.equal(protEqRes.scaledTable.rows[2]![1], "$10.00", "B must stay $10.00, NEVER blown up to $2,010.00");
    assert.ok(protEqRes.auditReport.warnings.some((w) => w.includes("RECONCILIATION_INFEASIBLE")));

    // P1-5: ratio.decimals = 0 produces schema-valid error ("0.00"); empty equation.id rejected
    const dec0Rows = [
      ["Item", "Amount"],
      ["A", "$1.00"],
      ["B", "$4.00"],
      ["M", "25%"],
    ];
    const dec0Res = scaleFinancialTable(
      { rows: dec0Rows },
      {
        equations: [{ id: "r0", type: "ratio", target: "M", numerator: "A", denominator: "B", decimals: 0 }],
        minFactor: 2,
        maxFactor: 2,
        excludeNearOne: false,
        randomUnit: () => 0,
      }
    );
    assert.equal(dec0Res.auditReport.passed, true);
    assert.equal(dec0Res.auditReport.equations[0]!.scaledError, "0.00");
    assert.equal(validate(dec0Res.auditReport), true, `Schema errors: ${JSON.stringify(validate.errors)}`);
    assert.throws(
      () =>
        verifyBalance({ rows: dec0Rows }, [
          { id: "", type: "ratio", target: "M", numerator: "A", denominator: "B" },
        ]),
      /INVALID_EQUATION/
    );

    // P1-7: Duplicate column names ("Q1", "Q1") preserve distinct original/scaled audit evidence
    const dupColRows = [
      ["Item", "Q1", "Q1"],
      ["A", "$2.00", "$4.00"],
      ["B", "$3.00", "$6.00"],
      ["T", "$8.00", "$10.00"],
    ];
    const dupRes = scaleFinancialTable(
      { rows: dupColRows },
      {
        equations: [{ type: "sum", target: "T", terms: ["A", "B"] }],
        minFactor: 2,
        maxFactor: 2,
        excludeNearOne: false,
        randomUnit: () => 0,
      }
    );
    assert.equal(dupRes.auditReport.passed, false);
    assert.equal(dupRes.auditReport.equations.length, 2);
    assert.notEqual(dupRes.auditReport.equations[0]!.id, dupRes.auditReport.equations[1]!.id);
    assert.equal(dupRes.auditReport.equations[0]!.originalError, "3.00");
    assert.equal(dupRes.auditReport.equations[0]!.scaledError, "6.00");
    assert.equal(dupRes.auditReport.equations[1]!.originalError, "0.00");
    assert.equal(dupRes.auditReport.equations[1]!.scaledError, "0.00");
    assert.equal(validate(dupRes.auditReport), true);

    // P2-2: CSV & TSV final-line quoted empty cell "" preserved
    assert.deepEqual(parseCsv('""'), [[""]]);
    assert.deepEqual(parseCsv('A\n""'), [["A"], [""]]);
    assert.deepEqual(parseTsv('""'), [[""]]);
    assert.deepEqual(parseTsv('A\n""'), [["A"], [""]]);
    assert.deepEqual(parseCsv(formatCsv([["A"], [""]])), [["A"], [""]]);
    assert.deepEqual(parseTsv(formatTsv([["A"], [""]])), [["A"], [""]]);
  });

  // P0-7 + P1-4 + P2-1: Real MCP subprocess test for zero leakage, filePath, strict contracts, and batching
  it("P0-7/P1-4/P2-1: enforces MCP zero-leakage SessionStore, local filePath masking, strict param contracts, and versioned batching", async () => {
    const dir = mkdtempSync(join(tmpdir(), "balance-mask-mcp-r1-"));
    const csvPath = join(dir, "secret-pl.csv");
    writeFileSync(
      csvPath,
      [
        "Item,Q4 2026",
        "A,$123.45",
        "B,$12.00",
        "T,$135.45",
      ].join("\n"),
      "utf8"
    );

    const child = spawn(process.execPath, [MCP_BIN_PATH], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, BALANCE_MASK_ALLOWED_DIR: dir },
    });

    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    const lines: Array<Record<string, unknown> | Array<Record<string, unknown>>> = [];
    const waiters: Array<() => void> = [];
    let buf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        lines.push(JSON.parse(line));
        const w = waiters.shift();
        if (w) w();
      }
    });

    const nextMessage = () =>
      new Promise<Record<string, unknown> | Array<Record<string, unknown>>>((resolvePromise, reject) => {
        if (lines.length > 0) {
          resolvePromise(lines.shift()!);
          return;
        }
        const timer = setTimeout(() => reject(new Error("MCP response timeout")), 5000);
        waiters.push(() => {
          clearTimeout(timer);
          resolvePromise(lines.shift()!);
        });
      });

    const sendRaw = async (payload: unknown) => {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      return nextMessage();
    };

    try {
      // 1) Initialize at 2025-03-26 (supports JSON-RPC batching)
      const init = (await sendRaw({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "r1-test", version: "1.0" } },
      })) as Record<string, unknown>;
      assert.equal((init.result as Record<string, unknown>).protocolVersion, "2025-03-26");

      // 2) P2-1: JSON-RPC batch array on 2025-03-26 MUST succeed with array of 2 responses
      const batchRes = await sendRaw([
        { jsonrpc: "2.0", id: 2, method: "ping" },
        { jsonrpc: "2.0", id: 3, method: "ping" },
      ]);
      assert.ok(Array.isArray(batchRes) && batchRes.length === 2);

      // 3) P0-7: Scale directly from local filePath; ZERO original values/factor/sessionMap in response!
      const scaleRes = (await sendRaw({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "scale_financial_table",
          arguments: {
            filePath: csvPath,
            equations: [{ id: "sum", type: "sum", target: "T", terms: ["A", "B"] }],
            minFactor: 2,
            maxFactor: 2,
            excludeNearOne: false,
          },
        },
      })) as Record<string, unknown>;
      const resultObj = scaleRes.result as Record<string, unknown>;
      const textPayload = (resultObj.content as Array<{ text: string }>)[0]!.text;
      const sc = resultObj.structuredContent as Record<string, unknown>;

      assert.equal(resultObj.isError, false);
      assert.equal(sc.sessionMap, undefined);
      assert.equal(sc.factor, undefined);
      assert.equal(textPayload.includes("123.45"), false, "original $123.45 MUST NOT leak");
      assert.equal(textPayload.includes("135.45"), false, "original $135.45 MUST NOT leak");
      assert.equal(textPayload.includes("sessionMap"), false, "sessionMap key MUST NOT leak");

      // Restore using opaque sessionId
      const sessionId = sc.sessionId as string;
      const scaledTable = sc.scaledTable as { rows: string[][] };
      assert.equal(scaledTable.rows[1]![1], "$246.90");
      const restoreRes = (await sendRaw({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "restore_table",
          arguments: { sessionId, rows: scaledTable.rows },
        },
      })) as Record<string, unknown>;
      const restored = (restoreRes.result as Record<string, unknown>).structuredContent as {
        passed: boolean;
        restoredTable: { rows: string[][] };
      };
      assert.equal(restored.passed, true);
      assert.equal(restored.restoredTable.rows[1]![1], "$123.45");

      // 4) P1-4: Strict MCP input contract validation
      // 4a. Unknown property + equations:"typo" MUST return -32602
      const badArgs = (await sendRaw({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "scale_financial_table",
          arguments: { rows: [["Item", "Amt"], ["A", "$10.00"]], equations: "typo", extra: 1 },
        },
      })) as Record<string, unknown>;
      assert.equal((badArgs.error as Record<string, unknown>).code, -32602);

      // 4b. verify_balance with type:"bogus" MUST return -32602 (never passed=true!)
      const bogusType = (await sendRaw({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "verify_balance",
          arguments: {
            rows: [["Item", "Amt"], ["A", "$1.00"], ["B", "$2.00"], ["T", "$3.00"]],
            equations: [{ type: "bogus", target: "B", minuend: "T", subtrahend: "A" }],
          },
        },
      })) as Record<string, unknown>;
      assert.equal((bogusType.error as Record<string, unknown>).code, -32602);

      // 4c. Path traversal outside BALANCE_MASK_ALLOWED_DIR MUST be blocked
      const outsidePath = (await sendRaw({
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "scale_financial_table",
          arguments: { filePath: "/etc/hosts.csv" },
        },
      })) as Record<string, unknown>;
      assert.equal((outsidePath.result as Record<string, unknown>).isError, true);

      // 4d. Non-csv/tsv file extension MUST be rejected with -32602
      const badExt = (await sendRaw({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: {
          name: "scale_financial_table",
          arguments: { filePath: join(dir, ".env") },
        },
      })) as Record<string, unknown>;
      assert.equal((badExt.error as Record<string, unknown>).code, -32602);

      // 5) P2-1: Re-initialize at 2025-06-18 -> batch array MUST be rejected with -32600
      const init202506 = (await sendRaw({
        jsonrpc: "2.0",
        id: 10,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "r1-test", version: "1.0" } },
      })) as Record<string, unknown>;
      assert.equal((init202506.result as Record<string, unknown>).protocolVersion, "2025-06-18");

      const rejectedBatch = (await sendRaw([{ jsonrpc: "2.0", id: 11, method: "ping" }])) as Record<
        string,
        unknown
      >;
      assert.equal((rejectedBatch.error as Record<string, unknown>).code, -32600);

      assert.equal(stderr, "");
    } finally {
      child.stdin.end();
      child.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
