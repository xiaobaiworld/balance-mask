import { normalizeTableInput } from "./csv.js";
import {
  absBigInt,
  classifyCell,
  detectProtectedHeaderReason,
  formatCentsDecimal,
  formatPercentageScaled,
  parseEnUsMoney,
  parsePercentage,
  roundHalfAwayFromZero,
} from "./money.js";
import type {
  AuditReport,
  BalanceEquation,
  ColRef,
  EquationAuditEntry,
  RowRef,
  TableInput,
  VerifyOptions,
  VerifyResult,
} from "./types.js";

export interface CellCoord {
  row: number;
  col: number;
}

export interface ConcreteLinearEquation {
  kind: "linear";
  id: string;
  label?: string;
  type: "sum" | "diff";
  axis: "row" | "column";
  columnLabel?: string;
  target: CellCoord;
  targetLabel: string;
  terms: Array<{ coord: CellCoord; sign: 1 | -1 }>;
}

export interface ConcreteRatioEquation {
  kind: "ratio";
  id: string;
  label?: string;
  type: "ratio";
  axis: "row" | "column";
  columnLabel?: string;
  target: CellCoord;
  targetLabel: string;
  numerator: CellCoord;
  denominator: CellCoord;
  decimals?: number;
}

export type ConcreteEquation = ConcreteLinearEquation | ConcreteRatioEquation;

export function cellKey(row: number, col: number): string {
  return `${row}:${col}`;
}

export function resolveRowIndex(
  ref: RowRef,
  rows: readonly (readonly string[])[],
  hasHeaderRow: boolean,
  labelColumn: number
): number {
  if (typeof ref === "number") {
    if (!Number.isInteger(ref) || ref < 0 || ref >= rows.length) {
      throw new Error(`UNKNOWN_REFERENCE: Row index ${ref} is out of bounds (rows=${rows.length})`);
    }
    return ref;
  }

  const needle = ref.trim();
  const startRow = hasHeaderRow ? 1 : 0;
  const exactMatches: number[] = [];
  const ciMatches: number[] = [];

  for (let r = startRow; r < rows.length; r++) {
    const label = (rows[r]?.[labelColumn] ?? "").trim();
    if (label === needle) {
      exactMatches.push(r);
    } else if (label.toLowerCase() === needle.toLowerCase()) {
      ciMatches.push(r);
    }
  }

  if (exactMatches.length === 1) {
    return exactMatches[0]!;
  }
  if (exactMatches.length > 1) {
    throw new Error(`AMBIGUOUS_LABEL: Row label "${ref}" matched multiple rows: ${exactMatches.join(", ")}`);
  }
  if (ciMatches.length === 1) {
    return ciMatches[0]!;
  }
  if (ciMatches.length > 1) {
    throw new Error(`AMBIGUOUS_LABEL: Row label "${ref}" matched multiple rows (case-insensitive): ${ciMatches.join(", ")}`);
  }
  throw new Error(`UNKNOWN_REFERENCE: Row label "${ref}" was not found`);
}

export function resolveColIndex(
  ref: ColRef,
  rows: readonly (readonly string[])[],
  hasHeaderRow: boolean
): number {
  const colCount = rows[0]?.length ?? 0;
  if (typeof ref === "number") {
    if (!Number.isInteger(ref) || ref < 0 || ref >= colCount) {
      throw new Error(`UNKNOWN_REFERENCE: Column index ${ref} is out of bounds (cols=${colCount})`);
    }
    return ref;
  }

  if (!hasHeaderRow || rows.length === 0) {
    throw new Error(`UNKNOWN_REFERENCE: Cannot resolve column name "${ref}" without a header row`);
  }

  const headerRow = rows[0]!;
  const needle = ref.trim();
  const exactMatches: number[] = [];
  const ciMatches: number[] = [];

  for (let c = 0; c < headerRow.length; c++) {
    const header = (headerRow[c] ?? "").trim();
    if (header === needle) {
      exactMatches.push(c);
    } else if (header.toLowerCase() === needle.toLowerCase()) {
      ciMatches.push(c);
    }
  }

  if (exactMatches.length === 1) {
    return exactMatches[0]!;
  }
  if (exactMatches.length > 1) {
    throw new Error(`AMBIGUOUS_LABEL: Column header "${ref}" matched multiple columns: ${exactMatches.join(", ")}`);
  }
  if (ciMatches.length === 1) {
    return ciMatches[0]!;
  }
  if (ciMatches.length > 1) {
    throw new Error(`AMBIGUOUS_LABEL: Column header "${ref}" matched multiple columns: ${ciMatches.join(", ")}`);
  }
  throw new Error(`UNKNOWN_REFERENCE: Column header "${ref}" was not found`);
}

