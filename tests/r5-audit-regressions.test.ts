import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  normalizeTableInput,
  restoreTable,
  scaleFinancialTable,
  verifyBalance,
  type BalanceEquation,
  type TableInput,
} from "../src/index.js";
import { createMcpServer } from "../src/mcp/server.js";

describe("Codex R5 final 3-item closure suite (A6 non-USD $, B4 batch cap, B2 bare CSV string)", () => {
  // 1. P0 (A6): Non-USD currency codes combined with $, compact prefixes (C$, CA$, A$, HK$), and trailing codes
  it("A6: protects CAD $10.00, C$10.00, $10.00 CAD, AUD $10.00, and non-USD dollar ranges while restoring USD", () => {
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

    // Exact Codex R5 mixed USD + CAD repro
    const mixed = restoreTable(
      "The US price is $10.00. The Canadian price is CAD $10.00.",
      scaled.sessionMap,
      { strictUnmapped: true }
    );
    assert.equal(mixed.passed, true);
    assert.equal(mixed.conflicts.length, 0);
    assert.equal(mixed.restoredCount, 1);
    assert.equal(
      mixed.restoredText,
      "The US price is $5.00. The Canadian price is CAD $10.00."
    );

    // All non-USD dollar prefix / compact / suffix / paren / range forms -> 0 replacements
    const protectedForeignCases = [
      "CAD $10.00",
      "CAD ($10.00)",
      "CAD $10.00\u2013$100.00",
      "AUD $10.00",
      "HKD $10.00",
      "SGD $10.00",
      "C$10.00",
      "CA$10.00",
      "(C$10.00)",
      "A$10.00",
      "HK$10.00",
      "NZ$10.00",
      "S$10.00",
      "NT$10.00",
      "MX$10.00",
      "R$10.00",
      "$10.00 CAD",
      "($10.00) CAD",
      "10.00 CAD",
      "$10.00\u2013$100.00 CAD",
    ];
    for (const text of protectedForeignCases) {
      const res = restoreTable(text, scaled.sessionMap, { strictUnmapped: true });
      assert.equal(res.passed, true, `Expected pass for "${text}"`);
      assert.equal(res.restoredCount, 0, `Expected 0 replacements for "${text}"`);
      assert.equal(res.conflicts.length, 0);
      assert.equal(res.restoredText, text, `Expected "${text}" unchanged`);
    }
  });

  // 2. P1 (B4): Single batch creating > maxSessions (257) rejected with -32000 & 0 mutations; 256 succeeds fully
  it("B4: allows 256-item batch with first & last IDs restorable and rejects 257-item batch with -32000 and zero mutation", () => {
    const server = createMcpServer();
    server.handlePayload({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "r5-b4", version: "1.0" } },
    });

    const makeBatchItem = (id: number) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "scale_financial_table",
        arguments: {
          rows: [
            ["Item", "Amount"],
            ["A", "$5.00"],
            ["B", "$50.00"],
          ],
          minFactor: 2,
          maxFactor: 2,
          excludeNearOne: false,
        },
      },
    });

    // 2a. 256-item batch succeeds cleanly and BOTH first & last IDs restore accurately
    const batch256 = Array.from({ length: 256 }, (_, i) => makeBatchItem(i + 1));
    const res256 = server.handlePayload(batch256) as unknown as Array<Record<string, unknown>>;
    assert.equal(Array.isArray(res256), true);
    assert.equal(res256.length, 256);
    assert.equal(server.sessionStore.size(), 256);

    const firstContent = (res256[0]!.result as Record<string, unknown>).structuredContent as {
      sessionId: string;
      scaledTable: { rows: string[][] };
    };
    const lastContent = (res256[255]!.result as Record<string, unknown>).structuredContent as {
      sessionId: string;
      scaledTable: { rows: string[][] };
    };

    const restoreFirst = server.handleMessage({
      jsonrpc: "2.0",
      id: 9001,
      method: "tools/call",
      params: { name: "restore_table", arguments: { sessionId: firstContent.sessionId, rows: firstContent.scaledTable.rows } },
    }) as unknown as Record<string, unknown>;
    assert.equal((restoreFirst.result as Record<string, unknown>).isError, false);
    assert.equal(
      ((restoreFirst.result as Record<string, unknown>).structuredContent as Record<string, unknown>).passed,
      true
    );

    const restoreLast = server.handleMessage({
      jsonrpc: "2.0",
      id: 9002,
      method: "tools/call",
      params: { name: "restore_table", arguments: { sessionId: lastContent.sessionId, rows: lastContent.scaledTable.rows } },
    }) as unknown as Record<string, unknown>;
    assert.equal((restoreLast.result as Record<string, unknown>).isError, false);
    assert.equal(
      ((restoreLast.result as Record<string, unknown>).structuredContent as Record<string, unknown>).passed,
      true
    );

    // 2b. 257-item batch MUST be rejected with -32000, leaving all 256 existing sessions & bytes 100% untouched!
    const bytesBefore = server.sessionStore.totalBytes();
    const all256Ids = res256.map(
      (r) => ((r.result as Record<string, unknown>).structuredContent as { sessionId: string }).sessionId
    );
    const batch257 = Array.from({ length: 257 }, (_, i) => makeBatchItem(10_000 + i));
    const res257 = server.handlePayload(batch257) as unknown as Record<string, unknown>;
    assert.equal((res257.error as Record<string, unknown>).code, -32000);
    assert.equal(server.sessionStore.size(), 256);
    assert.equal(server.sessionStore.totalBytes(), bytesBefore);
    for (const sid of all256Ids) {
      assert.ok(server.sessionStore.peek(sid) !== null, `Existing session ${sid} was unexpectedly evicted`);
    }
  });

  // 3. P1 (B2): Bare CSV string accepted directly by verifyBalance / normalizeTableInput + sanitized TypeError on invalid types
  it("B2: accepts bare CSV string in verifyBalance and throws sanitized TypeError on invalid input types without echoing content", () => {
    const eqs: BalanceEquation[] = [{ id: "sum", type: "sum", target: "T", terms: ["A", "B"] }];
    const scaled = scaleFinancialTable(
      {
        rows: [
          ["Item", "Amount"],
          ["A", "500"],
          ["B", "500"],
          ["T", "1000"],
        ],
      },
      { equations: eqs, minFactor: 2, maxFactor: 2, excludeNearOne: false, randomUnit: () => 0 }
    );

    // Direct bare CSV string call
    const directRes = verifyBalance(scaled.scaledTable.csv, eqs);
    assert.equal(directRes.passed, true);
    assert.equal(directRes.auditReport.summary.maxAbsoluteError, "0.00");

    // Object CSV call still works identically
    const objRes = verifyBalance({ csv: scaled.scaledTable.csv }, eqs);
    assert.equal(objRes.passed, true);
    assert.equal(objRes.auditReport.summary.maxAbsoluteError, "0.00");

    // Invalid input types throw clean TypeError with ZERO echoed input data
    const invalidInputs: unknown[] = [null, undefined, 123456, true, { secret: "$999,999.99" }, ["not-a-row"]];
    for (const bad of invalidInputs) {
      assert.throws(
        () => normalizeTableInput(bad as TableInput),
        (err: unknown) => {
          assert.ok(err instanceof TypeError);
          assert.equal(err.message.includes("999,999.99"), false);
          assert.equal(err.message.includes("123456"), false);
          assert.equal(err.message.includes("Cannot use 'in' operator"), false);
          return true;
        }
      );
    }
  });
});
