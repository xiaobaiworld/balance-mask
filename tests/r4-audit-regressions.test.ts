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
  type SessionMap,
} from "../src/index.js";
import { createMcpServer } from "../src/mcp/server.js";

const PROJECT_ROOT = resolve(process.cwd());
const MCP_BIN_PATH = join(PROJECT_ROOT, "dist", "mcp", "server.js");

describe("Codex R4 final closure regression suite (3 P0: A1/A5-A4/A6 + 3 P1: B2/A2/B4 + 1 P2)", () => {
  // A1: Universal residual scan on every unscaled, non-explicitly-exempt cell
  it("A1: blocks Unicode minus, trailing USD, footnotes, and non-letter compound currency cells in strictPrivacy and MCP", async () => {
    // 1a. Core strictPrivacy catches ALL 6 Codex R4 A1 counterexamples
    const labelBadCases = ["Refund $\u2212321.89", "Refund 321.89 USD"];
    for (const label of labelBadCases) {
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
      assert.ok(res.auditReport.warnings.some((w) => w.startsWith("UNMASKED_LABEL_AMOUNT:")));
    }

    const noteBadCases = [
      "$321.89 / $654.32",
      "$321.89\u2013$654.32",
      "$321.89*",
      "$321.89\u2020",
      "Refund 321.89 EUR",
    ];
    for (const note of noteBadCases) {
      const res = scaleFinancialTable(
        {
          rows: [
            ["Item", "Amount", "Notes"],
            ["A", "$123.45", note],
          ],
        },
        { minFactor: 2, maxFactor: 2, excludeNearOne: false, randomUnit: () => 0, strictPrivacy: true }
      );
      assert.equal(res.auditReport.passed, false, `Note "${note}" must fail strictPrivacy`);
      assert.equal(res.privacyNote, undefined);
      assert.ok(res.auditReport.warnings.some((w) => w.startsWith("UNMASKED_MIXED_TEXT:")));
    }

    // 1b. MCP default strict gate withholds ALL of them via strict A7 allowlist with zero leakage
    const dir = mkdtempSync(join(tmpdir(), "balance-mask-r4-a1-"));
    const unicodeCsv = join(dir, "unicode-neg.csv");
    const compoundCsv = join(dir, "compound-notes.csv");
    writeFileSync(unicodeCsv, "Item,Amount\nRefund $\u2212321.89,$123.45\n", "utf8");
    writeFileSync(compoundCsv, 'Item,Amount,Notes\nA,$123.45,"$321.89 / $654.32"\n', "utf8");

    const child = spawn(process.execPath, [MCP_BIN_PATH], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, BALANCE_MASK_ALLOWED_DIR: dir },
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
        clientInfo: { name: "r4-a1", version: "1.0" },
      });

      const r1 = await rpc(2, "tools/call", {
        name: "scale_financial_table",
        arguments: { filePath: unicodeCsv, minFactor: 2, maxFactor: 2, excludeNearOne: false },
      });
      const res1 = r1.result as Record<string, unknown>;
      assert.equal(res1.isError, true);
      assert.equal(JSON.stringify(res1).includes("321.89"), false);
      assert.equal(JSON.stringify(res1).includes("123.45"), false);

      const r2 = await rpc(3, "tools/call", {
        name: "scale_financial_table",
        arguments: { filePath: compoundCsv, minFactor: 2, maxFactor: 2, excludeNearOne: false },
      });
      const res2 = r2.result as Record<string, unknown>;
      assert.equal(res2.isError, true);
      assert.equal(JSON.stringify(res2).includes("321.89"), false);
      assert.equal(JSON.stringify(res2).includes("654.32"), false);
    } finally {
      child.stdin.end();
      child.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // A5 / A4: Pruning protectedRows or selective protectedColumns entries must fail in BOTH value and position modes
  it("A5/A4: rejects emptied protectedRows and pruned protectedColumns in value-mode restore via rowFingerprints invariant", () => {
    // Repro 1: protectedRows=["Hold"] cleared to [] -> MUST abort, NEVER overwrite Hold to $5.00
    const rowScaled = scaleFinancialTable(
      {
        rows: [
          ["Item", "Amount"],
          ["A", "$5.00"],
          ["Hold", "$10.00"],
        ],
      },
      {
        protectedRows: ["Hold"],
        minFactor: 2,
        maxFactor: 2,
        excludeNearOne: false,
        randomUnit: () => 0,
      }
    );
    const prunedRowMap: SessionMap = structuredClone(rowScaled.sessionMap);
    prunedRowMap.protectedRows = [];
    const r1 = restoreTable({ rows: rowScaled.scaledTable.rows }, prunedRowMap, {
      matchStrategy: "value",
    });
    assert.equal(r1.passed, false);
    assert.equal(r1.aborted, true);
    assert.equal(r1.restoredTable, null);
    assert.ok(r1.conflicts.some((c) => c.code === "SESSION_INTEGRITY_MISMATCH"));

    // Repro 2: protectedColumns=["Prior"] pruned to remove col=2 (keeping col=0) -> MUST abort, NEVER overwrite Prior to $5.00
    const colScaled = scaleFinancialTable(
      {
        rows: [
          ["Item", "Amount", "Prior"],
          ["A", "$5.00", "$10.00"],
        ],
      },
      {
        protectedColumns: ["Prior"],
        minFactor: 2,
        maxFactor: 2,
        excludeNearOne: false,
        randomUnit: () => 0,
      }
    );
    const prunedColMap: SessionMap = structuredClone(colScaled.sessionMap);
    prunedColMap.protectedColumns = prunedColMap.protectedColumns.filter((p) => p.col !== 2);
    const r2 = restoreTable({ rows: colScaled.scaledTable.rows }, prunedColMap, {
      matchStrategy: "value",
    });
    assert.equal(r2.passed, false);
    assert.equal(r2.aborted, true);
    assert.equal(r2.restoredTable, null);
    assert.ok(r2.conflicts.some((c) => c.code === "SESSION_INTEGRITY_MISMATCH"));
  });

  // A6: Shared-unit ranges (10.00–100.00%, 10.00–100.00x) and foreign currency prefix/suffix/ranges
  it("A6: preserves shared-unit %/x ranges and foreign currency prefix/suffix/ranges while restoring bare USD ranges", () => {
    const scaled = scaleFinancialTable(
      {
        rows: [
          ["Item", "Amount"],
          ["A", "$5.00"],
          ["B", "$50.00"],
        ],
      },
      { minFactor: 2, maxFactor: 2, excludeNearOne: false, randomUnit: () => 0 }
    );

    const protectedCases = [
      "10.00\u2013100.00%",
      "10.00\u2013100.00x",
      "10.00 to 100.00%",
      "10.00 EUR",
      "EUR 10.00\u2013100.00",
      "10.00\u2013100.00 EUR",
      "€10.00\u2013100.00",
      "10.00%\u2013100.00%",
    ];
    for (const text of protectedCases) {
      const res = restoreTable(text, scaled.sessionMap, { strictUnmapped: true });
      assert.equal(res.passed, true, `Protected text "${text}" should pass`);
      assert.equal(res.restoredCount, 0, `Protected text "${text}" must have 0 replacements`);
      assert.equal(res.restoredText, text, `Protected text "${text}" must stay unchanged`);
    }

    // Bare range 10.00-100.00 STILL restores both sides cleanly
    const bare = restoreTable("10.00-100.00", scaled.sessionMap, { strictUnmapped: true });
    assert.equal(bare.passed, true);
    assert.equal(bare.restoredCount, 2);
    assert.equal(bare.restoredText, "$5.00-$50.00");
  });

  // B2 (Standalone verifyBalance) + A2 (All Excel error literals #SPILL!, #CALC!)
  it("B2/A2: verifies bare-integer 1000+1000=2000 in standalone verifyBalance and catches #SPILL!/#CALC! in implicit column ratio", () => {
    // B2: A=500, B=500, T=1000 * 2 -> scaledTable.csv passed directly to standalone verifyBalance
    const bareEqs: BalanceEquation[] = [{ id: "sum", type: "sum", target: "T", terms: ["A", "B"] }];
    const scaled = scaleFinancialTable(
      {
        rows: [
          ["Item", "Amount"],
          ["A", "500"],
          ["B", "500"],
          ["T", "1000"],
        ],
      },
      {
        equations: bareEqs,
        minFactor: 2,
        maxFactor: 2,
        excludeNearOne: false,
        randomUnit: () => 0,
        strictInputBalance: true,
      }
    );
    assert.equal(scaled.auditReport.passed, true);
    assert.equal(scaled.scaledTable.rows[3]![1], "2000");

    const independent = verifyBalance({ csv: scaled.scaledTable.csv }, bareEqs);
    assert.equal(independent.passed, true);
    assert.equal(independent.auditReport.summary.maxAbsoluteError, "0.00");

    // A2: #SPILL! and #CALC! under N/A operands in implicit column-axis ratio
    const ratioEqs: BalanceEquation[] = [
      { id: "m", axis: "column", type: "ratio", target: "Margin", numerator: "A", denominator: "B" },
    ];
    for (const errLiteral of ["#SPILL!", "#CALC!", "#BLOCKED!", "#FIELD!"]) {
      const rows = [
        ["Item", "A", "B", "Margin"],
        ["Jan", "$1.00", "$4.00", "25.00%"],
        ["Feb", "N/A", "N/A", errLiteral],
      ];
      const v = verifyBalance({ rows }, ratioEqs);
      assert.equal(v.passed, false, `Expected failure for ${errLiteral}`);
      assert.equal(v.auditReport.summary.totalEquations, 2);
      assert.equal(v.auditReport.summary.failedEquations, 1);
      assert.throws(
        () => scaleFinancialTable({ rows }, { equations: ratioEqs, strictInputBalance: true }),
        /UNBALANCED_INPUT/
      );
    }
  });

  // B4 (Atomic batch staging: full 256-session store experiences 0 writes & 0 evictions on batch > 4 MiB) + P2 (UNBALANCED_INPUT exact equation counts)
  it("B4/P2 (MCP): stages batch sessions atomically with 0 evictions on full 256-session store overflow and preserves exact UNBALANCED_INPUT equation counts", () => {
    const server = createMcpServer();
    server.handlePayload({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "r4-b4", version: "1.0" } },
    });

    // Fill SessionStore to exact capacity (256 sessions)
    const originalIds: string[] = [];
    for (let i = 0; i < 256; i++) {
      const r = server.handlePayload({
        jsonrpc: "2.0",
        id: 100 + i,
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
      const sid = ((r.result as Record<string, unknown>).structuredContent as Record<string, unknown>)
        .sessionId as string;
      originalIds.push(sid);
    }

    assert.equal(server.sessionStore.size(), 256);
    const bytesBefore = server.sessionStore.totalBytes();

    // Send oversized batch (2 items x n=400,000 -> ~4.8 MiB wire response > 4 MiB)
    const bigNote = "a".repeat(400_000);
    const batchRes = server.handlePayload([
      {
        jsonrpc: "2.0",
        id: 1001,
        method: "tools/call",
        params: {
          name: "scale_financial_table",
          arguments: {
            rows: [
              ["Item", "Amount", "Notes"],
              ["A", "$123.45", bigNote],
            ],
            minFactor: 2,
            maxFactor: 2,
            excludeNearOne: false,
            outputFormat: "all",
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 1002,
        method: "tools/call",
        params: {
          name: "scale_financial_table",
          arguments: {
            rows: [
              ["Item", "Amount", "Notes"],
              ["A", "$123.45", bigNote],
            ],
            minFactor: 2,
            maxFactor: 2,
            excludeNearOne: false,
            outputFormat: "all",
          },
        },
      },
    ]) as unknown as Record<string, unknown>;

    assert.equal((batchRes.error as Record<string, unknown>).code, -32000);
    // Exact 0 writes, 0 byte delta, ALL 256 original sessions STILL alive!
    assert.equal(server.sessionStore.size(), 256);
    assert.equal(server.sessionStore.totalBytes(), bytesBefore);
    for (const sid of originalIds) {
      assert.ok(server.sessionStore.peek(sid) !== null, `Session ${sid} was unexpectedly evicted!`);
    }

    // P2: strictInputBalance UNBALANCED_INPUT preserves exact totalEquations=1, failedEquations=1 in MCP summary
    const strictRes = server.handlePayload({
      jsonrpc: "2.0",
      id: 2001,
      method: "tools/call",
      params: {
        name: "scale_financial_table",
        arguments: {
          rows: [
            ["Item", "Amount"],
            ["A", "$123.45"],
            ["B", "$12.00"],
            ["T", "$135.45"],
          ],
          equations: [{ id: "bad", type: "sum", target: "T", terms: ["B"] }],
          strictInputBalance: true,
        },
      },
    }) as unknown as Record<string, unknown>;
    const strictResult = strictRes.result as Record<string, unknown>;
    assert.equal(strictResult.isError, true);
    const sc = strictResult.structuredContent as {
      passed: boolean;
      errorCode: string;
      summary: { totalEquations: number; failedEquations: number };
    };
    assert.equal(sc.passed, false);
    assert.equal(sc.errorCode, "UNBALANCED_INPUT");
    assert.equal(sc.summary.totalEquations, 1);
    assert.equal(sc.summary.failedEquations, 1);
    assert.equal(JSON.stringify(strictResult).includes("123.45"), false);
  });
});