function formatScaledDecimal(absValue: bigint, decimals: number): string {
  if (decimals <= 0) {
    return absValue.toString();
  }
  const scale = 10n ** BigInt(decimals);
  const whole = absValue / scale;
  const frac = absValue % scale;
  return `${whole.toString()}.${frac.toString().padStart(decimals, "0")}`;
}

export function expandEquations(
  rows: readonly (readonly string[])[],
  equations: readonly BalanceEquation[],
  options: {
    hasHeaderRow: boolean;
    labelColumn: number;
    protectedCols?: ReadonlySet<number>;
  }
): ConcreteEquation[] {
  const { hasHeaderRow, labelColumn } = options;
  const colCount = rows[0]?.length ?? 0;
  const startRow = hasHeaderRow ? 1 : 0;
  const headerRow = hasHeaderRow && rows.length > 0 ? rows[0]! : [];

  const defaultProtectedCols = new Set<number>(options.protectedCols ?? []);
  if (!options.protectedCols) {
    for (let c = 0; c < colCount; c++) {
      if (c === labelColumn) {
        defaultProtectedCols.add(c);
        continue;
      }
      if (hasHeaderRow && detectProtectedHeaderReason(headerRow[c] ?? "") !== null) {
        defaultProtectedCols.add(c);
      }
    }
  }

  const concrete: ConcreteEquation[] = [];

  for (let idx = 0; idx < equations.length; idx++) {
    const eq = equations[idx]!;
    const baseId = eq.id ?? `eq-${idx + 1}`;
    const axis = eq.axis ?? "row";

    if (axis === "row") {
      const targetRow = resolveRowIndex(eq.target, rows, hasHeaderRow, labelColumn);
      const targetRowName = (rows[targetRow]?.[labelColumn] ?? `Row ${targetRow}`).trim() || `Row ${targetRow}`;

      const candidateCols: number[] = eq.columns
        ? eq.columns.map((c) => resolveColIndex(c, rows, hasHeaderRow))
        : Array.from({ length: colCount }, (_, c) => c).filter(
            (c) => c !== labelColumn && !defaultProtectedCols.has(c)
          );

      for (const col of candidateCols) {
        const targetRaw = rows[targetRow]?.[col] ?? "";
        const colName = hasHeaderRow ? (headerRow[col] ?? `Col ${col}`).trim() || `Col ${col}` : `Col ${col}`;

        if (eq.type === "ratio") {
          const isExplicit = Boolean(eq.columns);
          if (!isExplicit && !parsePercentage(targetRaw)) {
            continue;
          }
          const numRow = resolveRowIndex(eq.numerator, rows, hasHeaderRow, labelColumn);
          const denRow = resolveRowIndex(eq.denominator, rows, hasHeaderRow, labelColumn);
          concrete.push({
            kind: "ratio",
            id: candidateCols.length > 1 ? `${baseId}@${colName}` : baseId,
            label: eq.label,
            type: "ratio",
            axis: "row",
            columnLabel: colName,
            target: { row: targetRow, col },
            targetLabel: `${targetRowName} @ ${colName}`,
            numerator: { row: numRow, col },
            denominator: { row: denRow, col },
            decimals: eq.decimals,
          });
          continue;
        }

        const isExplicit = Boolean(eq.columns);
        if (!isExplicit && !parseEnUsMoney(targetRaw)) {
          continue;
        }

        const terms: Array<{ coord: CellCoord; sign: 1 | -1 }> = [];
        if (eq.type === "sum") {
          for (const t of eq.terms) {
            if (typeof t === "object" && t !== null) {
              const r = resolveRowIndex(t.ref, rows, hasHeaderRow, labelColumn);
              terms.push({ coord: { row: r, col }, sign: t.sign ?? 1 });
            } else {
              const r = resolveRowIndex(t, rows, hasHeaderRow, labelColumn);
              terms.push({ coord: { row: r, col }, sign: 1 });
            }
          }
        } else {
          const minRow = resolveRowIndex(eq.minuend, rows, hasHeaderRow, labelColumn);
          terms.push({ coord: { row: minRow, col }, sign: 1 });
          const subs = Array.isArray(eq.subtrahend) ? eq.subtrahend : [eq.subtrahend];
          for (const s of subs) {
            const subRow = resolveRowIndex(s, rows, hasHeaderRow, labelColumn);
            terms.push({ coord: { row: subRow, col }, sign: -1 });
          }
        }

        concrete.push({
          kind: "linear",
          id: candidateCols.length > 1 ? `${baseId}@${colName}` : baseId,
          label: eq.label,
          type: eq.type,
          axis: "row",
          columnLabel: colName,
          target: { row: targetRow, col },
          targetLabel: `${targetRowName} @ ${colName}`,
          terms,
        });
      }
    } else {
      // Column-axis equation: e.g., FY Total = Q1 + Q2 + Q3 + Q4 across rows
      const targetCol = resolveColIndex(eq.target, rows, hasHeaderRow);
      const targetColName = hasHeaderRow
        ? (headerRow[targetCol] ?? `Col ${targetCol}`).trim() || `Col ${targetCol}`
        : `Col ${targetCol}`;

      const candidateRows: number[] = eq.rows
        ? eq.rows.map((r) => resolveRowIndex(r, rows, hasHeaderRow, labelColumn))
        : Array.from({ length: Math.max(0, rows.length - startRow) }, (_, i) => startRow + i);

      for (const row of candidateRows) {
        const targetRaw = rows[row]?.[targetCol] ?? "";
        const rowName = (rows[row]?.[labelColumn] ?? `Row ${row}`).trim() || `Row ${row}`;
        const isExplicit = Boolean(eq.rows);

        if (eq.type === "ratio") {
          if (!isExplicit && !parsePercentage(targetRaw)) {
            continue;
          }
          const numCol = resolveColIndex(eq.numerator, rows, hasHeaderRow);
          const denCol = resolveColIndex(eq.denominator, rows, hasHeaderRow);
          concrete.push({
            kind: "ratio",
            id: candidateRows.length > 1 ? `${baseId}@${rowName}` : baseId,
            label: eq.label,
            type: "ratio",
            axis: "column",
            columnLabel: targetColName,
            target: { row, col: targetCol },
            targetLabel: `${rowName} @ ${targetColName}`,
            numerator: { row, col: numCol },
            denominator: { row, col: denCol },
            decimals: eq.decimals,
          });
          continue;
        }

        if (!isExplicit && !parseEnUsMoney(targetRaw)) {
          continue;
        }

        const terms: Array<{ coord: CellCoord; sign: 1 | -1 }> = [];
        if (eq.type === "sum") {
          for (const t of eq.terms) {
            if (typeof t === "object" && t !== null) {
              const c = resolveColIndex(t.ref, rows, hasHeaderRow);
              terms.push({ coord: { row, col: c }, sign: t.sign ?? 1 });
            } else {
              const c = resolveColIndex(t, rows, hasHeaderRow);
              terms.push({ coord: { row, col: c }, sign: 1 });
            }
          }
        } else {
          const minCol = resolveColIndex(eq.minuend, rows, hasHeaderRow);
          terms.push({ coord: { row, col: minCol }, sign: 1 });
          const subs = Array.isArray(eq.subtrahend) ? eq.subtrahend : [eq.subtrahend];
          for (const s of subs) {
            const subCol = resolveColIndex(s, rows, hasHeaderRow);
            terms.push({ coord: { row, col: subCol }, sign: -1 });
          }
        }

        concrete.push({
          kind: "linear",
          id: candidateRows.length > 1 ? `${baseId}@${rowName}` : baseId,
          label: eq.label,
          type: eq.type,
          axis: "column",
          columnLabel: targetColName,
          target: { row, col: targetCol },
          targetLabel: `${rowName} @ ${targetColName}`,
          terms,
        });
      }
    }
  }

  return concrete;
}

