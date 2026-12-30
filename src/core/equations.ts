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
  VerificationStatus,
  VerifyOptions,
  VerifyResult,
} from "./types.js";

export interface CellCoord {
  row: number;
  col: number;
}

export interface ConcreteLinearEquation {
  kind: "linear";
  uid: string;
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
  uid: string;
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

export interface UnmatchedEquation {
  kind: "unmatched";
  uid: string;
  id: string;
  label?: string;
  type: "sum" | "diff" | "ratio";
  targetLabel: string;
  reason: string;
}

export type ConcreteEquation = ConcreteLinearEquation | ConcreteRatioEquation | UnmatchedEquation;

export function cellKey(row: number, col: number): string {
  return `${row}:${col}`;
}

// Matches ERROR/ERR/NaN/#N/A plus all Excel error literals (#SPILL!, #CALC!, #DIV/0!, #REF!, #VALUE!, #NAME?, #NUM!, #NULL!, etc.) (A2)
const EXPLICIT_ERROR_TOKEN_RE =
  /^(?:error|err|nan|#n\/a|#[a-z0-9_\/]+[!?])$/i;

function isValidRef(ref: unknown): ref is number | string {
  return (typeof ref === "number" && Number.isInteger(ref) && ref >= 0) || typeof ref === "string";
}

/**
 * Strictly validate an equation specification at runtime so malformed types
 * (e.g. type: "bogus" or id: "") are always rejected instead of silently falling through.
 */
export function validateBalanceEquation(eq: unknown, index: number): asserts eq is BalanceEquation {
  if (typeof eq !== "object" || eq === null || Array.isArray(eq)) {
    throw new Error(`INVALID_EQUATION: equations[${index}] must be an object`);
  }
  const obj = eq as Record<string, unknown>;

  if (obj.id !== undefined) {
    if (typeof obj.id !== "string" || obj.id.trim().length === 0) {
      throw new Error(`INVALID_EQUATION: equations[${index}].id must be a non-empty string`);
    }
  }
  if (obj.label !== undefined && typeof obj.label !== "string") {
    throw new Error(`INVALID_EQUATION: equations[${index}].label must be a string`);
  }
  if (obj.axis !== undefined && obj.axis !== "row" && obj.axis !== "column") {
    throw new Error(`INVALID_EQUATION: equations[${index}].axis must be "row" or "column"`);
  }
  if (obj.columns !== undefined) {
    if (!Array.isArray(obj.columns) || !obj.columns.every(isValidRef)) {
      throw new Error(`INVALID_EQUATION: equations[${index}].columns must be an array of column references`);
    }
  }
  if (obj.rows !== undefined) {
    if (!Array.isArray(obj.rows) || !obj.rows.every(isValidRef)) {
      throw new Error(`INVALID_EQUATION: equations[${index}].rows must be an array of row references`);
    }
  }
  if (!isValidRef(obj.target)) {
    throw new Error(`INVALID_EQUATION: equations[${index}].target must be a string label or non-negative integer index`);
  }

  const type = obj.type;
  if (type === "sum") {
    const allowedKeys = new Set(["id", "label", "type", "axis", "target", "terms", "columns", "rows"]);
    for (const k of Object.keys(obj)) {
      if (!allowedKeys.has(k)) {
        throw new Error(`INVALID_EQUATION: equations[${index}] has unexpected property "${k}"`);
      }
    }
    if (!Array.isArray(obj.terms) || obj.terms.length === 0) {
      throw new Error(`INVALID_EQUATION: equations[${index}].terms must be a non-empty array`);
    }
    for (let ti = 0; ti < obj.terms.length; ti++) {
      const term = obj.terms[ti];
      if (isValidRef(term)) continue;
      if (typeof term === "object" && term !== null && !Array.isArray(term)) {
        const tObj = term as Record<string, unknown>;
        for (const tk of Object.keys(tObj)) {
          if (tk !== "ref" && tk !== "sign") {
            throw new Error(`INVALID_EQUATION: equations[${index}].terms[${ti}] has unexpected property "${tk}"`);
          }
        }
        if (!isValidRef(tObj.ref)) {
          throw new Error(`INVALID_EQUATION: equations[${index}].terms[${ti}].ref is invalid`);
        }
        if (tObj.sign !== undefined && tObj.sign !== 1 && tObj.sign !== -1) {
          throw new Error(`INVALID_EQUATION: equations[${index}].terms[${ti}].sign must be 1 or -1`);
        }
        continue;
      }
      throw new Error(`INVALID_EQUATION: equations[${index}].terms[${ti}] is invalid`);
    }
    return;
  }

  if (type === "diff") {
    const allowedKeys = new Set(["id", "label", "type", "axis", "target", "minuend", "subtrahend", "columns", "rows"]);
    for (const k of Object.keys(obj)) {
      if (!allowedKeys.has(k)) {
        throw new Error(`INVALID_EQUATION: equations[${index}] has unexpected property "${k}"`);
      }
    }
    if (!isValidRef(obj.minuend)) {
      throw new Error(`INVALID_EQUATION: equations[${index}].minuend must be a valid reference`);
    }
    const sub = obj.subtrahend;
    const validSub =
      isValidRef(sub) || (Array.isArray(sub) && sub.length > 0 && sub.every(isValidRef));
    if (!validSub) {
      throw new Error(`INVALID_EQUATION: equations[${index}].subtrahend must be a reference or non-empty array of references`);
    }
    return;
  }

  if (type === "ratio") {
    const allowedKeys = new Set([
      "id",
      "label",
      "type",
      "axis",
      "target",
      "numerator",
      "denominator",
      "decimals",
      "columns",
      "rows",
    ]);
    for (const k of Object.keys(obj)) {
      if (!allowedKeys.has(k)) {
        throw new Error(`INVALID_EQUATION: equations[${index}] has unexpected property "${k}"`);
      }
    }
    if (!isValidRef(obj.numerator) || !isValidRef(obj.denominator)) {
      throw new Error(`INVALID_EQUATION: equations[${index}] requires valid numerator and denominator references`);
    }
    if (
      obj.decimals !== undefined &&
      (!Number.isInteger(obj.decimals) || (obj.decimals as number) < 0 || (obj.decimals as number) > 6)
    ) {
      throw new Error(`INVALID_EQUATION: equations[${index}].decimals must be an integer between 0 and 6`);
    }
    return;
  }

  throw new Error(
    `INVALID_EQUATION: equations[${index}].type must be one of "sum", "diff", "ratio" (received ${JSON.stringify(type)})`
  );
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

function formatScaledErrorDecimal(absValue: bigint, decimals: number): string {
  // Always emit at least 2 decimal places so error strings strictly satisfy schema `^\d+\.\d+$`
  if (decimals <= 0) {
    return `${absValue.toString()}.00`;
  }
  const scale = 10n ** BigInt(decimals);
  const whole = absValue / scale;
  const frac = absValue % scale;
  const fracStr = frac.toString().padStart(decimals, "0");
  return decimals === 1 ? `${whole.toString()}.${fracStr}0` : `${whole.toString()}.${fracStr}`;
}

function columnHasNumericActivity(
  rows: readonly (readonly string[])[],
  col: number,
  startRow: number
): boolean {
  for (let r = startRow; r < rows.length; r++) {
    const raw = rows[r]?.[col] ?? "";
    if (parseEnUsMoney(raw) || parsePercentage(raw)) {
      return true;
    }
    const cls = classifyCell(raw);
    if (cls.kind === "protected" && cls.reason === "scientific_notation") {
      return true;
    }
  }
  return false;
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

  // Count duplicate header names so concrete equation IDs never collide across columns (P1-7)
  const headerCounts = new Map<string, number>();
  for (let c = 0; c < colCount; c++) {
    const name = hasHeaderRow ? (headerRow[c] ?? `Col ${c}`).trim() || `Col ${c}` : `Col ${c}`;
    headerCounts.set(name, (headerCounts.get(name) ?? 0) + 1);
  }

  // Count duplicate row labels so column-axis equation IDs never collide across rows
  const rowLabelCounts = new Map<string, number>();
  for (let r = startRow; r < rows.length; r++) {
    const name = (rows[r]?.[labelColumn] ?? `Row ${r}`).trim() || `Row ${r}`;
    rowLabelCounts.set(name, (rowLabelCounts.get(name) ?? 0) + 1);
  }

  const defaultProtectedCols = new Set<number>(options.protectedCols ?? []);
  if (!options.protectedCols) {
    for (let c = 0; c < colCount; c++) {
      if (c === labelColumn) {
        defaultProtectedCols.add(c);
        continue;
      }
      if (hasHeaderRow && detectProtectedHeaderReason(headerRow[c] ?? "") !== null) {
        // Still allow explicit "$" currency columns even in standalone verifyBalance
        let hasExplicitDollar = false;
        for (let r = startRow; r < rows.length; r++) {
          const parsed = parseEnUsMoney(rows[r]?.[c] ?? "");
          if (parsed && parsed.format.hasDollar) {
            hasExplicitDollar = true;
            break;
          }
        }
        if (!hasExplicitDollar) {
          defaultProtectedCols.add(c);
        }
      }
    }
  }

  const concrete: ConcreteEquation[] = [];

  for (let idx = 0; idx < equations.length; idx++) {
    const eq = equations[idx]!;
    validateBalanceEquation(eq, idx);

    const baseId = (eq.id ?? `eq-${idx + 1}`).trim();
    const axis = eq.axis ?? "row";
    let emittedForThisEq = 0;

    if (axis === "row") {
      const targetRow = resolveRowIndex(eq.target, rows, hasHeaderRow, labelColumn);
      const targetRowName = (rows[targetRow]?.[labelColumn] ?? `Row ${targetRow}`).trim() || `Row ${targetRow}`;

      const candidateCols: number[] = eq.columns
        ? eq.columns.map((c) => resolveColIndex(c, rows, hasHeaderRow))
        : Array.from({ length: colCount }, (_, c) => c).filter(
            (c) => c !== labelColumn && !defaultProtectedCols.has(c)
          );

      for (const col of candidateCols) {
        const isExplicit = Boolean(eq.columns);
        const rawColName = hasHeaderRow
          ? (headerRow[col] ?? `Col ${col}`).trim() || `Col ${col}`
          : `Col ${col}`;
        const isDupCol = (headerCounts.get(rawColName) ?? 0) > 1;
        const colName = isDupCol ? `${rawColName} (col ${col})` : rawColName;
        const colIdSuffix = isDupCol ? `${rawColName}[col:${col}]` : rawColName;
        const eqId = candidateCols.length > 1 ? `${baseId}@${colIdSuffix}` : baseId;

        // Only skip a column in implicit mode if the entire column has zero numeric/monetary/percentage activity
        // AND is not the sole candidate column. Never skip a column just because targetRaw is "broken" / "ERROR"!
        if (!isExplicit && candidateCols.length > 1 && !columnHasNumericActivity(rows, col, startRow)) {
          continue;
        }

        if (eq.type === "ratio") {
          const numRow = resolveRowIndex(eq.numerator, rows, hasHeaderRow, labelColumn);
          const denRow = resolveRowIndex(eq.denominator, rows, hasHeaderRow, labelColumn);
          concrete.push({
            kind: "ratio",
            uid: `${idx}:${targetRow}:${col}`,
            id: eqId,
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
          emittedForThisEq += 1;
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
          uid: `${idx}:${targetRow}:${col}`,
          id: eqId,
          label: eq.label,
          type: eq.type,
          axis: "row",
          columnLabel: colName,
          target: { row: targetRow, col },
          targetLabel: `${targetRowName} @ ${colName}`,
          terms,
        });
        emittedForThisEq += 1;
      }

      if (emittedForThisEq === 0) {
        concrete.push({
          kind: "unmatched",
          uid: `${idx}:unmatched`,
          id: baseId,
          label: eq.label,
          type: eq.type,
          targetLabel: targetRowName,
          reason: `Equation "${baseId}" matched zero eligible columns (all non-label columns were protected or absent).`,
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
        const rawRowName = (rows[row]?.[labelColumn] ?? `Row ${row}`).trim() || `Row ${row}`;
        const isDupRow = (rowLabelCounts.get(rawRowName) ?? 0) > 1;
        const rowName = isDupRow ? `${rawRowName} (row ${row})` : rawRowName;
        const rowIdSuffix = isDupRow ? `${rawRowName}[row:${row}]` : rawRowName;
        const eqId = candidateRows.length > 1 ? `${baseId}@${rowIdSuffix}` : baseId;
        const isExplicit = Boolean(eq.rows);

        if (eq.type === "ratio") {
          const numCol = resolveColIndex(eq.numerator, rows, hasHeaderRow);
          const denCol = resolveColIndex(eq.denominator, rows, hasHeaderRow);
          const hasOperands =
            parseEnUsMoney(rows[row]?.[numCol] ?? "") !== null ||
            parseEnUsMoney(rows[row]?.[denCol] ?? "") !== null;
          const hasExplicitErrorTarget = EXPLICIT_ERROR_TOKEN_RE.test(targetRaw.trim());
          // Never skip a row whose numerator/denominator has monetary values OR whose target is an explicit error token (A2)
          if (!isExplicit && !parsePercentage(targetRaw) && !hasOperands && !hasExplicitErrorTarget) {
            continue;
          }
          concrete.push({
            kind: "ratio",
            uid: `${idx}:${row}:${targetCol}`,
            id: eqId,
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
          emittedForThisEq += 1;
          continue;
        }

        // For column-axis linear equations, skip clearly non-monetary rows like percentage/date rows in implicit mode,
        // BUT never skip if any term in the equation is monetary on this row (e.g. Q1=$100, Q2=$200, Total=broken)!
        const termCols: number[] =
          eq.type === "sum"
            ? eq.terms.map((t) =>
                resolveColIndex(typeof t === "object" && t !== null ? t.ref : t, rows, hasHeaderRow)
              )
            : [
                resolveColIndex(eq.minuend, rows, hasHeaderRow),
                ...(Array.isArray(eq.subtrahend) ? eq.subtrahend : [eq.subtrahend]).map((s) =>
                  resolveColIndex(s, rows, hasHeaderRow)
                ),
              ];

        const anyTermMoney = termCols.some((c) => parseEnUsMoney(rows[row]?.[c] ?? "") !== null);
        const hasExplicitErrorTarget = EXPLICIT_ERROR_TOKEN_RE.test(targetRaw.trim());
        if (!isExplicit && !parseEnUsMoney(targetRaw) && !anyTermMoney && !hasExplicitErrorTarget) {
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
          uid: `${idx}:${row}:${targetCol}`,
          id: eqId,
          label: eq.label,
          type: eq.type,
          axis: "column",
          columnLabel: targetColName,
          target: { row, col: targetCol },
          targetLabel: `${rowName} @ ${targetColName}`,
          terms,
        });
        emittedForThisEq += 1;
      }

      if (emittedForThisEq === 0) {
        concrete.push({
          kind: "unmatched",
          uid: `${idx}:unmatched`,
          id: baseId,
          label: eq.label,
          type: eq.type,
          targetLabel: targetColName,
          reason: `Column-axis equation "${baseId}" matched zero eligible rows.`,
        });
      }
    }
  }

  return concrete;
}

export interface EvaluatedEquation {
  uid: string;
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
  failureReason?: string;
}

function readCellCentsForEquation(
  raw: string,
  allowYearLike: boolean
): { cents: bigint; valid: boolean } {
  const money = parseEnUsMoney(raw, { allowYearLike });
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
  eq: ConcreteEquation,
  knownMonetaryCells?: ReadonlySet<string>
): EvaluatedEquation {
  if (eq.kind === "unmatched") {
    return {
      uid: eq.uid,
      id: eq.id,
      label: eq.label,
      type: eq.type,
      target: eq.targetLabel,
      expectedStr: "NaN",
      actualStr: "(empty)",
      errorStr: "NaN",
      errorCentsAbs: null,
      passed: false,
      failureReason: eq.reason,
    };
  }

  if (eq.kind === "linear") {
    const targetRaw = rows[eq.target.row]?.[eq.target.col] ?? "";
    // B2: Cells explicitly referenced by a declared equation are parsed with allowYearLike: true
    // so scaled bare integers (e.g. 1000 + 1000 = 2000) verify accurately in both scaleFinancialTable and standalone verifyBalance.
    const targetAllowYear =
      knownMonetaryCells === undefined ? true : knownMonetaryCells.has(cellKey(eq.target.row, eq.target.col));
    const targetMoney = parseEnUsMoney(targetRaw, { allowYearLike: targetAllowYear });
    if (!targetMoney) {
      return {
        uid: eq.uid,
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
        failureReason: `Target cell for equation "${eq.id}" (${eq.targetLabel}) is not a valid en-US monetary amount.`,
      };
    }

    let expectedCents = 0n;
    for (const term of eq.terms) {
      const termRaw = rows[term.coord.row]?.[term.coord.col] ?? "";
      const termAllowYear =
        knownMonetaryCells === undefined ? true : knownMonetaryCells.has(cellKey(term.coord.row, term.coord.col));
      const parsed = readCellCentsForEquation(termRaw, termAllowYear);
      if (!parsed.valid) {
        return {
          uid: eq.uid,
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
          failureReason: `Term cell at (${term.coord.row}, ${term.coord.col}) for equation "${eq.id}" is not a valid en-US monetary amount.`,
        };
      }
      expectedCents += term.sign === 1 ? parsed.cents : -parsed.cents;
    }

    const diffCents = absBigInt(targetMoney.cents - expectedCents);
    return {
      uid: eq.uid,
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
  const numAllowYear =
    knownMonetaryCells === undefined ? true : knownMonetaryCells.has(cellKey(eq.numerator.row, eq.numerator.col));
  const denAllowYear =
    knownMonetaryCells === undefined ? true : knownMonetaryCells.has(cellKey(eq.denominator.row, eq.denominator.col));
  const numMoney = parseEnUsMoney(numRaw, { allowYearLike: numAllowYear });
  const denMoney = parseEnUsMoney(denRaw, { allowYearLike: denAllowYear });

  if (!targetPct || !numMoney || !denMoney || denMoney.cents === 0n) {
    return {
      uid: eq.uid,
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
      failureReason: `Ratio equation "${eq.id}" (${eq.targetLabel}) has unparseable operand or zero denominator.`,
    };
  }

  const decimals = eq.decimals ?? Math.max(2, targetPct.decimals);
  const scaleFactor = 10n ** BigInt(decimals);
  // Normalize sign so negative denominators (e.g. 1.00 / -4.00 = -25.00%) never throw (P1-2)
  const normNum = denMoney.cents < 0n ? -numMoney.cents : numMoney.cents;
  const normDen = denMoney.cents < 0n ? -denMoney.cents : denMoney.cents;
  const expectedScaled = roundHalfAwayFromZero(normNum * 100n * scaleFactor, normDen);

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
    uid: eq.uid,
    id: eq.id,
    label: eq.label,
    type: "ratio",
    column: eq.columnLabel,
    target: eq.targetLabel,
    expectedStr: formatPercentageScaled(expectedScaled, decimals),
    actualStr: formatPercentageScaled(actualScaled, decimals),
    errorStr: formatScaledErrorDecimal(diffScaled, decimals),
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
  if (!Array.isArray(equations)) {
    throw new Error("INVALID_EQUATION: equations must be an array");
  }
  const rows = normalizeTableInput(table);
  const colCount = rows[0]?.length ?? 0;
  const hasHeaderRow = options.hasHeaderRow ?? true;
  const labelColumn = options.labelColumn ?? 0;
  if (!Number.isInteger(labelColumn) || labelColumn < 0 || (colCount > 0 && labelColumn >= colCount)) {
    throw new Error(
      `UNKNOWN_REFERENCE: labelColumn (${labelColumn}) is out of bounds for table with ${colCount} column(s)`
    );
  }

  const concrete = expandEquations(rows, equations, {
    hasHeaderRow,
    labelColumn,
  });

  let maxAbsCents = 0n;
  let passedCount = 0;
  let failedCount = 0;
  const entries: EquationAuditEntry[] = [];
  const warnings: string[] = [];

  for (const eq of concrete) {
    const ev = evaluateConcreteEquation(rows, eq);
    if (ev.passed) {
      passedCount += 1;
    } else {
      failedCount += 1;
      if (ev.failureReason) {
        warnings.push(ev.failureReason);
      }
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
  const verificationStatus: VerificationStatus =
    !passed ? "failed" : entries.length === 0 ? "unverified_no_equations" : "verified";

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
      verificationStatus,
    },
    equations: entries,
    warnings,
  };

  return { passed, auditReport };
}
