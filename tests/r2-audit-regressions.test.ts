import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import {
  normalizeTableInput,
  restoreTable,
  scaleFinancialTable,
  verifyBalance,
  type BalanceEquation,
  type SessionMap,
} from "../src/index.js";
import { createMcpServer, LocalSessionStore } from "../src/mcp/server.js";

const PROJECT_ROOT = resolve(process.cwd());
const SCHEMA_PATH = join(PROJECT_ROOT, "schemas", "balance-mask-audit.schema.json");
const MCP_BIN_PATH = join(PROJECT_ROOT, "dist", "mcp", "server.js");

function createSchemaValidator() {
  const schema = JSON.parse(readFileSync(SCHEMA_PATH, "utf8")) as Record<string, unknown>;
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats.default(ajv);
  return ajv.compile(schema);
}

describe("Codex R2 blind-audit closure suite (6 P0: A1/A2/A4/A5/A6/A7 + 4 P1: B1–B4 + 1 P2: C1)", () => {
  // A1: Header row and label column monetary residual detection
  it("A1: detects explicit money in skipped header row and label column and blocks under strictPrivacy", () => {
    const headerlessRows = [
      ["Revenue", "$12,345.67"],
      ["Costs", "$2,345.67"],
    ];
    const strictHeaderRes = scaleFinancialTable(
      { rows: headerlessRows },
      { minFactor: 1.25, maxFactor: 1.25, excludeNearOne: false, randomUnit: () => 0, strictPrivacy: true }
    );
    assert.equal(strictHeaderRes.auditReport.passed, false);
    assert.equal(strictHeaderRes.privacyNote, undefined);
    assert.ok(strictHeaderRes.auditReport.warnings.some((w) => w.startsWith("UNMASKED_HEADER_AMOUNT:")));

    // Passing hasHeaderRow: false masks both rows cleanly
    const fixedHeaderRes = scaleFinancialTable(
      { rows: headerlessRows },
      {
        hasHeaderRow: false,
        minFactor: 2,
        maxFactor: 2,
        excludeNearOne: false,
        randomUnit: () => 0,
        strictPrivacy: true,
      }
    );
    assert.equal(fixedHeaderRes.auditReport.passed, true);
    assert.equal(fixedHeaderRes.scaledTable.rows[0]![1], "$24,691.34");
    assert.equal(fixedHeaderRes.scaledTable.rows[1]![1], "$4,691.34");

    // Row label containing embedded dollar amount "Paid $321.89"
    const labelRows = [
      ["Line Item", "Amount"],
      ["Paid $321.89", "$100.00"],
    ];
    const labelRes = scaleFinancialTable({ rows: labelRows }, { strictPrivacy: true });
    assert.equal(labelRes.auditReport.passed, false);
    assert.equal(labelRes.privacyNote, undefined);
    assert.ok(labelRes.auditReport.warnings.some((w) => w.startsWith("UNMASKED_LABEL_AMOUNT:")));
  });

  // A2: Column-axis ratio equation must NEVER skip bad rows (e.g. Feb: $2, $4, ERROR)
  it("A2: catches bad column-axis ratio rows in verifyBalance and strictInputBalance scaling", () => {
    const rows = [
      ["Item", "A", "B", "Margin"],
      ["Jan", "$1.00", "$4.00", "25.00%"],
      ["Feb", "$2.00", "$4.00", "ERROR"],
    ];
    const eqs: BalanceEquation[] = [
      { id: "m", axis: "column", type: "ratio", target: "Margin", numerator: "A", denominator: "B" },
    ];

    const verified = verifyBalance({ rows }, eqs);
    assert.equal(verified.passed, false);
    assert.equal(verified.auditReport.summary.totalEquations, 2);
    assert.equal(verified.auditReport.summary.passedEquations, 1);
    assert.equal(verified.auditReport.summary.failedEquations, 1);
    assert.equal(verified.auditReport.summary.verificationStatus, "failed");

    assert.throws(
      () =>
        scaleFinancialTable(
          { rows },
          { equations: eqs, strictInputBalance: true, strictPrivacy: true }
        ),
      /UNBALANCED_INPUT/
    );
  });

  // A4: Coordinated SessionMap tampering (cells + valueIndex), emptied protectedColumns, and tampered collisions
  it("A4: blocks coordinated cells+valueIndex tampering via factor math bounds, emptied protectedColumns, and tampered collisions", () => {
    const rows = [
      ["Item", "Amount"],
      ["A", "$5.00"],
      ["B", "$10.00"],
    ];
    const scaled = scaleFinancialTable(
      { rows },
      { minFactor: 2, maxFactor: 2, excludeNearOne: false, randomUnit: () => 0 }
    );

    // 4a. Coordinated tampering of BOTH cells["1:1"] AND valueIndex["1000"][0] to $999.99/99999
    const coordMap: SessionMap = structuredClone(scaled.sessionMap);
    coordMap.cells["1:1"]!.originalRaw = "$999.99";
    coordMap.cells["1:1"]!.originalCents = "99999";
    coordMap.valueIndex["1000"]![0]!.originalRaw = "$999.99";
    coordMap.valueIndex["1000"]![0]!.originalCents = "99999";
    const coordRes = restoreTable({ rows: scaled.scaledTable.rows }, coordMap);
    assert.equal(coordRes.passed, false);
    assert.equal(coordRes.aborted, true);
    assert.equal(coordRes.restoredTable, null);
    assert.ok(coordRes.conflicts.some((c) => c.code === "SESSION_INTEGRITY_MISMATCH"));

    // 4b. Emptying protectedColumns must be rejected
    const emptyProt: SessionMap = structuredClone(scaled.sessionMap);
    emptyProt.protectedColumns = [];
    const emptyProtRes = restoreTable({ rows: scaled.scaledTable.rows }, emptyProt);
    assert.equal(emptyProtRes.passed, false);
    assert.equal(emptyProtRes.aborted, true);
    assert.ok(emptyProtRes.conflicts.some((c) => c.code === "SESSION_INTEGRITY_MISMATCH"));

    // 4c. Tampering collisions[0].originalCentsList = ["8888"] must be rejected
    const collScaled = scaleFinancialTable(
      {
        rows: [
          ["Item", "Amount"],
          ["A", "$0.01"],
          ["B", "$0.02"],
        ],
      },
      { minFactor: 0.6, maxFactor: 0.6, excludeNearOne: false, randomUnit: () => 0 }
    );
    const badColl: SessionMap = structuredClone(collScaled.sessionMap);
    badColl.collisions[0]!.originalCentsList = ["8888"];
    const badCollRes = restoreTable({ rows: collScaled.scaledTable.rows }, badColl);
    assert.equal(badCollRes.passed, false);
    assert.equal(badCollRes.aborted, true);
    assert.ok(badCollRes.conflicts.some((c) => c.code === "SESSION_INTEGRITY_MISMATCH"));
  });

  // A5: Duplicate row labels distinguished by SKU + moved protected row under value restore
  it("A5: catches swapped duplicate-label rows via full non-scaled fingerprint and handles moved protectedRows accurately", () => {
    // 5a. Two rows both named "Fee" with distinct SKU "AA" vs "BB" and collided amounts
    const dupLabelRows = [
      ["Item", "SKU", "Amount"],
      ["Fee", "AA", "$0.01"],
      ["Fee", "BB", "$0.02"],
    ];
    const dupScaled = scaleFinancialTable(
      { rows: dupLabelRows },
      { minFactor: 0.6, maxFactor: 0.6, excludeNearOne: false, randomUnit: () => 0 }
    );
    const swappedDup = [
      dupScaled.scaledTable.rows[0]!,
      dupScaled.scaledTable.rows[2]!, // Fee, BB
      dupScaled.scaledTable.rows[1]!, // Fee, AA
    ];
    const dupRestore = restoreTable({ rows: swappedDup }, dupScaled.sessionMap);
    assert.equal(dupRestore.passed, false);
    assert.equal(dupRestore.aborted, true);
    assert.equal(dupRestore.restoredTable, null);
    assert.ok(dupRestore.conflicts.some((c) => c.code === "ROW_IDENTITY_MISMATCH"));

    // 5b. Moved protectedRow "Hold" swapped with data row "A" under value restore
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
    const swappedHold = [
      holdScaled.scaledTable.rows[0]!,
      holdScaled.scaledTable.rows[2]!, // Hold ($10.00) moved to row 1
      holdScaled.scaledTable.rows[1]!, // A ($10.00) moved to row 2
    ];
    const holdRestore = restoreTable({ rows: swappedHold }, holdScaled.sessionMap, {
      matchStrategy: "value",
    });
    assert.equal(holdRestore.passed, true);
    assert.equal(holdRestore.restoredCount, 1);
    assert.equal(holdRestore.restoredTable!.rows[1]![1], "$10.00", "Hold row stays protected at $10.00");
    assert.equal(holdRestore.restoredTable!.rows[2]![1], "$5.00", "A row MUST be restored to $5.00");
  });

  // A6: Text lexer punctuation commas, bare ranges, spaced parens, and malformed strict rejection
  it("A6: separates punctuation commas from thousands commas, restores bare ranges, and handles spaced parens cleanly", () => {
    const rows = [
      ["Item", "Amount"],
      ["A", "$5.00"],
      ["B", "$50.00"],
      ["C", "$500.00"],
      ["Neg", "($5.00)"],
    ];
    const scaled = scaleFinancialTable(
      { rows },
      { minFactor: 2, maxFactor: 2, excludeNearOne: false, randomUnit: () => 0 }
    );

    const listRes = restoreTable("$10, $100, and $1,000.", scaled.sessionMap, { strictUnmapped: true });
    assert.equal(listRes.passed, true);
    assert.equal(listRes.restoredCount, 3);
    assert.equal(listRes.restoredText, "$5.00, $50.00, and $500.00.");

    const sentenceRes = restoreTable("Sales at $1,000, up $10.00.", scaled.sessionMap, {
      strictUnmapped: true,
    });
    assert.equal(sentenceRes.passed, true);
    assert.equal(sentenceRes.restoredCount, 2);
    assert.equal(sentenceRes.restoredText, "Sales at $500.00, up $5.00.");

    const bareRangeRes = restoreTable("Range 10.00-100.00", scaled.sessionMap, { strictUnmapped: true });
    assert.equal(bareRangeRes.passed, true);
    assert.equal(bareRangeRes.restoredCount, 2);
    assert.equal(bareRangeRes.restoredText, "Range $5.00-$50.00");

    // Spaced accounting parens ($ 10.00) -> restores to exact negative ($5.00), NEVER ($ $5.00)
    const spacedParenRes = restoreTable("Adjustment ($ 10.00).", scaled.sessionMap, {
      strictUnmapped: true,
    });
    assert.equal(spacedParenRes.passed, true);
    assert.equal(spacedParenRes.restoredText, "Adjustment ($5.00).");

    // Malformed dollar amount "$1,00" under strictUnmapped MUST conflict (not silently pass)
    const malformedRes = restoreTable("Malformed $1,00 entry", scaled.sessionMap, {
      strictUnmapped: true,
    });
    assert.equal(malformedRes.passed, false);
    assert.equal(malformedRes.aborted, true);
  });

  // B2: Bare integer scaling into 1900–2099 year range round-trips cleanly
  it("B2: round-trips bare integer 1000 scaled by 2 -> 2000 without false year-like rejection", () => {
    const rows = [
      ["Item", "Amount"],
      ["A", "1000"],
    ];
    const scaled = scaleFinancialTable(
      { rows },
      { minFactor: 2, maxFactor: 2, excludeNearOne: false, randomUnit: () => 0 }
    );
    assert.equal(scaled.auditReport.passed, true);
    assert.equal(scaled.scaledTable.rows[1]![1], "2000");

    const posRestore = restoreTable({ rows: scaled.scaledTable.rows }, scaled.sessionMap);
    assert.equal(posRestore.passed, true);
    assert.equal(posRestore.restoredTable!.rows[1]![1], "1000");

    const valRestore = restoreTable({ rows: scaled.scaledTable.rows }, scaled.sessionMap, {
      matchStrategy: "value",
    });
    assert.equal(valRestore.passed, true);
    assert.equal(valRestore.restoredTable!.rows[1]![1], "1000");
  });

  // B4 (Core grid limit) + C1 (README exact numbers, ratio failure warning, schema passed description)
  it("B4/C1: enforces grid cell budget, emits ratio failure warnings, and matches README 1.473829 example byte-for-byte", () => {
    // B4: Ragged grid expanding beyond 100,000 cells is rejected before padding
    const wideHeader = Array.from({ length: 1001 }, (_, i) => `C${i}`);
    const ragged = [wideHeader, ...Array.from({ length: 100 }, () => ["x"])];
    assert.throws(() => normalizeTableInput({ rows: ragged }), /GRID_LIMIT_EXCEEDED/);

    // B4: LocalSessionStore enforces cumulative byte budget via LRU eviction
    const smallStore = new LocalSessionStore({ maxSessions: 100, maxTotalBytes: 4000 });
    const sample = scaleFinancialTable({ rows: [["Item", "Amount"], ["A", "$10.00"]] });
    const id1 = smallStore.put(sample.sessionMap);
    const id2 = smallStore.put(sample.sessionMap);
    const id3 = smallStore.put(sample.sessionMap);
    assert.ok(smallStore.totalBytes() <= 4000);
    assert.ok(smallStore.get(id3) !== null);
    assert.equal(smallStore.get(id1), null, "oldest session evicted under byte budget");
    assert.ok(id2.startsWith("bm_sess_"));

    // C1: Ratio failure produces diagnostic warning AND passes Schema 2020-12
    const validate = createSchemaValidator();
    const tinyRatio = scaleFinancialTable(
      {
        rows: [
          ["Item", "Amount"],
          ["A", "$1.00"],
          ["B", "$3.00"],
          ["M", "33.33%"],
        ],
      },
      {
        equations: [{ id: "r", type: "ratio", target: "M", numerator: "A", denominator: "B" }],
        minFactor: 1.473829,
        maxFactor: 1.473829,
        excludeNearOne: false,
        randomUnit: () => 0,
      }
    );
    assert.equal(tinyRatio.auditReport.passed, false);
    assert.equal(tinyRatio.privacyNote, undefined);
    assert.ok(tinyRatio.auditReport.warnings.some((w) => w.startsWith("EQUATION_FAILED:")));
    assert.equal(validate(tinyRatio.auditReport), true);

    // C1: Exact README Before/After numbers at factor 1.473829
    const readmeRows = [
      ["Line Item", "Q4 2026"],
      ["Product Revenue", "$420,123.45"],
      ["Services Revenue", "$198,456.78"],
      ["Licensing Revenue", "$381,419.77"],
      ["Total Revenue", "$1,000,000.00"],
      ["Cost of Goods Sold", "$312,345.67"],
      ["Operating Expenses", "$432,654.33"],
      ["Total Expenses", "$745,000.00"],
      ["Net Operating Income", "$255,000.00"],
      ["Operating Margin", "25.50%"],
    ];
    const readmeEqs: BalanceEquation[] = [
      { id: "total-revenue", type: "sum", target: "Total Revenue", terms: ["Product Revenue", "Services Revenue", "Licensing Revenue"] },
      { id: "total-expenses", type: "sum", target: "Total Expenses", terms: ["Cost of Goods Sold", "Operating Expenses"] },
      { id: "net-operating-income", type: "diff", target: "Net Operating Income", minuend: "Total Revenue", subtrahend: "Total Expenses" },
      { id: "operating-margin", type: "ratio", target: "Operating Margin", numerator: "Net Operating Income", denominator: "Total Revenue" },
    ];
    const readmeRes = scaleFinancialTable(
      { rows: readmeRows },
      {
        equations: readmeEqs,
        minFactor: 1.473829,
        maxFactor: 1.473829,
        excludeNearOne: false,
        randomUnit: () => 0,
      }
    );
    assert.equal(readmeRes.auditReport.passed, true);
    assert.equal(readmeRes.scaledTable.rows[4]![1], "$1,473,829.00");
    assert.equal(readmeRes.scaledTable.rows[5]![1], "$460,344.11");
    assert.equal(readmeRes.scaledTable.rows[7]![1], "$1,098,002.61");
    assert.equal(readmeRes.scaledTable.rows[8]![1], "$375,826.39");
    assert.equal(validate(readmeRes.auditReport), true);
  });

  // A7 + B1 + B3 + B4 (MCP): End-to-end real MCP subprocess tests
  it("A7/B1/B3/B4 (MCP): enforces zero-leakage error/failure gate, param parity, required ALLOWED_DIR, single-handle filePath, and no host path echo", async () => {
    const dir = mkdtempSync(join(tmpdir(), "balance-mask-r2-mcp-"));
    const csvPath = join(dir, "clean.csv");
    const secretTxtPath = join(dir, "secret.txt");
    const symlinkCsvPath = join(dir, "sneaky.csv");
    writeFileSync(csvPath, "Item,Q4 2026\nA,$123.45\nB,$12.00\nT,$135.45\n", "utf8");
    writeFileSync(secretTxtPath, "TOP SECRET", "utf8");
    symlinkSync(secretTxtPath, symlinkCsvPath);

    // Subprocess 1: WITHOUT BALANCE_MASK_ALLOWED_DIR -> filePath MUST be disabled (B3)
    const serverNoDir = createMcpServer();
    const prevAllowed = process.env.BALANCE_MASK_ALLOWED_DIR;
    delete process.env.BALANCE_MASK_ALLOWED_DIR;
    try {
      const disabledRes = serverNoDir.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "scale_financial_table", arguments: { filePath: csvPath } },
      }) as unknown as Record<string, unknown>;
      const resObj = disabledRes.result as Record<string, unknown>;
      assert.equal(resObj.isError, true);
      assert.equal((resObj.structuredContent as Record<string, unknown>).errorCode, "FILE_ACCESS_DISABLED");
    } finally {
      if (prevAllowed !== undefined) process.env.BALANCE_MASK_ALLOWED_DIR = prevAllowed;
    }

    // Subprocess 2: Real stdio MCP child with BALANCE_MASK_ALLOWED_DIR set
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

    try {
      await rpc(1, "initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "r2-test", version: "1.0" },
      });

      // A7 Repro 1: strictInputBalance failure T=B MUST NOT leak original error "123.45"
      const unbal = await rpc(2, "tools/call", {
        name: "scale_financial_table",
        arguments: {
          filePath: csvPath,
          equations: [{ id: "bad", type: "sum", target: "T", terms: ["B"] }],
          strictInputBalance: true,
        },
      });
      const unbalRes = unbal.result as Record<string, unknown>;
      const unbalStr = JSON.stringify(unbalRes);
      assert.equal(unbalRes.isError, true);
      assert.equal(unbalStr.includes("123.45"), false, "original error 123.45 MUST NOT leak");
      assert.equal((unbalRes.structuredContent as Record<string, unknown>).errorCode, "UNBALANCED_INPUT");

      // A7 Repro 2: Mixed prose / scientific notation in Notes MUST return isError=true and WITHHOLD scaledTable & sessionId
      const mixedRes = await rpc(3, "tools/call", {
        name: "scale_financial_table",
        arguments: {
          rows: [
            ["Item", "Amount", "Notes"],
            ["A", "$100.00", "USD $987.65 paid"],
            ["B", "$200.00", "1.23e5"],
          ],
        },
      });
      const mixedObj = mixedRes.result as Record<string, unknown>;
      const mixedStr = JSON.stringify(mixedObj);
      assert.equal(mixedObj.isError, true);
      assert.equal(mixedStr.includes("987.65"), false, "mixed prose $987.65 MUST NOT leak");
      assert.equal(mixedStr.includes("1.23e5"), false, "scientific notation MUST NOT leak");
      assert.equal((mixedObj.structuredContent as Record<string, unknown>).scaledTable, undefined);
      assert.equal((mixedObj.structuredContent as Record<string, unknown>).sessionId, undefined);

      // A7 Repro 3: Headerless table with default hasHeaderRow MUST be withheld by MCP privacy gate (A1 + A7)
      const headerlessMcp = await rpc(4, "tools/call", {
        name: "scale_financial_table",
        arguments: {
          rows: [
            ["Revenue", "$12,345.67"],
            ["Costs", "$2,345.67"],
          ],
        },
      });
      const hlObj = headerlessMcp.result as Record<string, unknown>;
      assert.equal(hlObj.isError, true);
      assert.equal(JSON.stringify(hlObj).includes("12,345.67"), false);
      assert.equal((hlObj.structuredContent as Record<string, unknown>).scaledTable, undefined);

      // A7 Repro 4: factor = 1 (minFactor=1, maxFactor=1, excludeNearOne=false) MUST be withheld
      const idFactorRes = await rpc(5, "tools/call", {
        name: "scale_financial_table",
        arguments: {
          filePath: csvPath,
          minFactor: 1,
          maxFactor: 1,
          excludeNearOne: false,
        },
      });
      const idfObj = idFactorRes.result as Record<string, unknown>;
      assert.equal(idfObj.isError, true);
      assert.equal(JSON.stringify(idfObj).includes("123.45"), false);
      assert.equal((idfObj.structuredContent as Record<string, unknown>).scaledTable, undefined);

      // B1 Repro 1: excludeNearOne: [-1, 0] MUST be rejected with -32602
      const badExcl = await rpc(6, "tools/call", {
        name: "scale_financial_table",
        arguments: {
          rows: [["Item", "Amt"], ["A", "$10.00"]],
          excludeNearOne: [-1, 0],
        },
      });
      assert.equal((badExcl.error as Record<string, unknown>).code, -32602);

      // B1 Repro 2: labelColumn=100 on 2-col table MUST be rejected with -32602
      const badLabelCol = await rpc(7, "tools/call", {
        name: "scale_financial_table",
        arguments: {
          rows: [["Item", "Amt"], ["A", "$10.00"]],
          labelColumn: 100,
        },
      });
      assert.equal((badLabelCol.error as Record<string, unknown>).code, -32602);

      // B3 Repro 1: Symlink sneaky.csv -> secret.txt rejected by resolved extension check (-32602)
      const symlinkRes = await rpc(8, "tools/call", {
        name: "scale_financial_table",
        arguments: { filePath: symlinkCsvPath },
      });
      assert.equal((symlinkRes.error as Record<string, unknown>).code, -32602);

      // B3 Repro 2: Non-existent file MUST NOT echo host directory path
      const missingFileRes = await rpc(9, "tools/call", {
        name: "scale_financial_table",
        arguments: { filePath: join(dir, "does-not-exist.csv") },
      });
      const mfStr = JSON.stringify(missingFileRes);
      assert.equal((missingFileRes.result as Record<string, unknown>).isError, true);
      assert.equal(mfStr.includes(dir), false, "Host directory path MUST NOT be echoed");

      // B4: outputFormat: "csv" returns compact csv-only scaledTable
      const compactRes = await rpc(10, "tools/call", {
        name: "scale_financial_table",
        arguments: {
          filePath: csvPath,
          outputFormat: "csv",
          minFactor: 2,
          maxFactor: 2,
          excludeNearOne: false,
        },
      });
      const compactObj = compactRes.result as Record<string, unknown>;
      assert.equal(compactObj.isError, false);
      const compactTable = (compactObj.structuredContent as Record<string, unknown>).scaledTable as Record<
        string,
        unknown
      >;
      assert.equal(typeof compactTable.csv, "string");
      assert.equal(compactTable.rows, undefined);
      assert.equal(compactTable.tsv, undefined);

      assert.equal(stderr, "");
    } finally {
      child.stdin.end();
      child.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