export interface EvaluatedEquation {
  id: string;
  label?: string;
  type: "sum" | "diff" | "ratio";
  column?: string;
  target: string;
  expectedStr: string;
  actualStr: string;
  errorStr: string;
  errorCentsAbs: bigint | null;
  passed: boolean;
}

function readCellCentsForEquation(raw: string): { cents: bigint; valid: boolean } {
  const money = parseEnUsMoney(raw);
  if (money) {
    return { cents: money.cents, valid: true };
  }
  const classified = classifyCell(raw);
  if (classified.kind === "protected" && (classified.reason === "empty" || classified.reason === "sentinel")) {
    return { cents: 0n, valid: true };
  }
  return { cents: 0n, valid: false };
}

export function evaluateConcreteEquation(
  rows: readonly (readonly string[])[],
  eq: ConcreteEquation
): EvaluatedEquation {
  if (eq.kind === "linear") {
    const targetRaw = rows[eq.target.row]?.[eq.target.col] ?? "";
    const targetMoney = parseEnUsMoney(targetRaw);
    if (!targetMoney) {
      return {
        id: eq.id,
        label: eq.label,
        type: eq.type,
        column: eq.columnLabel,
        target: eq.targetLabel,
        expectedStr: "0.00",
        actualStr: targetRaw.trim() === "" ? "(empty)" : "NaN",
        errorStr: "NaN",
        errorCentsAbs: null,
        passed: false,
      };
    }

    let expectedCents = 0n;
    for (const term of eq.terms) {
      const termRaw = rows[term.coord.row]?.[term.coord.col] ?? "";
      const parsed = readCellCentsForEquation(termRaw);
      if (!parsed.valid) {
        return {
          id: eq.id,
          label: eq.label,
          type: eq.type,
          column: eq.columnLabel,
          target: eq.targetLabel,
          expectedStr: "NaN",
          actualStr: formatCentsDecimal(targetMoney.cents),
          errorStr: "NaN",
          errorCentsAbs: null,
          passed: false,
        };
      }
      expectedCents += term.sign === 1 ? parsed.cents : -parsed.cents;
    }

    const diffCents = absBigInt(targetMoney.cents - expectedCents);
    return {
      id: eq.id,
      label: eq.label,
      type: eq.type,
      column: eq.columnLabel,
      target: eq.targetLabel,
      expectedStr: formatCentsDecimal(expectedCents),
      actualStr: formatCentsDecimal(targetMoney.cents),
      errorStr: formatCentsDecimal(diffCents),
      errorCentsAbs: diffCents,
      passed: diffCents === 0n,
    };
  }

  // Ratio equation (percentage target = numerator / denominator)
  const targetRaw = rows[eq.target.row]?.[eq.target.col] ?? "";
  const numRaw = rows[eq.numerator.row]?.[eq.numerator.col] ?? "";
  const denRaw = rows[eq.denominator.row]?.[eq.denominator.col] ?? "";

  const targetPct = parsePercentage(targetRaw);
  const numMoney = parseEnUsMoney(numRaw);
  const denMoney = parseEnUsMoney(denRaw);

  if (!targetPct || !numMoney || !denMoney || denMoney.cents === 0n) {
    return {
      id: eq.id,
      label: eq.label,
      type: "ratio",
      column: eq.columnLabel,
      target: eq.targetLabel,
      expectedStr: "NaN",
      actualStr: targetRaw.trim() === "" ? "(empty)" : "NaN",
      errorStr: "NaN",
      errorCentsAbs: null,
      passed: false,
    };
  }

  const decimals = eq.decimals ?? Math.max(2, targetPct.decimals);
  const scaleFactor = 10n ** BigInt(decimals);
  const expectedScaled = roundHalfAwayFromZero(numMoney.cents * 100n * scaleFactor, denMoney.cents);

  let actualScaled = targetPct.scaledValue;
  if (targetPct.decimals < decimals) {
    actualScaled = targetPct.scaledValue * 10n ** BigInt(decimals - targetPct.decimals);
  } else if (targetPct.decimals > decimals) {
    actualScaled = roundHalfAwayFromZero(
      targetPct.scaledValue,
      10n ** BigInt(targetPct.decimals - decimals)
    );
  }

  const diffScaled = absBigInt(actualScaled - expectedScaled);
  return {
    id: eq.id,
    label: eq.label,
    type: "ratio",
    column: eq.columnLabel,
    target: eq.targetLabel,
    expectedStr: formatPercentageScaled(expectedScaled, decimals),
    actualStr: formatPercentageScaled(actualScaled, decimals),
    errorStr: formatScaledDecimal(diffScaled, decimals),
    errorCentsAbs: null,
    passed: diffScaled === 0n,
  };
}

