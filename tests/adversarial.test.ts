import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import {
  DEFAULT_PRIVACY_NOTE,
  parseEnUsMoney,
  restoreTable,
  scaleFinancialTable,
  verifyBalance,
  type BalanceEquation,
  type SessionMap,
} from "../src/index.js";

const PROJECT_ROOT = resolve(process.cwd());
const SCHEMA_PATH = join(PROJECT_ROOT, "schemas", "balance-mask-audit.schema.json");
const MCP_BIN_PATH = join(PROJECT_ROOT, "dist", "mcp", "server.js");

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (entry.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results;
}

describe("balance-mask adversarial verification suite (10 groups + Schema 2020-12)", () => {
  // 1) Accounting parentheses negative ($12,345.67) and trailing minus 12,345.67-
  it("1. handles accounting parentheses negatives and trailing-minus formats with 0.00 error and exact restore", () => {
    const rows = [
      ["Line Item", "Amount"],
      ["Gross Revenue", "$50,000.00"],
      ["Sales Returns", "($12,345.67)"],
      ["Discounts", "12,345.67-"],
      ["Bad Debt Provision", "-$1,000.00"],
      ["Net Revenue", "$24,308.66"],
    ];

    const equations: BalanceEquation[] = [
      {
        id: "net-revenue",
        type: "sum",
        target: "Net Revenue",
        terms: ["Gross Revenue", "Sales Returns", "Discounts", "Bad Debt Provision"],
      },
    ];

    const res = scaleFinancialTable({ rows }, { equations, randomUnit: () => 0.42 });

    // Format preservation checks
    const scaledReturns = res.scaledTable.rows[2]![1]!;
    const scaledDiscounts = res.scaledTable.rows[3]![1]!;
    const scaledBadDebt = res.scaledTable.rows[4]![1]!;

    assert.match(scaledReturns, /^\(\$\d{1,3}(?:,\d{3})*\.\d{2}\)$/, "preserves ($x,xxx.xx) style");
    assert.match(scaledDiscounts, /^\d{1,3}(?:,\d{3})*\.\d{2}-$/, "preserves x,xxx.xx- trailing minus");
    assert.match(scaledBadDebt, /^-\$\d{1,3}(?:,\d{3})*\.\d{2}$/, "preserves -$x,xxx.xx style");

    // Sign preservation checks
    assert.ok(parseEnUsMoney(scaledReturns)!.cents < 0n);
    assert.ok(parseEnUsMoney(scaledDiscounts)!.cents < 0n);
    assert.ok(parseEnUsMoney(scaledBadDebt)!.cents < 0n);

    // Balance verification strictly 0.00
    assert.equal(res.auditReport.passed, true);
    assert.equal(res.auditReport.summary.maxAbsoluteError, "0.00");
    const independent = verifyBalance({ rows: res.scaledTable.rows }, equations);
    assert.equal(independent.passed, true);
    assert.equal(independent.auditReport.summary.maxAbsoluteError, "0.00");

    // Exact table restoration
    const restored = restoreTable({ rows: res.scaledTable.rows }, res.sessionMap);
    assert.equal(restored.passed, true);
    assert.equal(restored.aborted, false);
    assert.deepEqual(restored.restoredTable!.rows, rows);
  });

  // 2) Rounding residual trap where naive rounding guarantees $0.01-$0.05 drift
  it("2. eliminates $0.01-$0.05 naive rounding drift across many small line items via Largest Remainder", () => {
    // 10 items of $10.01 = $100.10.
    // With factor = 1.500000:
    // Naive round($10.01 * 1.5) = round(15.015) = $15.02 * 10 = $150.20
    // Naive round($100.10 * 1.5) = $150.15 -> NAIVE DRIFT = $0.05!
    const rows: string[][] = [["Line Item", "Amount"]];
    const termNames: string[] = [];
    for (let i = 1; i <= 10; i++) {
      const name = `Expense Item ${i}`;
      termNames.push(name);
      rows.push([name, "$10.01"]);
    }
    rows.push(["Total Expenses", "$100.10"]);

    const equations: BalanceEquation[] = [
      { id: "sum-10-items", type: "sum", target: "Total Expenses", terms: termNames },
    ];

    // Confirm naive rounding indeed drifts by $0.05 at factor 1.5
    const naiveItemSum = 10 * Math.round(1001 * 1.5); // 15020 cents ($150.20)
    const naiveTotal = Math.round(10010 * 1.5); // 15015 cents ($150.15)
    assert.equal(naiveItemSum - naiveTotal, 5, "fixture must trigger $0.05 naive drift");

    // Force factor = 1.500000 via min/max bounds for exact reproduction, plus sweep 15 random factors
    const deterministic = scaleFinancialTable(
      { rows },
      {
        equations,
        minFactor: 1.5,
        maxFactor: 1.5,
        excludeNearOne: false,
        randomUnit: () => 0,
      }
    );

    assert.equal(deterministic.auditReport.passed, true);
    assert.equal(deterministic.auditReport.summary.maxAbsoluteError, "0.00");
    assert.equal(deterministic.scaledTable.rows[11]![1], "$150.15");
    // Half of the items should be $15.01 and half $15.02 so sum is exactly $150.15
    const itemAmounts = deterministic.scaledTable.rows.slice(1, 11).map((r) => r[1]);
    assert.equal(itemAmounts.filter((v) => v === "$15.01").length, 5);
    assert.equal(itemAmounts.filter((v) => v === "$15.02").length, 5);

    // Also verify across 15 fresh CSPRNG runs
    for (let run = 0; run < 15; run++) {
      const scaled = scaleFinancialTable({ rows }, { equations });
      assert.equal(scaled.auditReport.passed, true);
      assert.equal(scaled.auditReport.summary.maxAbsoluteError, "0.00");
    }
  });

  // 3) Multi-level accounting tree (Details -> Total Revenue / Total Expenses -> Net Operating Income -> Operating Margin %)
  it("3. reconciles multi-level P&L trees and 2D cross-tabs with 0.00 error including Operating Margin %", () => {
    const rows = [
      ["Line Item", "Q1 2026", "Q2 2026", "H1 2026"],
      ["Product Revenue", "$210,061.73", "$210,061.72", "$420,123.45"],
      ["Services Revenue", "$99,228.39", "$99,228.39", "$198,456.78"],
      ["Licensing Revenue", "$190,709.88", "$190,709.89", "$381,419.77"],
      ["Total Revenue", "$500,000.00", "$500,000.00", "$1,000,000.00"],
      ["COGS", "$156,172.83", "$156,172.84", "$312,345.67"],
      ["R&D", "$93,827.17", "$93,827.16", "$187,654.33"],
      ["SG&A", "$122,500.00", "$122,500.00", "$245,000.00"],
      ["Total Expenses", "$372,500.00", "$372,500.00", "$745,000.00"],
      ["Net Operating Income", "$127,500.00", "$127,500.00", "$255,000.00"],
      ["Operating Margin", "25.50%", "25.50%", "25.50%"],
    ];

    const equations: BalanceEquation[] = [
      {
        id: "total-revenue",
        type: "sum",
        target: "Total Revenue",
        terms: ["Product Revenue", "Services Revenue", "Licensing Revenue"],
      },
      {
        id: "total-expenses",
        type: "sum",
        target: "Total Expenses",
        terms: ["COGS", "R&D", "SG&A"],
      },
      {
        id: "net-operating-income",
        type: "diff",
        target: "Net Operating Income",
        minuend: "Total Revenue",
        subtrahend: "Total Expenses",
      },
      {
        id: "operating-margin",
        type: "ratio",
        target: "Operating Margin",
        numerator: "Net Operating Income",
        denominator: "Total Revenue",
      },
      {
        id: "h1-horizontal-sum",
        type: "sum",
        axis: "column",
        target: "H1 2026",
        terms: ["Q1 2026", "Q2 2026"],
      },
    ];

    for (let run = 0; run < 50; run++) {
      const res = scaleFinancialTable({ rows }, { equations });
      assert.equal(res.auditReport.passed, true, `Run ${run} failed: ${JSON.stringify(res.auditReport.equations.filter((e) => !e.passed))}`);
      assert.equal(res.auditReport.summary.maxAbsoluteError, "0.00");

      // Operating Margin cells untouched and strictly 0.00 error
      assert.equal(res.scaledTable.rows[10]![1], "25.50%");
      assert.equal(res.scaledTable.rows[10]![2], "25.50%");
      assert.equal(res.scaledTable.rows[10]![3], "25.50%");
      const marginAudits = res.auditReport.equations.filter((e) => e.type === "ratio");
      assert.equal(marginAudits.length, 3);
      for (const m of marginAudits) {
        assert.equal(m.scaledError, "0.00");
        assert.equal(m.passed, true);
      }

      // Independent verification passes
      const verified = verifyBalance({ rows: res.scaledTable.rows }, equations);
      assert.equal(verified.passed, true);
      assert.equal(verified.auditReport.summary.maxAbsoluteError, "0.00");
    }
  });

  // 4) Protect percentages, multiples, dates/quarters, EIN/ID/SKU, non-US currencies
  it("4. protects percentages, multiples, dates/quarters, EIN/SKU/ID codes, years, and non-USD cells untouched", () => {
    const rows = [
      ["Line Item", "EIN", "SKU", "Date", "Q4 2026", "Margin %", "Multiple"],
      ["Core SaaS", "12-3456789", "SKU-88412", "2026-Q4", "$120,000.00", "68.50%", "4.2x"],
      ["Enterprise", "98-7654321", "00123", "12/31/2026", "$80,000.00", "72.00%", "3.8X"],
      ["Year Reference", "12-3456789", "ID-2026", "2026-12-30", "2026", "(3.5%)", "1.5×"],
      ["Euro Memo", "12-3456789", "EUR-01", "FY2026", "€1,234.56", "0.00%", "2.5x"],
      ["Total USD", "12-3456789", "TOT-01", "Q4 2026", "$200,000.00", "70.00%", "4.0x"],
    ];

    const equations: BalanceEquation[] = [
      {
        id: "total-usd",
        type: "sum",
        target: "Total USD",
        terms: ["Core SaaS", "Enterprise"],
      },
    ];

    const res = scaleFinancialTable({ rows }, { equations });

    // Protected columns untouched
    for (let r = 1; r < rows.length; r++) {
      assert.equal(res.scaledTable.rows[r]![1], rows[r]![1], "EIN column untouched");
      assert.equal(res.scaledTable.rows[r]![2], rows[r]![2], "SKU column untouched");
      assert.equal(res.scaledTable.rows[r]![3], rows[r]![3], "Date column untouched");
      assert.equal(res.scaledTable.rows[r]![5], rows[r]![5], "Margin % column untouched");
      assert.equal(res.scaledTable.rows[r]![6], rows[r]![6], "Multiple column untouched");
    }

    // Protected cells inside monetary column Q4 2026 untouched
    assert.equal(res.scaledTable.rows[3]![4], "2026", "bare 4-digit year protected");
    assert.equal(res.scaledTable.rows[4]![4], "€1,234.56", "non-USD currency protected");

    // Monetary cells inside Q4 2026 WERE scaled and remain balanced
    assert.notEqual(res.scaledTable.rows[1]![4], "$120,000.00");
    assert.notEqual(res.scaledTable.rows[2]![4], "$80,000.00");
    assert.notEqual(res.scaledTable.rows[5]![4], "$200,000.00");
    assert.equal(res.auditReport.passed, true);
    assert.equal(res.auditReport.summary.maxAbsoluteError, "0.00");
  });

  // 5) Empty, 0.00, N/A, em-dash, and mixed-text cells
  it("5. preserves empty cells, 0.00, N/A, em-dash, and mixed-text cells without negative zero or corruption", () => {
    const rows = [
      ["Line Item", "Q4 2026", "Notes"],
      ["Subscription", "$45,000.00", "See note 4 ($1,200 deferred)"],
      ["Hardware", "—", "Discontinued in Q3"],
      ["Grants", "N/A", "Pending review"],
      ["Adjustments", "", "12 units @ $10"],
      ["Zero Reserve", "$0.00", "0.00"],
      ["Plain Zero", "0.00", "No activity"],
      ["Mixed Inside Amount", "Approx $500 / mo", "Estimate"],
      ["Total", "$45,000.00", "Reconciled"],
    ];

    const equations: BalanceEquation[] = [
      {
        id: "total-with-sentinels",
        type: "sum",
        target: "Total",
        terms: ["Subscription", "Hardware", "Grants", "Adjustments", "Zero Reserve", "Plain Zero"],
      },
    ];

    const res = scaleFinancialTable({ rows }, { equations });

    assert.equal(res.scaledTable.rows[2]![1], "—");
    assert.equal(res.scaledTable.rows[3]![1], "N/A");
    assert.equal(res.scaledTable.rows[4]![1], "");
    assert.equal(res.scaledTable.rows[5]![1], "$0.00");
    assert.equal(res.scaledTable.rows[6]![1], "0.00");
    assert.equal(res.scaledTable.rows[7]![1], "Approx $500 / mo");
    assert.equal(res.scaledTable.rows[1]![2], "See note 4 ($1,200 deferred)");
    assert.equal(res.scaledTable.rows[4]![2], "12 units @ $10");
    assert.equal(res.auditReport.passed, true);
    assert.equal(res.auditReport.summary.maxAbsoluteError, "0.00");
    assert.equal(res.privacyNote, DEFAULT_PRIVACY_NOTE);
  });

  // 6) Value collision & ambiguity guard + missing sessionMap field guard (NEVER fake green check)
  it("6. aborts silent overwrite on scaled value collisions, missing sessionMap fields, and cell mismatches", () => {
    // Force a real collision: $0.01 and $0.02 scaled by 0.25 -> round(0.25)=0 ($0.00) and round(0.50)=1 ($0.01)
    // Better: $0.03 and $0.04 scaled by 0.25 -> round(0.75)=1 ($0.01) and round(1.00)=1 ($0.01) -> BOTH become $0.01!
    const rows = [
      ["Line Item", "Amount"],
      ["Micro Fee A", "$0.03"],
      ["Micro Fee B", "$0.04"],
      ["Unique Revenue", "$500.00"],
    ];

    const scaled = scaleFinancialTable(
      { rows },
      {
        minFactor: 0.25,
        maxFactor: 0.25,
        excludeNearOne: false,
        randomUnit: () => 0,
      }
    );

    assert.equal(scaled.scaledTable.rows[1]![1], "$0.01");
    assert.equal(scaled.scaledTable.rows[2]![1], "$0.01");
    assert.equal(scaled.sessionMap.collisions.length, 1);
    assert.equal(scaled.auditReport.summary.collisionCount, 1);

    // 6a. AI text mentioning collided "$0.01" MUST abort and refuse silent overwrite
    const aiReplyWithCollision = `Micro fee was $0.01 while Unique Revenue was ${scaled.scaledTable.rows[3]![1]}.`;
    const conflictText = restoreTable(aiReplyWithCollision, scaled.sessionMap);
    assert.equal(conflictText.status, "conflict");
    assert.equal(conflictText.passed, false);
    assert.equal(conflictText.aborted, true);
    assert.equal(conflictText.restoredText, null);
    assert.equal(conflictText.conflicts[0]!.code, "VALUE_COLLISION");
    assert.deepEqual(conflictText.conflicts[0]!.candidates, ["$0.03", "$0.04"]);

    // 6b. Value-based table restore with collision MUST abort
    const conflictTable = restoreTable(
      { rows: scaled.scaledTable.rows },
      scaled.sessionMap,
      { matchStrategy: "value" }
    );
    assert.equal(conflictTable.status, "conflict");
    assert.equal(conflictTable.passed, false);
    assert.equal(conflictTable.aborted, true);
    assert.equal(conflictTable.restoredTable, null);
    assert.ok(conflictTable.conflicts.some((c) => c.code === "VALUE_COLLISION"));

    // 6c. Missing required field in sessionMap MUST abort with MISSING_SESSION_FIELD
    const brokenMap = { ...scaled.sessionMap } as Partial<SessionMap>;
    delete brokenMap.valueIndex;
    delete brokenMap.factorNumerator;
    const missingFieldRes = restoreTable(
      { rows: scaled.scaledTable.rows },
      brokenMap as SessionMap
    );
    assert.equal(missingFieldRes.status, "error");
    assert.equal(missingFieldRes.passed, false);
    assert.equal(missingFieldRes.aborted, true);
    assert.equal(missingFieldRes.restoredTable, null);
    assert.ok(missingFieldRes.conflicts.some((c) => c.code === "MISSING_SESSION_FIELD"));

    // 6d. Tampered table cell MUST abort with CELL_MISMATCH
    const tamperedRows = scaled.scaledTable.rows.map((r) => [...r]);
    tamperedRows[3]![1] = "$999.99";
    const mismatchRes = restoreTable({ rows: tamperedRows }, scaled.sessionMap);
    assert.equal(mismatchRes.status, "conflict");
    assert.equal(mismatchRes.passed, false);
    assert.equal(mismatchRes.aborted, true);
    assert.equal(mismatchRes.restoredTable, null);
    assert.equal(mismatchRes.conflicts[0]!.code, "CELL_MISMATCH");

    // 6e. Unmapped dollar amount in AI prose MUST NOT produce fake passed: true
    const aiReplyUnmapped = `Unique Revenue was ${scaled.scaledTable.rows[3]![1]} compared to an external $999.00 benchmark.`;
    const partialRes = restoreTable(aiReplyUnmapped, scaled.sessionMap);
    assert.equal(partialRes.status, "partial");
    assert.equal(partialRes.passed, false);
    assert.equal(partialRes.unmappedTokens.length, 1);
    assert.equal(partialRes.unmappedTokens[0]!.token, "$999.00");
    assert.equal(
      partialRes.restoredText,
      "Unique Revenue was $500.00 compared to an external $999.00 benchmark."
    );

    const strictUnmappedRes = restoreTable(aiReplyUnmapped, scaled.sessionMap, {
      strictUnmapped: true,
    });
    assert.equal(strictUnmappedRes.status, "conflict");
    assert.equal(strictUnmappedRes.aborted, true);
    assert.equal(strictUnmappedRes.restoredText, null);
  });

  // 7) Very large ($999,999,999.99) and very small ($0.03) amounts without floating-point precision loss
  it("7. preserves exact BigInt precision across $999,999,999.99 and $0.03 with zero float drift", () => {
    const rows = [
      ["Line Item", "FY2026"],
      ["Enterprise Core", "$999,999,999.99"],
      ["Micro Rounding Fee", "$0.03"],
      ["Grand Total", "$1,000,000,000.02"],
    ];

    const equations: BalanceEquation[] = [
      {
        id: "extreme-range-sum",
        type: "sum",
        target: "Grand Total",
        terms: ["Enterprise Core", "Micro Rounding Fee"],
      },
    ];

    // Test at high factor (2.849999) where 99999999999 * 2849999 > 2.8e17 > Number.MAX_SAFE_INTEGER (9.007e15)!
    const highRes = scaleFinancialTable(
      { rows },
      {
        minFactor: 2.849999,
        maxFactor: 2.849999,
        excludeNearOne: false,
        randomUnit: () => 0,
        equations,
      }
    );

    assert.equal(highRes.auditReport.passed, true);
    assert.equal(highRes.auditReport.summary.maxAbsoluteError, "0.00");
    // Exact BigInt check: 99_999_999_999 * 2_849_999 / 1_000_000 = 284_999_899_997.150001 -> 284_999_899_997 cents = $2,849,998,999.97
    // 3 * 2_849_999 / 1_000_000 = 8.549997 -> 9 cents = $0.09
    // Grand Total = 100_000_000_002 * 2_849_999 / 1_000_000 = 284_999_900_005.699998 -> 284_999_900_006 cents = $2,849,999,000.06
    assert.equal(highRes.scaledTable.rows[1]![1], "$2,849,998,999.97");
    assert.equal(highRes.scaledTable.rows[2]![1], "$0.09");
    assert.equal(highRes.scaledTable.rows[3]![1], "$2,849,999,000.06");

    // Test at default min factor (0.35): $0.03 stays non-zero ($0.01)
    const lowRes = scaleFinancialTable(
      { rows },
      {
        minFactor: 0.35,
        maxFactor: 0.35,
        excludeNearOne: false,
        randomUnit: () => 0,
        equations,
      }
    );
    assert.equal(lowRes.scaledTable.rows[2]![1], "$0.01");
    assert.equal(lowRes.auditReport.passed, true);
    assert.equal(lowRes.auditReport.summary.maxAbsoluteError, "0.00");

    // Exact restore
    const restored = restoreTable({ rows: highRes.scaledTable.rows }, highRes.sessionMap);
    assert.equal(restored.passed, true);
    assert.deepEqual(restored.restoredTable!.rows, rows);
  });

  // 8) CSPRNG randomness verification across consecutive calls (no fixed factor)
  it("8. generates cryptographically varied non-fixed scaling factors across consecutive invocations", () => {
    const rows = [
      ["Line Item", "Amount"],
      ["Revenue", "$100,000.00"],
    ];

    const factors = new Set<number>();
    const runs = 30;
    for (let i = 0; i < runs; i++) {
      const res = scaleFinancialTable({ rows });
      const f = res.sessionMap.factor;
      assert.ok(f >= 0.35 && f <= 2.85, `factor ${f} out of default [0.35, 2.85]`);
      assert.ok(f < 0.9 || f > 1.1, `factor ${f} fell inside excluded near-1 band [0.9, 1.1]`);
      factors.add(f);
    }

    assert.ok(
      factors.size >= 28,
      `Expected nearly all 30 CSPRNG factors to be unique, got only ${factors.size}`
    );
  });

  // 9) Real disk CSV & TSV export -> disk read-back -> verifyBalance -> cell-by-cell restore round-trip
  it("9. round-trips real CSV and TSV files written to and read back from disk cell-for-cell", () => {
    const rows = [
      ["Line Item", "Q4 2026", "Notes"],
      ["Product, Core", "$420,123.45", 'Quoted "primary" line'],
      ["Services & Support", "$198,456.78", "Standard"],
      ["Refunds", "($18,580.23)", "Accounting parens"],
      ["Total Net Revenue", "$600,000.00", "Exact sum"],
      ["Operating Costs", "450,000.00-", "Trailing minus"],
      ["Net Operating Income", "$150,000.00", "Sum with negative costs"],
      ["Operating Margin", "25.00%", "Protected ratio"],
    ];

    const equations: BalanceEquation[] = [
      {
        id: "net-rev",
        type: "sum",
        target: "Total Net Revenue",
        terms: ["Product, Core", "Services & Support", "Refunds"],
      },
      {
        id: "noi",
        type: "sum",
        target: "Net Operating Income",
        terms: ["Total Net Revenue", "Operating Costs"],
      },
      {
        id: "margin",
        type: "ratio",
        target: "Operating Margin",
        numerator: "Net Operating Income",
        denominator: "Total Net Revenue",
      },
    ];

    const res = scaleFinancialTable({ rows }, { equations });
    const dir = mkdtempSync(join(tmpdir(), "balance-mask-roundtrip-"));

    try {
      const csvPath = join(dir, "scaled.csv");
      const tsvPath = join(dir, "scaled.tsv");
      const mapPath = join(dir, "session-map.json");

      writeFileSync(csvPath, res.scaledTable.csv, "utf8");
      writeFileSync(tsvPath, res.scaledTable.tsv, "utf8");
      writeFileSync(mapPath, JSON.stringify(res.sessionMap, null, 2), "utf8");

      // Read back cold from disk
      const csvFromDisk = readFileSync(csvPath, "utf8");
      const tsvFromDisk = readFileSync(tsvPath, "utf8");
      const mapFromDisk = JSON.parse(readFileSync(mapPath, "utf8")) as SessionMap;

      // Verify balance directly from disk-read CSV & TSV
      const csvVerify = verifyBalance({ csv: csvFromDisk }, equations);
      assert.equal(csvVerify.passed, true);
      assert.equal(csvVerify.auditReport.summary.maxAbsoluteError, "0.00");

      const tsvVerify = verifyBalance({ tsv: tsvFromDisk }, equations);
      assert.equal(tsvVerify.passed, true);
      assert.equal(tsvVerify.auditReport.summary.maxAbsoluteError, "0.00");

      // Restore directly from disk-read CSV & TSV and compare every cell
      const csvRestore = restoreTable(csvFromDisk, mapFromDisk, { mode: "table", format: "csv" });
      assert.equal(csvRestore.passed, true);
      assert.deepEqual(csvRestore.restoredTable!.rows, rows);

      const tsvRestore = restoreTable(tsvFromDisk, mapFromDisk, { mode: "table", format: "tsv" });
      assert.equal(tsvRestore.passed, true);
      assert.deepEqual(tsvRestore.restoredTable!.rows, rows);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 10) Real local stdio MCP child process end-to-end test + static zero-network audit
  it("10. runs real local stdio MCP subprocess end-to-end and enforces zero network code in src/", async () => {
    // 10a. Static zero-network verification across all src/**/*.ts
    const srcFiles = collectTsFiles(join(PROJECT_ROOT, "src"));
    assert.ok(srcFiles.length >= 6);
    const forbiddenNetworkRe =
      /\b(?:fetch\s*\(|XMLHttpRequest|WebSocket|node:http|node:https|node:net|node:dgram|node:tls|node:dns|require\(['"](?:http|https|net|tls|dns)['"]\)|from\s+['"](?:http|https|net|tls|dns)['"])/;
    for (const file of srcFiles) {
      const content = readFileSync(file, "utf8");
      assert.equal(
        forbiddenNetworkRe.test(content),
        false,
        `Forbidden network API found in ${file}`
      );
    }

    // 10b. Spawn actual MCP stdio subprocess
    const child = spawn(process.execPath, [MCP_BIN_PATH], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    const pending = new Map<number, (msg: Record<string, unknown>) => void>();
    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let nlIdx: number;
      while ((nlIdx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nlIdx).trim();
        buffer = buffer.slice(nlIdx + 1);
        if (!line) continue;
        const parsed = JSON.parse(line) as Record<string, unknown>;
        const id = parsed.id as number;
        const resolver = pending.get(id);
        if (resolver) {
          pending.delete(id);
          resolver(parsed);
        }
      }
    });

    const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolvePromise, reject) => {
        const timer = setTimeout(() => reject(new Error(`MCP timeout on ${method}`)), 5000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolvePromise(msg);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });

    try {
      // 1) initialize
      const initRes = await rpc(1, "initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "adversarial-test", version: "1.0.0" },
      });
      const initResult = initRes.result as Record<string, unknown>;
      assert.equal(initResult.protocolVersion, "2025-03-26");
      assert.deepEqual(initResult.serverInfo, { name: "balance-mask", version: "0.1.0" });

      // 2) notification (must not emit response)
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

      // 3) tools/list
      const listRes = await rpc(2, "tools/list");
      const tools = ((listRes.result as Record<string, unknown>).tools as Array<{ name: string }>).map(
        (t) => t.name
      );
      assert.deepEqual(tools, ["scale_financial_table", "verify_balance", "restore_table"]);

      // 4) tools/call -> scale_financial_table
      const rows = [
        ["Line Item", "Q4 2026"],
        ["Revenue A", "$120,000.01"],
        ["Revenue B", "$80,000.02"],
        ["Total Revenue", "$200,000.03"],
        ["Expenses", "$140,000.03"],
        ["Net Income", "$60,000.00"],
        ["Net Margin", "30.00%"],
      ];
      const equations: BalanceEquation[] = [
        { id: "rev", type: "sum", target: "Total Revenue", terms: ["Revenue A", "Revenue B"] },
        { id: "ni", type: "diff", target: "Net Income", minuend: "Total Revenue", subtrahend: "Expenses" },
        { id: "margin", type: "ratio", target: "Net Margin", numerator: "Net Income", denominator: "Total Revenue" },
      ];

      const scaleRes = await rpc(3, "tools/call", {
        name: "scale_financial_table",
        arguments: { rows, equations },
      });
      const scaleRawText = ((scaleRes.result as Record<string, unknown>).content as Array<{ text: string }>)[0]!.text;
      const scaleContent = (scaleRes.result as Record<string, unknown>).structuredContent as {
        sessionId: string;
        scaledTable: { rows: string[][]; csv: string };
        auditReport: { passed: boolean; summary: { maxAbsoluteError: string }; equations: Array<Record<string, unknown>> };
        sessionMap?: unknown;
        factor?: unknown;
      };
      assert.equal((scaleRes.result as Record<string, unknown>).isError, false);
      assert.equal(scaleContent.auditReport.passed, true);
      assert.equal(scaleContent.auditReport.summary.maxAbsoluteError, "0.00");
      assert.match(scaleContent.sessionId, /^bm_sess_[0-9a-f]{32}$/);
      // P0-7: Zero original value or sessionMap/factor leakage over MCP
      assert.equal(scaleContent.sessionMap, undefined);
      assert.equal(scaleContent.factor, undefined);
      assert.equal(scaleRawText.includes("120,000.01"), false);
      assert.equal(scaleRawText.includes("200,000.03"), false);
      for (const eq of scaleContent.auditReport.equations) {
        assert.equal(eq.originalExpected, undefined);
        assert.equal(eq.originalActual, undefined);
        assert.equal(eq.originalError, undefined);
      }

      // 5) tools/call -> verify_balance
      const verifyRes = await rpc(4, "tools/call", {
        name: "verify_balance",
        arguments: { csv: scaleContent.scaledTable.csv, equations },
      });
      const verifyContent = (verifyRes.result as Record<string, unknown>).structuredContent as {
        passed: boolean;
        auditReport: { summary: { maxAbsoluteError: string } };
      };
      assert.equal(verifyContent.passed, true);
      assert.equal(verifyContent.auditReport.summary.maxAbsoluteError, "0.00");

      // 6) tools/call -> restore_table (AI prose restoration using opaque local sessionId)
      const scaledNetIncome = scaleContent.scaledTable.rows[5]![1]!;
      const scaledTotalRev = scaleContent.scaledTable.rows[3]![1]!;
      const restoreProseRes = await rpc(5, "tools/call", {
        name: "restore_table",
        arguments: {
          text: `Net Income was ${scaledNetIncome} on Total Revenue of ${scaledTotalRev} (30.00% margin).`,
          sessionId: scaleContent.sessionId,
        },
      });
      const restoreProseContent = (restoreProseRes.result as Record<string, unknown>)
        .structuredContent as { passed: boolean; restoredText: string };
      assert.equal((restoreProseRes.result as Record<string, unknown>).isError, false);
      assert.equal(restoreProseContent.passed, true);
      assert.equal(
        restoreProseContent.restoredText,
        "Net Income was $60,000.00 on Total Revenue of $200,000.03 (30.00% margin)."
      );

      // 7) tools/call -> restore_table (structured table restoration using opaque local sessionId)
      const restoreTableRes = await rpc(6, "tools/call", {
        name: "restore_table",
        arguments: {
          csv: scaleContent.scaledTable.csv,
          sessionId: scaleContent.sessionId,
        },
      });
      const restoreTableContent = (restoreTableRes.result as Record<string, unknown>)
        .structuredContent as { passed: boolean; restoredTable: { rows: string[][] } };
      assert.equal(restoreTableContent.passed, true);
      assert.deepEqual(restoreTableContent.restoredTable.rows, rows);

      // 8) tools/call -> restore_table with unknown sessionId must fail closed with isError: true
      const brokenMapRes = await rpc(7, "tools/call", {
        name: "restore_table",
        arguments: {
          csv: scaleContent.scaledTable.csv,
          sessionId: "bm_sess_00000000000000000000000000000000",
        },
      });
      assert.equal((brokenMapRes.result as Record<string, unknown>).isError, true);
      const brokenContent = (brokenMapRes.result as Record<string, unknown>)
        .structuredContent as { aborted: boolean; passed: boolean };
      assert.equal(brokenContent.aborted, true);
      assert.equal(brokenContent.passed, false);

      assert.equal(stderr, "", "MCP server must not emit unexpected stderr errors");
    } finally {
      child.stdin.end();
      child.kill();
    }
  });

  // Bonus: Strict JSON Schema Draft 2020-12 compliance verification
  it("11. validates schemas/balance-mask-audit.schema.json strictly under JSON Schema Draft 2020-12", () => {
    const schema = JSON.parse(readFileSync(SCHEMA_PATH, "utf8")) as {
      $schema: string;
      $id: string;
      examples: unknown[];
    };
    assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
    assert.equal(
      schema.$id,
      "https://raw.githubusercontent.com/xiaobaiworld/balance-mask/main/schemas/balance-mask-audit.schema.json"
    );

    const ajv = new Ajv2020({ strict: true, allErrors: true });
    addFormats.default(ajv);
    const validate = ajv.compile(schema);

    // Validate embedded examples
    assert.ok(Array.isArray(schema.examples) && schema.examples.length >= 1);
    for (const ex of schema.examples) {
      assert.equal(validate(ex), true, `Schema example invalid: ${JSON.stringify(validate.errors)}`);
    }

    // Validate real runtime auditReport from scaleFinancialTable & verifyBalance
    const rows = [
      ["Line Item", "Q4 2026"],
      ["A", "$100.01"],
      ["B", "$200.02"],
      ["Total", "$300.03"],
    ];
    const eqs: BalanceEquation[] = [{ id: "sum", type: "sum", target: "Total", terms: ["A", "B"] }];
    const scaled = scaleFinancialTable({ rows }, { equations: eqs });
    assert.equal(
      validate(scaled.auditReport),
      true,
      `scaleFinancialTable auditReport invalid: ${JSON.stringify(validate.errors)}`
    );

    const verified = verifyBalance({ rows: scaled.scaledTable.rows }, eqs);
    assert.equal(
      validate(verified.auditReport),
      true,
      `verifyBalance auditReport invalid: ${JSON.stringify(validate.errors)}`
    );

    // Reject invalid audit report (wrong locale, extra property)
    assert.equal(
      validate({ ...scaled.auditReport, locale: "de-DE" }),
      false,
      "schema must reject non-en-US locale"
    );
    assert.equal(
      validate({ ...scaled.auditReport, unexpectedField: 123 }),
      false,
      "schema must reject additionalProperties"
    );
  });
});
