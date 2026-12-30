import { buildFormattedTable, normalizeTableInput } from "./csv.js";
import {
  cellKey,
  evaluateConcreteEquation,
  expandEquations,
  resolveColIndex,
  resolveRowIndex,
  sortLinearEquationsTopDown,
  type ConcreteLinearEquation,
} from "./equations.js";
import {
  absBigInt,
  classifyCell,
  detectProtectedHeaderReason,
  formatCentsDecimal,
  formatEnUsMoney,
  roundHalfAwayFromZero,
} from "./money.js";
import { generateScaleFactor } from "./random.js";
import type {
  AuditReport,
  EquationAuditEntry,
  MoneyFormat,
  ParsedMoney,
  ProtectedColumnInfo,
  ScaleOptions,
  ScaleResult,
  SessionCellEntry,
  SessionMap,
  TableInput,
  ValueCollision,
  ValueIndexEntry,
} from "./types.js";

export const DEFAULT_PRIVACY_NOTE = [
  "[Privacy Note: Financial figures were balance-scaled locally via balance-mask (SheetMask). Keep structure and tokens unchanged.]",
  "[Do not reformat, round, or infer original values; all ratios and balance equations remain preserved.]",
].join("\n");

interface WorkingCell {
  row: number;
  col: number;
  originalRaw: string;
  originalCents: bigint;
  format: MoneyFormat;
  unitCents: bigint; // 1n for cents (.xx), 100n for pure whole dollars
  scaledCents: bigint;
  fixed: boolean;
}

/**
 * Allocate discrepancy `delta` (in multiples of `unit`) across unfixed terms
 * of a linear equation using exact BigInt Largest Remainder (minimum residual).
 */
function reconcileEquationTerms(
  eq: ConcreteLinearEquation,
  working: Map<string, WorkingCell>,
  factorNum: bigint,
  factorDen: bigint
): void {
  const targetCell = working.get(cellKey(eq.target.row, eq.target.col));
  if (!targetCell) {
    return;
  }

  // Ensure target is fixed first (roots default to naive rounded scaled value)
  targetCell.fixed = true;

  let fixedSum = 0n;
  const unfixed: Array<{ cell: WorkingCell; sign: 1 | -1; key: string }> = [];

  for (const term of eq.terms) {
    const key = cellKey(term.coord.row, term.coord.col);
    const cell = working.get(key);
    if (!cell) {
      // Empty/sentinel term counts as 0n and stays protected
      continue;
    }
    if (cell.fixed) {
      fixedSum += term.sign === 1 ? cell.scaledCents : -cell.scaledCents;
    } else {
      unfixed.push({ cell, sign: term.sign, key });
    }
  }

  if (unfixed.length === 0) {
    return;
  }

  let currentUnfixedSum = 0n;
  for (const item of unfixed) {
    currentUnfixedSum += item.sign === 1 ? item.cell.scaledCents : -item.cell.scaledCents;
  }

  const unit = targetCell.unitCents;
  let delta = targetCell.scaledCents - (fixedSum + currentUnfixedSum);

  if (delta !== 0n) {
    const stepDirection = delta > 0n ? 1n : -1n;
    let remainingSteps = absBigInt(delta) / unit;

    // Signed contribution residual numerator over factorDen:
    // u_i = sign_i * (originalCents_i * N - scaledCents_i * D)
    // Larger u_i means adding +sign_i*unit moves closer to the exact scaled value.
    const score = (item: { cell: WorkingCell; sign: 1 | -1 }): bigint => {
      const residual = item.cell.originalCents * factorNum - item.cell.scaledCents * factorDen;
      return item.sign === 1 ? residual : -residual;
    };

    const nonzeroOriginals = unfixed.filter((item) => item.cell.originalCents !== 0n);
    const basePool = nonzeroOriginals.length > 0 ? nonzeroOriginals : unfixed;

    // Guard: avoid collapsing a small non-zero scaled amount (e.g. $0.01) to $0.00 if other terms exist
    const nonCollapsingPool = basePool.filter((item) => {
      const proposed = item.cell.scaledCents + stepDirection * BigInt(item.sign) * unit;
      return proposed !== 0n;
    });
    const activePool = nonCollapsingPool.length > 0 ? nonCollapsingPool : basePool;

    while (remainingSteps > 0n) {
      const sorted = [...activePool].sort((a, b) => {
        const sa = score(a);
        const sb = score(b);
        if (sa !== sb) {
          if (stepDirection > 0n) {
            return sb > sa ? 1 : -1;
          }
          return sa > sb ? 1 : -1;
        }
        // Deterministic tie-breaker: larger absolute original magnitude first, then coordinate order
        const magA = absBigInt(a.cell.originalCents);
        const magB = absBigInt(b.cell.originalCents);
        if (magA !== magB) {
          return magB > magA ? 1 : -1;
        }
        return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
      });

      const batchSize = remainingSteps < BigInt(sorted.length) ? Number(remainingSteps) : sorted.length;
      for (let i = 0; i < batchSize; i++) {
        const item = sorted[i]!;
        item.cell.scaledCents += stepDirection * BigInt(item.sign) * unit;
        remainingSteps -= 1n;
      }
    }
  }

  for (const item of unfixed) {
    item.cell.fixed = true;
  }
}