/**
 * Topologically sort linear equations from roots (highest-level totals)
 * down to leaves (lowest-level subtotals). Throws CYCLIC_EQUATIONS if a cycle exists.
 */
export function sortLinearEquationsTopDown(
  linearEqs: readonly ConcreteLinearEquation[]
): ConcreteLinearEquation[] {
  const byTarget = new Map<string, ConcreteLinearEquation[]>();
  for (const eq of linearEqs) {
    const key = cellKey(eq.target.row, eq.target.col);
    const list = byTarget.get(key) ?? [];
    list.push(eq);
    byTarget.set(key, list);
  }

  // Edge: parentEq -> childEq when parentEq uses childEq.target as a term
  const n = linearEqs.length;
  const inDegree = new Array<number>(n).fill(0);
  const adj: number[][] = Array.from({ length: n }, () => []);

  const eqIndexByTarget = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    const k = cellKey(linearEqs[i]!.target.row, linearEqs[i]!.target.col);
    const arr = eqIndexByTarget.get(k) ?? [];
    arr.push(i);
    eqIndexByTarget.set(k, arr);
  }

  for (let parentIdx = 0; parentIdx < n; parentIdx++) {
    const parent = linearEqs[parentIdx]!;
    for (const term of parent.terms) {
      const termKey = cellKey(term.coord.row, term.coord.col);
      const childIndices = eqIndexByTarget.get(termKey);
      if (!childIndices) continue;
      for (const childIdx of childIndices) {
        if (childIdx === parentIdx) {
          throw new Error(`CYCLIC_EQUATIONS: Equation "${parent.id}" references its own target`);
        }
        adj[parentIdx]!.push(childIdx);
        inDegree[childIdx]! += 1;
      }
    }
  }

  const queue: number[] = [];
  for (let i = 0; i < n; i++) {
    if (inDegree[i] === 0) {
      queue.push(i);
    }
  }

  const sorted: ConcreteLinearEquation[] = [];
  while (queue.length > 0) {
    const curr = queue.shift()!;
    sorted.push(linearEqs[curr]!);
    for (const next of adj[curr]!) {
      inDegree[next]! -= 1;
      if (inDegree[next] === 0) {
        queue.push(next);
      }
    }
  }

  if (sorted.length !== n) {
    throw new Error("CYCLIC_EQUATIONS: Circular dependency detected among balance equations");
  }

  return sorted;
}

