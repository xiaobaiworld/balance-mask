import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  restoreTable,
  scaleFinancialTable,
  verifyBalance,
  type BalanceEquation,
} from "../src/index.js";
import { createMcpServer } from "../src/mcp/server.js";

const PROJECT_ROOT = resolve(process.cwd());
const MCP_BIN_PATH = join(PROJECT_ROOT, "dist", "mcp", "server.js");

describe("Codex R3 final closure regression suite (5 P0: A1/A7/A5/A6/B2 + 2 P1: A2/B4)", () => {
  // A1: Negative currency signs/parens and scientific notation in skipped labels/headers
  it("A1: detects negative/paren currency and scientific notation in row labels and headers under strictPrivacy", () => {
    const labelCases = [
      "Refund $-321.89",
      "Refund $(321.89)",
      "Refund -$321.89",
      "Refund ($321.89)",
      "1.23e5",
      "-2.5E4",
    ];
    for (const label of labelCases) {
      const res = scaleFinancialTable(
        {
          rows: [
            ["Item", "Amount"],
            [label, "$123.45"],
          ],
        },
        { minFactor: 2, maxFactor: 2, excludeNearOne: false, randomUnit: () => 0, strictPrivacy: true }
      );
      assert.equal(res.auditReport.passed, false, `Label "${label}" must fail strictPrivacy`);
      assert.equal(res.privacyNote, undefined);
      assert.ok(
        res.auditReport.warnings.some((w) => w.startsWith("UNMASKED_LABEL_AMOUNT:")),
        `Expected UNMASKED_LABEL_AMOUNT for "${label}"`
      );
    }

    // Header row with negative currency or scientific notation
    for (const badHeader of ["Refund $-321.89", "Value 1.23e5"]) {
      const hRes = scaleFinancialTable(
        {
          rows: [
            ["Item", badHeader],
            ["A", "$100.00"],
          ],
        },
        { strictPrivacy: true }
      );
      assert.equal(hRes.auditReport.passed, false);
      assert.ok(hRes.auditReport.warnings.some((w) => w.startsWith("UNMASKED_HEADER_AMOUNT:")));
    }
  });

  // A5: Per-row unscaled cell fingerprints in mixed columns + protected row dual-identity guard
  it("A5: catches mixed-column swapped rows via per-row fingerprints and refuses edited protectedRows", () => {
    // 5a. mixed-column-swapped: row 3 has scaled Detail ($5.00), rows 1-2 have unscaled Detail (AA/BB)
    const mixedRows = [
      ["Item", "Detail", "Amount"],
      ["Fee", "AA", "$0.01"],
      ["Fee", "BB", "$0.02"],
      ["Other", "$5.00", "$4.00"],
    ];
    const scaled = scaleFinancialTable(
      { rows: mixedRows },
      { minFactor: 0.6, maxFactor: 0.6, excludeNearOne: false, randomUnit: () => 0 }
    );
    const swapped = [
      scaled.scaledTable.rows[0]!,
      scaled.scaledTable.rows[2]!, // Fee, BB
      scaled.scaledTable.rows[1]!, // Fee, AA
      scaled.scaledTable.rows[3]!, // Other
    ];
    const posRes = restoreTable({ rows: swapped }, scaled.sessionMap);
    assert.equal(posRes.passed, false);
    assert.equal(posRes.aborted, true);
    assert.equal(posRes.restoredTable, null);
    assert.ok(posRes.conflicts.some((c) => c.code === "ROW_IDENTITY_MISMATCH"));

    // 5b. hold-notes-edited: editing Hold's Notes from "pending" to "reviewed" MUST abort, NEVER overwrite Hold!
    const holdRows = [
      ["Item", "Notes", "Amount"],
      ["A", "current", "$5.00"],
      ["Hold", "pending", "$10.00"],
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
    const edited = holdScaled.scaledTable.rows.map((r) => [...r]);
    edited[2]![1] = "reviewed";
    const holdRes = restoreTable({ rows: edited }, holdScaled.sessionMap, {
      matchStrategy: "value",
    });
    assert.equal(holdRes.passed, false);
    assert.equal(holdRes.aborted, true);
    assert.equal(holdRes.restoredTable, null);
    assert.ok(holdRes.conflicts.some((c) => c.code === "PROTECTED_ROW_IDENTITY_MISMATCH"));
  });

  // A6: Unicode horizontal whitespace before % / x + non-USD 3-letter ISO currency codes
  it("A6: protects Unicode NBSP percentages/multiples and non-USD ISO currency code prefixes", () => {
    const rows = [
      ["Item", "Amount"],
      ["A", "$5.00"],
      ["B", "$50.00"],
    ];
    const scaled = scaleFinancialTable(
      { rows },
      { minFactor: 2, maxFactor: 2, excludeNearOne: false, randomUnit: () => 0 }
    );

    const nbspText = "Margin 10.00\u00a0%, narrow 10.00\u202f%, multiple 10.00\u00a0x, real $10.00.";
    const nbspRes = restoreTable(nbspText, scaled.sessionMap, { strictUnmapped: true });
    assert.equal(nbspRes.passed, true);
    assert.equal(nbspRes.restoredCount, 1);
    assert.equal(
      nbspRes.restoredText,
      "Margin 10.00\u00a0%, narrow 10.00\u202f%, multiple 10.00\u00a0x, real $5.00."
    );

    const fxText = "Benchmarks: EUR 10.00, GBP 10.00, JPY 10.00, CHF 10.00, CNY 10.00; USD $10.00.";
    const fxRes = restoreTable(fxText, scaled.sessionMap, { strictUnmapped: true });
    assert.equal(fxRes.passed, true);
    assert.equal(fxRes.restoredCount, 1);
    assert.equal(
      fxRes.restoredText,
      "Benchmarks: EUR 10.00, GBP 10.00, JPY 10.00, CHF 10.00, CNY 10.00; USD $5.00."
    );
  });

  // B2: Coordinate-bound allowYearLike (no real year corruption, no NaN in bare-integer equations)
  it("B2: preserves real years 2000/2026 in same column as scaled integers and verifies bare-integer equations accurately", () => {
    // 1) Sales | 1000 + Year | 2000 scaled by 2 -> Sales | 2000, Year | 2000
    const sameCol2000 = [
      ["Item", "Amount"],
      ["Sales", "1000"],
      ["Year", "2000"],
    ];
    const scaled2000 = scaleFinancialTable(
      { rows: sameCol2000 },
      { minFactor: 2, maxFactor: 2, excludeNearOne: false, randomUnit: () => 0 }
    );
    assert.equal(scaled2000.scaledTable.rows[1]![1], "2000");
    assert.equal(scaled2000.scaledTable.rows[2]![1], "2000");

    // Positional restore restores ONLY Sales (1000) and keeps Year (2000) untouched!
    const pos2000 = restoreTable({ rows: scaled2000.scaledTable.rows }, scaled2000.sessionMap);
    assert.equal(pos2000.passed, true);
    assert.equal(pos2000.restoredCount, 1);
    assert.deepEqual(pos2000.restoredTable!.rows, sameCol2000);

    // Value restore MUST abort with VALUE_COLLISION (never overwrite Year=2000 to 1000!)
    const val2000 = restoreTable({ rows: scaled2000.scaledTable.rows }, scaled2000.sessionMap, {
      matchStrategy: "value",
    });
    assert.equal(val2000.passed, false);
    assert.equal(val2000.aborted, true);
    assert.equal(val2000.restoredTable, null);
    assert.ok(val2000.conflicts.some((c) => c.code === "VALUE_COLLISION"));

    // 2) Sales | 1000 + Year | 2026 scaled by 2 -> both positional AND value restore succeed keeping Year=2026
    const sameCol2026 = [
      ["Item", "Amount"],
      ["Sales", "1000"],
      ["Year", "2026"],
    ];
    const scaled2026 = scaleFinancialTable(
      { rows: sameCol2026 },
      { minFactor: 2, maxFactor: 2, excludeNearOne: false, randomUnit: () => 0 }
    );
    const pos2026 = restoreTable({ rows: scaled2026.scaledTable.rows }, scaled2026.sessionMap);
    assert.equal(pos2026.passed, true);
    assert.deepEqual(pos2026.restoredTable!.rows, sameCol2026);
    const val2026 = restoreTable({ rows: scaled2026.scaledTable.rows }, scaled2026.sessionMap, {
      matchStrategy: "value",
    });
    assert.equal(val2026.passed, true);
    assert.deepEqual(val2026.restoredTable!.rows, sameCol2026);

    // 3) Bare integer equation A=500, B=500, T=1000 scaled by 2 -> 1000 + 1000 = 2000 MUST pass (NOT NaN!)
    const bareEqRows = [
      ["Item", "Amount"],
      ["A", "500"],
      ["B", "500"],
      ["T", "1000"],
    ];
    const bareEqRes = scaleFinancialTable(
      { rows: bareEqRows },
      {
        equations: [{ id: "sum", type: "sum", target: "T", terms: ["A", "B"] }],
        minFactor: 2,
        maxFactor: 2,
        excludeNearOne: false,
        randomUnit: () => 0,
      }
    );
    assert.equal(bareEqRes.auditReport.passed, true);
    assert.equal(bareEqRes.auditReport.summary.maxAbsoluteError, "0.00");
    assert.equal(bareEqRes.scaledTable.rows[3]![1], "2000");
  });

  // A2: Implicit column-axis ratio NEVER skips rows whose target is an explicit error token (even when operands are N/A or bare years)
  it("A2: catches implicit column-axis ratio rows with ERROR/#DIV/0! targets even when operands are N/A or bare years", () => {
    const eqs: BalanceEquation[] = [
      { id: "m", axis: "column", type: "ratio", target: "Margin", numerator: "A", denominator: "B" },
    ];

    const naRows = [
      ["Item", "A", "B", "Margin"],
      ["Jan", "$1.00", "$4.00", "25.00%"],
      ["Feb", "N/A", "N/A", "ERROR"],
    ];
    const naVerify = verifyBalance({ rows: naRows }, eqs);
    assert.equal(naVerify.passed, false);
    assert.equal(naVerify.auditReport.summary.totalEquations, 2);
    assert.equal(naVerify.auditReport.summary.failedEquations, 1);
    assert.throws(
      () => scaleFinancialTable({ rows: naRows }, { equations: eqs, strictInputBalance: true }),
      /UNBALANCED_INPUT/
    );

    const yearOpRows = [
      ["Item", "A", "B", "Margin"],
      ["Jan", "$1.00", "$4.00", "25.00%"],
      ["Feb", "2000", "2026", "#DIV/0!"],
    ];
    const yearVerify = verifyBalance({ rows: yearOpRows }, eqs);
    assert.equal(yearVerify.passed, false);
    assert.equal(yearVerify.auditReport.summary.totalEquations, 2);
    assert.throws(
      () => scaleFinancialTable({ rows: yearOpRows }, { equations: eqs, strictInputBalance: true }),
      /UNBALANCED_INPUT/
    );
  });

  // A7 + B4: MCP strict failure allowlist (zero input strings/numbers/factor literals) + exact wire byte budget before session commit
  it("A7/B4 (MCP): enforces strict zero-leakage failure allowlist across all failure modes and exact wire-byte budget without orphan sessions", async () => {
    // Part 1: Direct in-process SessionStore atomic check for B4 RESPONSE_TOO_LARGE
    const server = createMcpServer();
    const seedRes = server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "scale_financial_table",
        arguments: {
          rows: [
            ["Item", "Amount"],
            ["A", "$10.00"],
          ],
          minFactor: 2,
          maxFactor: 2,
          excludeNearOne: false,
        },
      },
    }) as unknown as Record<string, unknown>;
    const seedId = ((seedRes.result as Record<string, unknown>).structuredContent as Record<string, unknown>)
      .sessionId as string;
    const sizeBefore = server.sessionStore.size();
    const bytesBefore = server.sessionStore.totalBytes();
    assert.equal(sizeBefore, 1);

    // 800,000 'a' notes with outputFormat=all -> full encoded JSON-RPC line ~4.8 MiB > 4 MiB -> MUST fail BEFORE session commit!
    const hugeNotes = "a".repeat(800_000);
    const overWireRes = server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "scale_financial_table",
        arguments: {
          rows: [
            ["Item", "Amount", "Notes"],
            ["A", "$123.45", hugeNotes],
          ],
          minFactor: 2,
          maxFactor: 2,
          excludeNearOne: false,
          outputFormat: "all",
        },
      },
    }) as unknown as Record<string, unknown>;
    const overResult = overWireRes.result as Record<string, unknown>;
    assert.equal(overResult.isError, true);
    assert.equal(
      (overResult.structuredContent as Record<string, unknown>).errorCode,
      "RESPONSE_TOO_LARGE"
    );
    // Store size, bytes, and existing session MUST be 100% untouched!
    assert.equal(server.sessionStore.size(), sizeBefore);
    assert.equal(server.sessionStore.totalBytes(), bytesBefore);
    assert.ok(server.sessionStore.get(seedId) !== null);

    // Same table with outputFormat="csv" -> full wire line ~1.6 MiB <= 4 MiB -> succeeds cleanly!
    const compactWireRes = server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "scale_financial_table",
        arguments: {
          rows: [
            ["Item", "Amount", "Notes"],
            ["A", "$123.45", hugeNotes],
          ],
          minFactor: 2,
          maxFactor: 2,
          excludeNearOne: false,
          outputFormat: "csv",
        },
      },
    }) as unknown as Record<string, unknown>;
    assert.equal((compactWireRes.result as Record<string, unknown>).isError, false);
    assert.ok(Buffer.byteLength(`${JSON.stringify(compactWireRes)}\n`, "utf8") <= 4 * 1024 * 1024);

    // Part 2: Real stdio MCP subprocess verifying A7 zero-leakage allowlist on ALL Codex R3 failure cases
    const dir = mkdtempSync(join(tmpdir(), "balance-mask-r3-mcp-"));
    const baseCsv = join(dir, "base.csv");
    const negLabelCsv = join(dir, "neg-label.csv");
    writeFileSync(baseCsv, "Item,Amount\nA,$123.45\nB,$12.00\nT,$135.45\n", "utf8");
    writeFileSync(negLabelCsv, "Item,Amount\nRefund $-321.89,$123.45\n", "utf8");

    const child = spawn(process.execPath, [MCP_BIN_PATH], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, BALANCE_MASK_ALLOWED_DIR: dir },
    });

    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    const lines: Array<Record<string, unknown>> = [];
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

    const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolvePromise, reject) => {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        if (lines.length > 0) {
          resolvePromise(lines.shift()!);
          return;
        }
        const timer = setTimeout(() => reject(new Error(`MCP timeout on ${method}`)), 5000);
        waiters.push(() => {
          clearTimeout(timer);
          resolvePromise(lines.shift()!);
        });
      });

    const assertStrictAllowlistZeroLeak = (
      rpcResponse: Record<string, unknown>,
      forbiddenSubstrings: string[]
    ) => {
      const result = rpcResponse.result as Record<string, unknown>;
      assert.equal(result.isError, true);
      const textStr = ((result.content as Array<{ text: string }>)[0]!).text;
      const sc = result.structuredContent as Record<string, unknown>;
      assert.deepEqual(JSON.parse(textStr), sc, "content[0].text and structuredContent must match");
      // Strictly allowlisted top-level keys only: passed, errorCode, summary
      assert.deepEqual(Object.keys(sc).sort(), ["errorCode", "passed", "summary"]);
      assert.equal(sc.passed, false);
      const summary = sc.summary as Record<string, unknown>;
      assert.deepEqual(Object.keys(summary).sort(), [
        "affectedColumnIndices",
        "affectedRowIndices",
        "failedEquations",
        "totalEquations",
        "warningCodes",
        "warningCount",
      ]);
      for (const forbidden of forbiddenSubstrings) {
        assert.equal(
          textStr.includes(forbidden),
          false,
          `Forbidden token "${forbidden}" leaked into MCP failure payload: ${textStr}`
        );
      }
    };

    try {
      await rpc(1, "initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "r3-test", version: "1.0" },
      });

      // A1 via MCP filePath: Refund $-321.89 MUST be blocked with zero leakage of 321.89 or 123.45
      const negLabelRes = await rpc(2, "tools/call", {
        name: "scale_financial_table",
        arguments: { filePath: negLabelCsv, minFactor: 2, maxFactor: 2, excludeNearOne: false },
      });
      assertStrictAllowlistZeroLeak(negLabelRes, ["321.89", "123.45", "246.90", "Refund"]);

      // A7 identEq: factor=1 with T=A+B MUST NOT leak "135.45", "1.0", or "Scaling factor"
      const identEqRes = await rpc(3, "tools/call", {
        name: "scale_financial_table",
        arguments: {
          filePath: baseCsv,
          equations: [{ id: "sum", type: "sum", target: "T", terms: ["A", "B"] }],
          minFactor: 1,
          maxFactor: 1,
          excludeNearOne: false,
        },
      });
      assertStrictAllowlistZeroLeak(identEqRes, ["135.45", "123.45", "1.0", "Scaling factor"]);

      // A7 labelEq / headerEq / headerConflict: MUST NOT leak "Paid $321.89" or "918.77"
      const headerConflictRes = await rpc(4, "tools/call", {
        name: "scale_financial_table",
        arguments: {
          rows: [
            ["Item", "SKU $918.77"],
            ["Paid $321.89", "$123.45"],
          ],
          equations: [{ id: "e", type: "sum", target: 1, terms: [1] }],
        },
      });
      assertStrictAllowlistZeroLeak(headerConflictRes, ["918.77", "321.89", "123.45", "Paid", "SKU"]);

      // A7 protectedEq: protecting A inside T=A+B MUST NOT leak 123.45, 147.45, or 270.90
      const protEqRes = await rpc(5, "tools/call", {
        name: "scale_financial_table",
        arguments: {
          filePath: baseCsv,
          protectedRows: ["A"],
          equations: [{ id: "sum", type: "sum", target: "T", terms: ["A", "B"] }],
          minFactor: 2,
          maxFactor: 2,
          excludeNearOne: false,
        },
      });
      assertStrictAllowlistZeroLeak(protEqRes, ["123.45", "147.45", "270.90", "135.45"]);

      // A7 badBalance: non-strict T=B MUST NOT leak difference 246.90 or 123.45
      const badBalRes = await rpc(6, "tools/call", {
        name: "scale_financial_table",
        arguments: {
          filePath: baseCsv,
          equations: [{ id: "bad", type: "sum", target: "T", terms: ["B"] }],
          minFactor: 2,
          maxFactor: 2,
          excludeNearOne: false,
        },
      });
      assertStrictAllowlistZeroLeak(badBalRes, ["246.90", "123.45", "270.90", "24.00"]);

      assert.equal(stderr, "");
    } finally {
      child.stdin.end();
      child.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