/**
 * Resolve 2D cross-tab residual mismatches when both row-axis and column-axis
 * equations constrain the same interior cells, using minimal-cost 1-unit transfers.
 */
function reconcile2DCrossTab(
  rowEqs: readonly ConcreteLinearEquation[],
  colEqs: readonly ConcreteLinearEquation[],
  working: Map<string, WorkingCell>,
  factorNum: bigint,
  factorDen: bigint
): void {
  // Build lookup: row -> column equations on that row
  const colEqByRow = new Map<number, ConcreteLinearEquation[]>();
  for (const ceq of colEqs) {
    const r = ceq.target.row;
    const list = colEqByRow.get(r) ?? [];
    list.push(ceq);
    colEqByRow.set(r, list);
  }

  // Sort row equations top-down so parent equations (e.g., Net Operating Income)
  // finalize subtotal targets before child equations (e.g., Total Revenue / Total Expenses)
  // transfer cents among their own leaf rows.
  const sortedRowEqs = sortLinearEquationsTopDown(rowEqs);

  // Group row equations by their structural row-equation signature (targetRow + termRows)
  // preserving top-down topological order via Map insertion order.
  const rowGroups = new Map<string, ConcreteLinearEquation[]>();
  for (const req of sortedRowEqs) {
    const sig = `${req.target.row}=${req.terms.map((t) => `${t.sign}:${t.coord.row}`).join(",")}`;
    const list = rowGroups.get(sig) ?? [];
    list.push(req);
    rowGroups.set(sig, list);
  }

  const evalLinearDelta = (eq: ConcreteLinearEquation): bigint => {
    const t = working.get(cellKey(eq.target.row, eq.target.col));
    if (!t) return 0n;
    let sum = 0n;
    for (const term of eq.terms) {
      const c = working.get(cellKey(term.coord.row, term.coord.col));
      if (!c) continue;
      sum += term.sign === 1 ? c.scaledCents : -c.scaledCents;
    }
    return t.scaledCents - sum;
  };

  for (const groupEqs of rowGroups.values()) {
    // Only adjust leaf columns that participate as terms in a column equation
    const colTermSet = new Set<number>();
    for (const ceq of colEqs) {
      for (const t of ceq.terms) {
        colTermSet.add(t.coord.col);
      }
    }
    const leafColEqs = groupEqs.filter((eq) => colTermSet.has(eq.target.col));
    if (leafColEqs.length < 2) continue;

    // Iteratively transfer 1 unit from a surplus column to a deficit column on the lowest-cost term row
    const maxIters = 1000;
    for (let iter = 0; iter < maxIters; iter++) {
      let plusEq: ConcreteLinearEquation | null = null;
      let minusEq: ConcreteLinearEquation | null = null;

      for (const eq of leafColEqs) {
        const d = evalLinearDelta(eq);
        if (d > 0n && !plusEq) plusEq = eq;
        if (d < 0n && !minusEq) minusEq = eq;
      }

      if (!plusEq || !minusEq) break;

      const cPlus = plusEq.target.col;
      const cMinus = minusEq.target.col;
      const unit = working.get(cellKey(plusEq.target.row, cPlus))?.unitCents ?? 1n;

      // Pick the term row r that preserves r's column equation (assuming same sign in colEq)
      // and minimizes total rounding residual increase
      let bestRow: { row: number; sign: 1 | -1; cost: bigint } | null = null;
      for (const term of plusEq.terms) {
        const r = term.coord.row;
        const cellPlus = working.get(cellKey(r, cPlus));
        const cellMinus = working.get(cellKey(r, cMinus));
        if (!cellPlus || !cellMinus) continue;
        if (cellPlus.originalCents === 0n && cellMinus.originalCents === 0n) continue;

        const stepPlus = BigInt(term.sign) * unit;
        const stepMinus = -BigInt(term.sign) * unit;

        // Avoid zeroing a nonzero cell if alternatives exist
        const newPlus = cellPlus.scaledCents + stepPlus;
        const newMinus = cellMinus.scaledCents + stepMinus;
        const zeroPenalty =
          (cellPlus.originalCents !== 0n && newPlus === 0n ? 1_000_000_000n : 0n) +
          (cellMinus.originalCents !== 0n && newMinus === 0n ? 1_000_000_000n : 0n);

        // Residual error change (L1 in micro-cents)
        const errPlusBefore = absBigInt(cellPlus.originalCents * factorNum - cellPlus.scaledCents * factorDen);
        const errPlusAfter = absBigInt(cellPlus.originalCents * factorNum - newPlus * factorDen);
        const errMinusBefore = absBigInt(cellMinus.originalCents * factorNum - cellMinus.scaledCents * factorDen);
        const errMinusAfter = absBigInt(cellMinus.originalCents * factorNum - newMinus * factorDen);
        const cost = errPlusAfter - errPlusBefore + (errMinusAfter - errMinusBefore) + zeroPenalty;

        if (!bestRow || cost < bestRow.cost) {
          bestRow = { row: r, sign: term.sign, cost };
        }
      }

      if (!bestRow) break;

      const cellPlus = working.get(cellKey(bestRow.row, cPlus))!;
      const cellMinus = working.get(cellKey(bestRow.row, cMinus))!;
      cellPlus.scaledCents += BigInt(bestRow.sign) * unit;
      cellMinus.scaledCents -= BigInt(bestRow.sign) * unit;
    }
  }
}