export function verifyBalance(
  table: TableInput,
  equations: readonly BalanceEquation[],
  options: VerifyOptions = {}
): VerifyResult {
  const rows = normalizeTableInput(table);
  const hasHeaderRow = options.hasHeaderRow ?? true;
  const labelColumn = options.labelColumn ?? 0;

  const concrete = expandEquations(rows, equations, {
    hasHeaderRow,
    labelColumn,
  });

  let maxAbsCents = 0n;
  let passedCount = 0;
  let failedCount = 0;
  const entries: EquationAuditEntry[] = [];

  for (const eq of concrete) {
    const ev = evaluateConcreteEquation(rows, eq);
    if (ev.passed) {
      passedCount += 1;
    } else {
      failedCount += 1;
    }
    if (ev.errorCentsAbs !== null && ev.errorCentsAbs > maxAbsCents) {
      maxAbsCents = ev.errorCentsAbs;
    }

    entries.push({
      id: ev.id,
      ...(ev.label ? { label: ev.label } : {}),
      type: ev.type,
      ...(ev.column ? { column: ev.column } : {}),
      target: ev.target,
      scaledExpected: ev.expectedStr,
      scaledActual: ev.actualStr,
      scaledError: ev.errorStr,
      passed: ev.passed,
    });
  }

  // Count money vs protected cells for accurate standalone report metadata
  let moneyCells = 0;
  let protectedCells = 0;
  const startRow = hasHeaderRow ? 1 : 0;
  for (let r = startRow; r < rows.length; r++) {
    for (let c = 0; c < (rows[r]?.length ?? 0); c++) {
      if (c === labelColumn) {
        protectedCells += 1;
        continue;
      }
      const cls = classifyCell(rows[r]![c]!);
      if (cls.kind === "money") {
        moneyCells += 1;
      } else {
        protectedCells += 1;
      }
    }
  }

  const passed = failedCount === 0;
  const auditReport: AuditReport = {
    schemaVersion: "1.0.0",
    tool: "balance-mask",
    locale: "en-US",
    generatedAt: new Date().toISOString(),
    passed,
    summary: {
      totalEquations: entries.length,
      passedEquations: passedCount,
      failedEquations: failedCount,
      maxAbsoluteError: formatCentsDecimal(maxAbsCents),
      scaledCellCount: moneyCells,
      protectedCellCount: protectedCells,
      collisionCount: 0,
    },
    equations: entries,
    warnings: [],
  };

  return { passed, auditReport };
}