export function scaleFinancialTable(
  input: TableInput,
  options: ScaleOptions = {}
): ScaleResult {
  const originalRows = normalizeTableInput(input);
  const rowCount = originalRows.length;
  const colCount = originalRows[0]?.length ?? 0;
  const hasHeaderRow = options.hasHeaderRow ?? true;
  const labelColumn = options.labelColumn ?? 0;
  const startRow = hasHeaderRow ? 1 : 0;
  const headers = hasHeaderRow && rowCount > 0 ? [...originalRows[0]!] : [];
  const rowLabels = originalRows.map((r) => r[labelColumn] ?? "");

  // 1. Determine protected columns and protected rows
  const includeColSet = new Set<number>();
  for (const ref of options.includeColumns ?? []) {
    includeColSet.add(resolveColIndex(ref, originalRows, hasHeaderRow));
  }

  const protectedColMap = new Map<number, ProtectedColumnInfo>();
  if (colCount > 0 && labelColumn >= 0 && labelColumn < colCount && !includeColSet.has(labelColumn)) {
    protectedColMap.set(labelColumn, {
      col: labelColumn,
      header: headers[labelColumn] ?? `Col ${labelColumn}`,
      reason: "label_column",
    });
  }

  for (const ref of options.protectedColumns ?? []) {
    const colIdx = resolveColIndex(ref, originalRows, hasHeaderRow);
    protectedColMap.set(colIdx, {
      col: colIdx,
      header: headers[colIdx] ?? `Col ${colIdx}`,
      reason: "explicit_option",
    });
  }

  if (hasHeaderRow) {
    for (let c = 0; c < colCount; c++) {
      if (includeColSet.has(c) || protectedColMap.has(c)) continue;
      const reason = detectProtectedHeaderReason(headers[c] ?? "");
      if (reason !== null) {
        protectedColMap.set(c, {
          col: c,
          header: headers[c] ?? `Col ${c}`,
          reason,
        });
      }
    }
  }

  const protectedRowSet = new Set<number>();
  for (const ref of options.protectedRows ?? []) {
    protectedRowSet.add(resolveRowIndex(ref, originalRows, hasHeaderRow, labelColumn));
  }

  // 2. Generate CSPRNG rational scaling factor
  const rational = generateScaleFactor({
    minFactor: options.minFactor,
    maxFactor: options.maxFactor,
    excludeNearOne: options.excludeNearOne,
    randomUnit: options.randomUnit,
  });
  const factorNum = rational.numerator;
  const factorDen = rational.denominator;

  // 3. Classify every cell and initialize working monetary cells
  const working = new Map<string, WorkingCell>();
  const scaledColSet = new Set<number>();
  let protectedCellCount = 0;

  for (let r = startRow; r < rowCount; r++) {
    for (let c = 0; c < colCount; c++) {
      const raw = originalRows[r]![c]!;
      if (protectedColMap.has(c) || protectedRowSet.has(r)) {
        protectedCellCount += 1;
        continue;
      }

      const cls = classifyCell(raw);
      if (cls.kind === "protected") {
        protectedCellCount += 1;
        continue;
      }

      const money: ParsedMoney = cls;
      const unitCents = money.format.decimals === 0 ? 100n : 1n;
      const scaledUnits = roundHalfAwayFromZero(money.cents * factorNum, factorDen * unitCents);
      working.set(cellKey(r, c), {
        row: r,
        col: c,
        originalRaw: raw,
        originalCents: money.cents,
        format: { ...money.format },
        unitCents,
        scaledCents: scaledUnits * unitCents,
        fixed: false,
      });
      scaledColSet.add(c);
    }
  }

  // 4. Expand & inspect original equations
  const equations = options.equations ?? [];
  const protectedColSet = new Set<number>(protectedColMap.keys());
  const concreteEquations = expandEquations(originalRows, equations, {
    hasHeaderRow,
    labelColumn,
    protectedCols: protectedColSet,
  });

  const warnings: string[] = [];
  const originalEvaluations = new Map<string, ReturnType<typeof evaluateConcreteEquation>>();
  const balancedLinearEqs: ConcreteLinearEquation[] = [];

  for (const eq of concreteEquations) {
    const origEv = evaluateConcreteEquation(originalRows, eq);
    originalEvaluations.set(eq.id, origEv);

    if (eq.kind === "linear") {
      if (!origEv.passed) {
        const msg = `Input equation "${eq.id}" (${eq.targetLabel}) is unbalanced before scaling (original error: ${origEv.errorStr}).`;
        if (options.strictInputBalance) {
          throw new Error(`UNBALANCED_INPUT: ${msg}`);
        }
        warnings.push(msg);
      } else {
        balancedLinearEqs.push(eq);
      }
    }
  }

  // 5. Harmonize decimal precision across connected equations (promote mixed 0/2 decimals to 2 decimals)
  let changedPrecision = true;
  while (changedPrecision) {
    changedPrecision = false;
    for (const eq of balancedLinearEqs) {
      const cells: WorkingCell[] = [];
      const t = working.get(cellKey(eq.target.row, eq.target.col));
      if (t) cells.push(t);
      for (const term of eq.terms) {
        const c = working.get(cellKey(term.coord.row, term.coord.col));
        if (c) cells.push(c);
      }
      const hasTwoDecimals = cells.some((c) => c.unitCents === 1n);
      if (hasTwoDecimals) {
        for (const c of cells) {
          if (c.unitCents !== 1n) {
            c.unitCents = 1n;
            c.format = { ...c.format, decimals: 2 };
            c.scaledCents = roundHalfAwayFromZero(c.originalCents * factorNum, factorDen);
            changedPrecision = true;
          }
        }
      }
    }
  }

  // 6. Reconcile all balanced linear equations to exact 0.00 error
  const rowLinearEqs = balancedLinearEqs.filter((eq) => eq.axis === "row");
  const colLinearEqs = balancedLinearEqs.filter((eq) => eq.axis === "column");

  if (rowLinearEqs.length > 0 && colLinearEqs.length > 0) {
    // 2D cross-tab strategy:
    // (a) Identify root rows (targets of row equations that are not terms of another row eq)
    const rowTermRows = new Set<number>();
    for (const req of rowLinearEqs) {
      for (const t of req.terms) rowTermRows.add(t.coord.row);
    }
    const rootRowSet = new Set<number>();
    for (const req of rowLinearEqs) {
      if (!rowTermRows.has(req.target.row)) {
        rootRowSet.add(req.target.row);
      }
    }

    // (b) Reconcile column equations on root rows first
    const rootColEqs = sortLinearEquationsTopDown(
      colLinearEqs.filter((ceq) => rootRowSet.has(ceq.target.row))
    );
    for (const ceq of rootColEqs) {
      reconcileEquationTerms(ceq, working, factorNum, factorDen);
    }

    // (c) Reconcile row equations in summary (target) columns first
    const colTargetCols = new Set<number>(colLinearEqs.map((c) => c.target.col));
    const summaryRowEqs = sortLinearEquationsTopDown(
      rowLinearEqs.filter((req) => colTargetCols.has(req.target.col))
    );
    for (const req of summaryRowEqs) {
      reconcileEquationTerms(req, working, factorNum, factorDen);
    }

    // (d) Reconcile remaining column equations row by row
    const remainingColEqs = sortLinearEquationsTopDown(
      colLinearEqs.filter((ceq) => !rootRowSet.has(ceq.target.row))
    );
    for (const ceq of remainingColEqs) {
      reconcileEquationTerms(ceq, working, factorNum, factorDen);
    }

    // (e) Reconcile any unfixed leaf-column row equations and eliminate 2D cross-tab drift
    const remainingRowEqs = sortLinearEquationsTopDown(
      rowLinearEqs.filter((req) => !colTargetCols.has(req.target.col))
    );
    for (const req of remainingRowEqs) {
      reconcileEquationTerms(req, working, factorNum, factorDen);
    }

    reconcile2DCrossTab(rowLinearEqs, colLinearEqs, working, factorNum, factorDen);
  } else if (balancedLinearEqs.length > 0) {
    // 1D / Multi-level Tree / Forest DAG strategy
    const sorted = sortLinearEquationsTopDown(balancedLinearEqs);
    for (const eq of sorted) {
      reconcileEquationTerms(eq, working, factorNum, factorDen);
    }
  }

  // 7. Render scaled rows & construct SessionMap + collision index
  const scaledRows: string[][] = originalRows.map((r) => [...r]);
  const sessionCells: Record<string, SessionCellEntry> = {};
  const valueIndexMap = new Map<string, Map<string, { originalRaw: string; cells: string[] }>>();

  for (const [key, cell] of working.entries()) {
    const scaledRaw = formatEnUsMoney(cell.scaledCents, cell.format);
    scaledRows[cell.row]![cell.col] = scaledRaw;

    const originalCentsStr = cell.originalCents.toString();
    const scaledCentsStr = cell.scaledCents.toString();

    sessionCells[key] = {
      row: cell.row,
      col: cell.col,
      originalRaw: cell.originalRaw,
      originalCents: originalCentsStr,
      scaledRaw,
      scaledCents: scaledCentsStr,
      format: cell.format,
    };

    let byOriginal = valueIndexMap.get(scaledCentsStr);
    if (!byOriginal) {
      byOriginal = new Map();
      valueIndexMap.set(scaledCentsStr, byOriginal);
    }
    const existing = byOriginal.get(originalCentsStr);
    if (existing) {
      existing.cells.push(key);
    } else {
      byOriginal.set(originalCentsStr, {
        originalRaw: cell.originalRaw,
        cells: [key],
      });
    }
  }

  const valueIndex: Record<string, ValueIndexEntry[]> = {};
  const collisions: ValueCollision[] = [];

  for (const [scaledCentsStr, byOriginal] of valueIndexMap.entries()) {
    const entries: ValueIndexEntry[] = [];
    for (const [originalCents, info] of byOriginal.entries()) {
      entries.push({
        originalCents,
        originalRaw: info.originalRaw,
        cells: info.cells,
      });
    }
    valueIndex[scaledCentsStr] = entries;

    if (entries.length > 1) {
      const scaledExamples = Array.from(
        new Set(entries.flatMap((e) => e.cells.map((k) => sessionCells[k]!.scaledRaw)))
      );
      collisions.push({
        scaledCents: scaledCentsStr,
        scaledExamples,
        originalCentsList: entries.map((e) => e.originalCents),
        originalExamples: entries.map((e) => e.originalRaw),
      });
      warnings.push(
        `Value collision detected at scaled amount ${scaledExamples[0]}: distinct originals [${entries
          .map((e) => e.originalRaw)
          .join(", ")}] mapped to the same scaled value. Value-based restoration will refuse silent overwrite.`
      );
    }
  }

  // 8. Re-verify rendered output strings end-to-end so auditReport reflects actual serialized truth
  let maxAbsCents = 0n;
  let passedEqs = 0;
  let failedEqs = 0;
  const auditEquations: EquationAuditEntry[] = [];

  for (const eq of concreteEquations) {
    const origEv = originalEvaluations.get(eq.id);
    const scaledEv = evaluateConcreteEquation(scaledRows, eq);

    if (scaledEv.passed) {
      passedEqs += 1;
    } else {
      failedEqs += 1;
    }
    if (scaledEv.errorCentsAbs !== null && scaledEv.errorCentsAbs > maxAbsCents) {
      maxAbsCents = scaledEv.errorCentsAbs;
    }

    auditEquations.push({
      id: scaledEv.id,
      ...(scaledEv.label ? { label: scaledEv.label } : {}),
      type: scaledEv.type,
      ...(scaledEv.column ? { column: scaledEv.column } : {}),
      target: scaledEv.target,
      ...(origEv
        ? {
            originalExpected: origEv.expectedStr,
            originalActual: origEv.actualStr,
            originalError: origEv.errorStr,
          }
        : {}),
      scaledExpected: scaledEv.expectedStr,
      scaledActual: scaledEv.actualStr,
      scaledError: scaledEv.errorStr,
      passed: scaledEv.passed,
    });
  }

  const nowIso = new Date().toISOString();
  const scaledTable = buildFormattedTable(scaledRows);

  const sessionMap: SessionMap = {
    version: "1.0.0",
    locale: "en-US",
    createdAt: nowIso,
    factor: rational.factor,
    factorNumerator: factorNum.toString(),
    factorDenominator: factorDen.toString(),
    hasHeaderRow,
    labelColumn,
    rowCount,
    colCount,
    headers,
    rowLabels,
    scaledColumns: Array.from(scaledColSet).sort((a, b) => a - b),
    protectedColumns: Array.from(protectedColMap.values()).sort((a, b) => a.col - b.col),
    cells: sessionCells,
    valueIndex,
    collisions,
  };

  const auditReport: AuditReport = {
    schemaVersion: "1.0.0",
    tool: "balance-mask",
    locale: "en-US",
    generatedAt: nowIso,
    passed: failedEqs === 0,
    summary: {
      totalEquations: auditEquations.length,
      passedEquations: passedEqs,
      failedEquations: failedEqs,
      maxAbsoluteError: formatCentsDecimal(maxAbsCents),
      scaledCellCount: working.size,
      protectedCellCount,
      collisionCount: collisions.length,
    },
    equations: auditEquations,
    warnings,
  };

  const result: ScaleResult = {
    scaledTable,
    sessionMap,
    auditReport,
  };

  if (options.includePrivacyNote !== false) {
    result.privacyNote = DEFAULT_PRIVACY_NOTE;
  }

  return result;
}
