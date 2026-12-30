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
  ceilDivBigInt,
  classifyCell,
  detectProtectedHeaderReason,
  floorDivBigInt,
  formatCentsDecimal,
  formatEnUsMoney,
  parseEnUsMoney,
  roundHalfAwayFromZero,
} from "./money.js";
import { generateScaleFactor } from "./random.js";
import type {
  AuditReport,
  CellFingerprintEntry,
  EquationAuditEntry,
  MoneyFormat,
  ParsedMoney,
  ProtectedColumnInfo,
  ProtectedRowInfo,
  ScaleOptions,
  ScaleResult,
  SessionCellEntry,
  SessionMap,
  TableInput,
  ValueCollision,
  ValueIndexEntry,
  VerificationStatus,
} from "./types.js";

export const DEFAULT_PRIVACY_NOTE = [
  "[Privacy Note: Financial figures were balance-scaled locally via balance-mask (SheetMask). Keep structure and tokens unchanged.]",
  "[Do not reformat, round, or infer original values; all ratios and balance equations remain preserved.]",
].join("\n");

// Unified residual currency/scientific scanner covering ASCII & Unicode minus signs (U+2212/U+2013/U+2014),
// currency symbols, prefixed & suffixed ISO codes (e.g. "321.89 USD"), footnotes ("$321.89*", "$321.89†"),
// compound amounts ("$321.89 / $654.32", "$321.89–$654.32"), and scientific notation (A1).
const ISO_CODES_PATTERN =
  "(?:USD|EUR|GBP|JPY|CHF|CNY|RMB|CAD|AUD|NZD|HKD|SGD|KRW|INR|MXN|BRL|SEK|NOK|DKK|PLN|ZAR)";
const EMBEDDED_CURRENCY_SYMBOL_RE =
  /(?:[+-\u2212\u2013\u2014]\s*)?[$€£¥₹₩₽₿]\s*(?:[+-\u2212\u2013\u2014]\s*|\(\s*)?\d|\(\s*[$€£¥₹₩₽₿]\s*\d/;
const EMBEDDED_CURRENCY_PREFIX_ISO_RE = new RegExp(
  `\\b${ISO_CODES_PATTERN}\\s*(?:[$€£¥₹₩₽₿]\\s*)?(?:[+-\\u2212\\u2013\\u2014]\\s*|\\(\\s*)?\\d`,
  "i"
);
const EMBEDDED_CURRENCY_SUFFIX_ISO_RE = new RegExp(
  `\\d(?:\\.\\d+)?\\)?\\s*${ISO_CODES_PATTERN}\\b`,
  "i"
);
const EMBEDDED_SCIENTIFIC_RE =
  /(?<![A-Za-z0-9_])[+-\u2212]?\d+(?:\.\d+)?[eE][+-\u2212]?\d+(?![A-Za-z0-9_])/;

export type ResidualSignalKind = "scientific" | "monetary" | null;

/**
 * Scan any unscaled cell for residual monetary or scientific-notation data (A1).
 * `includePlainMoney`: true for header/label cells (catches headerless tables like "12,345.67"),
 * false for heuristic-protected ID columns (so bare SKU "123456" is not false-flagged).
 */
export function detectResidualMonetarySignal(
  raw: string,
  options?: { includePlainMoney?: boolean }
): ResidualSignalKind {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (EMBEDDED_SCIENTIFIC_RE.test(trimmed)) {
    return "scientific";
  }
  if (
    EMBEDDED_CURRENCY_SYMBOL_RE.test(trimmed) ||
    EMBEDDED_CURRENCY_PREFIX_ISO_RE.test(trimmed) ||
    EMBEDDED_CURRENCY_SUFFIX_ISO_RE.test(trimmed)
  ) {
    return "monetary";
  }
  if (options?.includePlainMoney !== false && parseEnUsMoney(trimmed) !== null) {
    return "monetary";
  }
  return null;
}

export function containsUnmaskedMonetarySignal(raw: string): boolean {
  return detectResidualMonetarySignal(raw, { includePlainMoney: true }) !== null;
}

export class UnbalancedInputError extends Error {
  readonly totalEquations: number;
  readonly failedEquations: number;

  constructor(message: string, totalEquations: number, failedEquations: number) {
    super(message);
    this.name = "UnbalancedInputError";
    this.totalEquations = totalEquations;
    this.failedEquations = failedEquations;
  }
}

interface WorkingCell {
  row: number;
  col: number;
  originalRaw: string;
  originalCents: bigint;
  format: MoneyFormat;
  unitCents: bigint; // 1n for cents (.xx), 100n for pure whole dollars
  scaledCents: bigint;
}

interface BoundedVar {
  key: string;
  cell: WorkingCell | null; // null if protected or empty fixed cell
  lower: bigint; // in component units
  upper: bigint; // in component units (upper - lower <= 1n)
  /** Exact BigInt L1 cost change when selecting upper (b=1) instead of lower (b=0). */
  costDelta: bigint;
}

interface ReducedEquation {
  varIndices: number[];
  coeffs: number[];
  rhs: bigint; // sum(coeffs[k] * b[varIndices[k]]) === rhs
}

const MAX_SEARCH_NODES = 120_000;

/**
 * Partition balanced linear equations into connected components sharing any cell.
 */
function partitionComponents(
  eqs: readonly ConcreteLinearEquation[]
): ConcreteLinearEquation[][] {
  const n = eqs.length;
  if (n === 0) return [];

  const cellToEqs = new Map<string, number[]>();
  const addCell = (key: string, idx: number) => {
    const arr = cellToEqs.get(key) ?? [];
    arr.push(idx);
    cellToEqs.set(key, arr);
  };

  for (let i = 0; i < n; i++) {
    const eq = eqs[i]!;
    addCell(cellKey(eq.target.row, eq.target.col), i);
    for (const t of eq.terms) {
      addCell(cellKey(t.coord.row, t.coord.col), i);
    }
  }

  const visited = new Uint8Array(n);
  const components: ConcreteLinearEquation[][] = [];

  for (let i = 0; i < n; i++) {
    if (visited[i]) continue;
    const comp: ConcreteLinearEquation[] = [];
    const queue = [i];
    visited[i] = 1;

    while (queue.length > 0) {
      const curr = queue.shift()!;
      const eq = eqs[curr]!;
      comp.push(eq);

      const keys = [cellKey(eq.target.row, eq.target.col)];
      for (const t of eq.terms) {
        keys.push(cellKey(t.coord.row, t.coord.col));
      }
      for (const k of keys) {
        for (const neighbor of cellToEqs.get(k) ?? []) {
          if (!visited[neighbor]) {
            visited[neighbor] = 1;
            queue.push(neighbor);
          }
        }
      }
    }
    components.push(comp);
  }

  return components;
}

/**
 * Build exact [floor(y*), ceil(y*)] variable bounds for every cell in a component.
 * - Protected monetary cells are locked to their real original value (P1-3).
 * - Zero cells are locked to 0 (never broken, P0-3).
 * - Positive cells have 0 <= L <= U (never flipped negative, P0-3).
 * - Negative cells have L <= U <= 0 (never flipped positive, P0-3).
 * - Every scalable cell satisfies U - L <= 1 (bounded within < 1 unit of exact y*).
 */
function buildComponentBounds(
  compEqs: readonly ConcreteLinearEquation[],
  working: Map<string, WorkingCell>,
  originalRows: readonly (readonly string[])[],
  unitCents: bigint,
  factorNum: bigint,
  factorDen: bigint
): { vars: BoundedVar[]; varIndexByKey: Map<string, number> } {
  const varIndexByKey = new Map<string, number>();
  const vars: BoundedVar[] = [];

  const registerCell = (row: number, col: number) => {
    const key = cellKey(row, col);
    if (varIndexByKey.has(key)) return;

    const w = working.get(key);
    if (w) {
      const origUnits = w.originalCents / unitCents;
      if (origUnits === 0n) {
        varIndexByKey.set(key, vars.length);
        vars.push({ key, cell: w, lower: 0n, upper: 0n, costDelta: 0n });
        return;
      }
      const scaledNum = origUnits * factorNum;
      const lower = floorDivBigInt(scaledNum, factorDen);
      const upper = ceilDivBigInt(scaledNum, factorDen);
      const rem = scaledNum - lower * factorDen; // 0 <= rem < factorDen
      // L1(upper) - L1(lower) = (factorDen - rem) - rem = factorDen - 2*rem
      const costDelta = upper > lower ? factorDen - 2n * rem : 0n;
      varIndexByKey.set(key, vars.length);
      vars.push({ key, cell: w, lower, upper, costDelta });
      return;
    }

    // Cell is NOT in working: either protected monetary (lock at REAL original value!) or empty/sentinel (0)
    const raw = originalRows[row]?.[col] ?? "";
    const parsed = parseEnUsMoney(raw);
    const fixedUnits = parsed ? parsed.cents / unitCents : 0n;
    varIndexByKey.set(key, vars.length);
    vars.push({ key, cell: null, lower: fixedUnits, upper: fixedUnits, costDelta: 0n });
  };

  for (const eq of compEqs) {
    registerCell(eq.target.row, eq.target.col);
    for (const t of eq.terms) {
      registerCell(t.coord.row, t.coord.col);
    }
  }

  return { vars, varIndexByKey };
}

/**
 * Exact O(n log n) Tree DP solver for pure tree components (each cell is target of
 * at most 1 equation and appears as a term in at most 1 equation).
 * Returns optimal binary assignment per variable in `vars`, or null if infeasible.
 */
function solveTreeComponent(
  compEqs: readonly ConcreteLinearEquation[],
  vars: readonly BoundedVar[],
  varIndexByKey: Map<string, number>
): Int8Array | null {
  // Verify strict tree structure: every target unique, every term cell appears at most once
  const targetToEq = new Map<number, ConcreteLinearEquation>();
  const termUsage = new Map<number, number>();

  for (const eq of compEqs) {
    const tIdx = varIndexByKey.get(cellKey(eq.target.row, eq.target.col))!;
    if (targetToEq.has(tIdx)) {
      return null; // Not a tree (multiple equations share same target, e.g. 2D grand total)
    }
    targetToEq.set(tIdx, eq);
    for (const t of eq.terms) {
      const cIdx = varIndexByKey.get(cellKey(t.coord.row, t.coord.col))!;
      const count = (termUsage.get(cIdx) ?? 0) + 1;
      if (count > 1) {
        return null; // Not a tree (shared variable across equations)
      }
      termUsage.set(cIdx, count);
    }
  }

  // Topological order: roots first, leaves last
  const sortedTopDown = sortLinearEquationsTopDown(compEqs);
  const rootEq = sortedTopDown[0]!;
  const rootIdx = varIndexByKey.get(cellKey(rootEq.target.row, rootEq.target.col))!;

  // dpCost[v][b] = minimum subtree L1 delta cost (including v's own costDelta * b), or null if infeasible
  const dpCost: Array<[bigint | null, bigint | null]> = vars.map((v) => [
    0n,
    v.upper > v.lower ? v.costDelta : null,
  ]);
  // Store chosen child b values for reconstruction: dpChoice[v][b] = Map<childIdx, 0 | 1>
  const dpChoice: Array<[Map<number, 0 | 1> | null, Map<number, 0 | 1> | null]> = vars.map(() => [
    null,
    null,
  ]);

  // Process bottom-up (reverse topological order)
  for (let i = sortedTopDown.length - 1; i >= 0; i--) {
    const eq = sortedTopDown[i]!;
    const u = varIndexByKey.get(cellKey(eq.target.row, eq.target.col))!;
    const uVar = vars[u]!;

    // Compute baseline residual R_u = L_u - sum(s_j * L_j)
    let baseChildLowerSum = 0n;
    const children: Array<{ idx: number; sign: 1 | -1 }> = [];
    for (const t of eq.terms) {
      const cIdx = varIndexByKey.get(cellKey(t.coord.row, t.coord.col))!;
      const cVar = vars[cIdx]!;
      baseChildLowerSum += t.sign === 1 ? cVar.lower : -cVar.lower;
      children.push({ idx: cIdx, sign: t.sign });
    }
    const R_u = uVar.lower - baseChildLowerSum;

    const allowedBu: Array<0 | 1> = uVar.upper > uVar.lower ? [0, 1] : [0];
    const newCosts: [bigint | null, bigint | null] = [null, null];
    const newChoices: [Map<number, 0 | 1> | null, Map<number, 0 | 1> | null] = [null, null];

    for (const bu of allowedBu) {
      let forcedSum = 0n;
      let baseCost = bu === 1 ? uVar.costDelta : 0n;
      let impossible = false;
      const choiceMap = new Map<number, 0 | 1>();

      interface ChoiceChild {
        idx: number;
        sign: 1 | -1;
        mc: bigint; // marginal cost of setting x_j = 1 (which increases sum by +1)
        key: string;
      }
      const freeChildren: ChoiceChild[] = [];

      for (const ch of children) {
        const c0 = dpCost[ch.idx]![0];
        const c1 = dpCost[ch.idx]![1];
        if (c0 === null && c1 === null) {
          impossible = true;
          break;
        }
        if (c0 !== null && c1 === null) {
          choiceMap.set(ch.idx, 0);
          baseCost += c0;
          continue;
        }
        if (c0 === null && c1 !== null) {
          choiceMap.set(ch.idx, 1);
          forcedSum += BigInt(ch.sign);
          baseCost += c1;
          continue;
        }
        // Both b=0 and b=1 feasible: transform to x_j in {0, 1} contributing +x_j
        if (ch.sign === 1) {
          baseCost += c0!;
          freeChildren.push({ idx: ch.idx, sign: 1, mc: c1! - c0!, key: vars[ch.idx]!.key });
        } else {
          // -b_j = -1 + (1 - b_j) = -1 + x_j
          forcedSum -= 1n;
          baseCost += c1!;
          freeChildren.push({ idx: ch.idx, sign: -1, mc: c0! - c1!, key: vars[ch.idx]!.key });
        }
      }

      if (impossible) continue;

      const neededBig = BigInt(bu) + R_u - forcedSum;
      if (neededBig < 0n || neededBig > BigInt(freeChildren.length)) {
        continue;
      }
      const needed = Number(neededBig);

      freeChildren.sort((a, b) => {
        if (a.mc !== b.mc) return a.mc < b.mc ? -1 : 1;
        return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
      });

      let totalCost = baseCost;
      for (let k = 0; k < freeChildren.length; k++) {
        const fc = freeChildren[k]!;
        const x = k < needed ? 1 : 0;
        if (x === 1) {
          totalCost += fc.mc;
        }
        const bVal: 0 | 1 = fc.sign === 1 ? (x as 0 | 1) : ((1 - x) as 0 | 1);
        choiceMap.set(fc.idx, bVal);
      }

      newCosts[bu] = totalCost;
      newChoices[bu] = choiceMap;
    }

    dpCost[u] = newCosts;
    dpChoice[u] = newChoices;
  }

  // Pick optimal root assignment
  const r0 = dpCost[rootIdx]![0];
  const r1 = dpCost[rootIdx]![1];
  if (r0 === null && r1 === null) {
    return null;
  }
  const bestRootB: 0 | 1 = r0 !== null && (r1 === null || r0 <= r1) ? 0 : 1;

  // Reconstruct top-down
  const result = new Int8Array(vars.length);
  result[rootIdx] = bestRootB;
  for (const eq of sortedTopDown) {
    const u = varIndexByKey.get(cellKey(eq.target.row, eq.target.col))!;
    const bu = result[u] as 0 | 1;
    const chMap = dpChoice[u]![bu];
    if (!chMap) return null;
    for (const [cIdx, bVal] of chMap.entries()) {
      result[cIdx] = bVal;
    }
  }

  return result;
}

/**
 * Exact Branch-and-Bound solver with iterative bound/unit propagation for general
 * non-tree components (2D cross-tabs, multi-level 2D grids, and overlapping shared-variable systems).
 * Strictly enforces Y_i in [L_i, U_i] (0 sign flips, 0 broken zeros, < 1 unit deviation).
 */
function solveGeneralBoundedComponent(
  compEqs: readonly ConcreteLinearEquation[],
  vars: readonly BoundedVar[],
  varIndexByKey: Map<string, number>
): Int8Array | null {
  // Build compact list of free binary variables (where upper > lower)
  const fullToFree = new Int32Array(vars.length).fill(-1);
  const freeToFull: number[] = [];
  for (let i = 0; i < vars.length; i++) {
    if (vars[i]!.upper > vars[i]!.lower) {
      fullToFree[i] = freeToFull.length;
      freeToFull.push(i);
    }
  }

  const numFree = freeToFull.length;
  const reducedEqs: ReducedEquation[] = [];

  for (const eq of compEqs) {
    const coeffMap = new Map<number, number>();
    let lowerSum = 0n;

    const tIdx = varIndexByKey.get(cellKey(eq.target.row, eq.target.col))!;
    lowerSum -= vars[tIdx]!.lower;
    const tFree = fullToFree[tIdx]!;
    if (tFree !== -1) {
      coeffMap.set(tFree, (coeffMap.get(tFree) ?? 0) - 1);
    }

    for (const t of eq.terms) {
      const cIdx = varIndexByKey.get(cellKey(t.coord.row, t.coord.col))!;
      lowerSum += t.sign === 1 ? vars[cIdx]!.lower : -vars[cIdx]!.lower;
      const cFree = fullToFree[cIdx]!;
      if (cFree !== -1) {
        coeffMap.set(cFree, (coeffMap.get(cFree) ?? 0) + t.sign);
      }
    }

    const varIndices: number[] = [];
    const coeffs: number[] = [];
    for (const [vIdx, coeff] of coeffMap.entries()) {
      if (coeff !== 0) {
        varIndices.push(vIdx);
        coeffs.push(coeff);
      }
    }

    const rhs = -lowerSum; // sum(coeffs * b) + lowerSum === 0  <=>  sum(coeffs * b) === -lowerSum
    if (varIndices.length === 0) {
      if (rhs !== 0n) {
        return null; // Immediately infeasible (e.g. protected cell conflict P1-3)
      }
      continue;
    }
    reducedEqs.push({ varIndices, coeffs, rhs });
  }

  if (numFree === 0 || reducedEqs.length === 0) {
    return new Int8Array(vars.length);
  }

  // Adjacency: variable -> equations containing it
  const varToEqs: number[][] = Array.from({ length: numFree }, () => []);
  for (let ei = 0; ei < reducedEqs.length; ei++) {
    for (const v of reducedEqs[ei]!.varIndices) {
      varToEqs[v]!.push(ei);
    }
  }

  const freeCosts = freeToFull.map((fullIdx) => vars[fullIdx]!.costDelta);

  const assign = new Int8Array(numFree).fill(-1);
  let bestAssign: Int8Array | null = null;
  let bestCost = 0n;
  let nodesVisited = 0;

  // Propagate forced assignments; record trail for fast undo on backtrack
  const propagate = (trail: number[], startEqs?: number[]): boolean => {
    const inQueue = new Uint8Array(reducedEqs.length);
    const queue: number[] = [];
    if (startEqs) {
      for (const ei of startEqs) {
        if (!inQueue[ei]) {
          inQueue[ei] = 1;
          queue.push(ei);
        }
      }
    } else {
      for (let ei = 0; ei < reducedEqs.length; ei++) {
        inQueue[ei] = 1;
        queue.push(ei);
      }
    }

    while (queue.length > 0) {
      const ei = queue.shift()!;
      inQueue[ei] = 0;
      const eq = reducedEqs[ei]!;

      let currentSum = 0n;
      let minRem = 0n;
      let maxRem = 0n;
      let unassignedCount = 0;

      for (let k = 0; k < eq.varIndices.length; k++) {
        const v = eq.varIndices[k]!;
        const c = BigInt(eq.coeffs[k]!);
        const val = assign[v]!;
        if (val === -1) {
          unassignedCount += 1;
          if (c > 0n) maxRem += c;
          else minRem += c;
        } else if (val === 1) {
          currentSum += c;
        }
      }

      const needed = eq.rhs - currentSum;
      if (needed < minRem || needed > maxRem) {
        return false;
      }

      if (unassignedCount > 0 && (needed === minRem || needed === maxRem)) {
        const forceMax = needed === maxRem;
        for (let k = 0; k < eq.varIndices.length; k++) {
          const v = eq.varIndices[k]!;
          if (assign[v] !== -1) continue;
          const c = eq.coeffs[k]!;
          const forcedVal: 0 | 1 = forceMax ? (c > 0 ? 1 : 0) : c > 0 ? 0 : 1;
          assign[v] = forcedVal;
          trail.push(v);
          for (const nextEi of varToEqs[v]!) {
            if (!inQueue[nextEi]) {
              inQueue[nextEi] = 1;
              queue.push(nextEi);
            }
          }
        }
      }
    }

    return true;
  };

  const undo = (trail: number[], savedLen: number) => {
    while (trail.length > savedLen) {
      const v = trail.pop()!;
      assign[v] = -1;
    }
  };

  const computeBounds = (): { currentCost: bigint; lowerBound: bigint } => {
    let currentCost = 0n;
    let lowerBound = 0n;
    for (let v = 0; v < numFree; v++) {
      const val = assign[v]!;
      const c = freeCosts[v]!;
      if (val === 1) {
        currentCost += c;
        lowerBound += c;
      } else if (val === -1 && c < 0n) {
        lowerBound += c;
      }
    }
    return { currentCost, lowerBound };
  };

  const pickBranchVar = (): number => {
    // MRV: pick unassigned variable from the equation with fewest unassigned vars
    let bestEqMin = Infinity;
    let bestVar = -1;
    let bestDegree = -1;

    for (let ei = 0; ei < reducedEqs.length; ei++) {
      const eq = reducedEqs[ei]!;
      let unCount = 0;
      for (const v of eq.varIndices) {
        if (assign[v] === -1) unCount += 1;
      }
      if (unCount === 0) continue;
      if (unCount < bestEqMin) {
        bestEqMin = unCount;
        bestVar = -1;
        bestDegree = -1;
      }
      if (unCount === bestEqMin) {
        for (const v of eq.varIndices) {
          if (assign[v] !== -1) continue;
          const deg = varToEqs[v]!.length;
          if (deg > bestDegree) {
            bestDegree = deg;
            bestVar = v;
          }
        }
      }
    }
    return bestVar;
  };

  const trail: number[] = [];
  if (!propagate(trail)) {
    return null;
  }

  const dfs = (): void => {
    nodesVisited += 1;
    if (nodesVisited > MAX_SEARCH_NODES) {
      return;
    }

    const { currentCost, lowerBound } = computeBounds();
    if (bestAssign !== null && lowerBound >= bestCost) {
      return;
    }

    const branchVar = pickBranchVar();
    if (branchVar === -1) {
      // All equation variables assigned; set any remaining unconstrained free vars optimally
      let total = currentCost;
      const snap = new Int8Array(assign);
      for (let v = 0; v < numFree; v++) {
        if (snap[v] === -1) {
          if (freeCosts[v]! < 0n) {
            snap[v] = 1;
            total += freeCosts[v]!;
          } else {
            snap[v] = 0;
          }
        }
      }
      if (bestAssign === null || total < bestCost) {
        bestCost = total;
        bestAssign = snap;
      }
      return;
    }

    // Try L1-preferred value first
    const firstVal: 0 | 1 = freeCosts[branchVar]! < 0n ? 1 : 0;
    const secondVal: 0 | 1 = firstVal === 1 ? 0 : 1;

    for (const val of [firstVal, secondVal] as const) {
      const savedLen = trail.length;
      assign[branchVar] = val;
      trail.push(branchVar);
      if (propagate(trail, varToEqs[branchVar]!)) {
        dfs();
      }
      undo(trail, savedLen);
      if (nodesVisited > MAX_SEARCH_NODES) {
        return;
      }
    }
  };

  dfs();

  if (!bestAssign) {
    return null;
  }

  const fullResult = new Int8Array(vars.length);
  for (let fv = 0; fv < numFree; fv++) {
    fullResult[freeToFull[fv]!] = bestAssign[fv]!;
  }
  return fullResult;
}

/**
 * Attempt to reconcile all balanced linear equations for a given rational factor.
 * Guarantees zero sign flips, zero broken zeros, protected cells fixed at true value,
 * and every cell within [floor(y*), ceil(y*)].
 */
function attemptReconciliation(
  balancedLinearEqs: readonly ConcreteLinearEquation[],
  working: Map<string, WorkingCell>,
  originalRows: readonly (readonly string[])[],
  factorNum: bigint,
  factorDen: bigint
): { feasible: boolean; failedComponents: string[] } {
  const components = partitionComponents(balancedLinearEqs);
  const failedComponents: string[] = [];

  for (const comp of components) {
    // Check component unit (promote to 1n if any working OR protected cell has non-zero cents)
    let unitCents = 100n;
    for (const eq of comp) {
      const coords = [eq.target, ...eq.terms.map((t) => t.coord)];
      for (const coord of coords) {
        const w = working.get(cellKey(coord.row, coord.col));
        if (w) {
          if (w.unitCents === 1n || w.originalCents % 100n !== 0n) {
            unitCents = 1n;
          }
        } else {
          const parsed = parseEnUsMoney(originalRows[coord.row]?.[coord.col] ?? "");
          if (parsed && (parsed.format.decimals === 2 || parsed.cents % 100n !== 0n)) {
            unitCents = 1n;
          }
        }
      }
    }

    if (unitCents === 1n) {
      for (const eq of comp) {
        const coords = [eq.target, ...eq.terms.map((t) => t.coord)];
        for (const coord of coords) {
          const w = working.get(cellKey(coord.row, coord.col));
          if (w && w.unitCents !== 1n) {
            w.unitCents = 1n;
            w.format = { ...w.format, decimals: 2 };
          }
        }
      }
    }

    // Detect single-axis cycles
    const rowComp = comp.filter((e) => e.axis === "row");
    const colComp = comp.filter((e) => e.axis === "column");
    if (rowComp.length > 0) sortLinearEquationsTopDown(rowComp);
    if (colComp.length > 0) sortLinearEquationsTopDown(colComp);

    const { vars, varIndexByKey } = buildComponentBounds(
      comp,
      working,
      originalRows,
      unitCents,
      factorNum,
      factorDen
    );

    // Fast exact Tree DP when component is a pure tree; otherwise exact bounded B&B solver
    let solution = solveTreeComponent(comp, vars, varIndexByKey);
    if (solution === null) {
      solution = solveGeneralBoundedComponent(comp, vars, varIndexByKey);
    }

    if (solution === null) {
      failedComponents.push(comp.map((e) => e.id).join(", "));
      continue;
    }

    // Apply exact bounded integer solution to working cells
    for (let i = 0; i < vars.length; i++) {
      const v = vars[i]!;
      if (!v.cell) continue;
      const units = solution[i] === 1 ? v.upper : v.lower;
      v.cell.scaledCents = units * unitCents;
    }
  }

  return {
    feasible: failedComponents.length === 0,
    failedComponents,
  };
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
  if (!Number.isInteger(labelColumn) || labelColumn < 0 || (colCount > 0 && labelColumn >= colCount)) {
    throw new Error(
      `UNKNOWN_REFERENCE: labelColumn (${labelColumn}) is out of bounds for table with ${colCount} column(s)`
    );
  }
  const startRow = hasHeaderRow ? 1 : 0;
  const headers = hasHeaderRow && rowCount > 0 ? [...originalRows[0]!] : [];
  const rowLabels = originalRows.map((r) => r[labelColumn] ?? "");

  // 1. Determine protected columns & rows + detect header-vs-currency conflicts (P0-1)
  const includeColSet = new Set<number>();
  for (const ref of options.includeColumns ?? []) {
    includeColSet.add(resolveColIndex(ref, originalRows, hasHeaderRow));
  }

  const explicitProtectedColSet = new Set<number>();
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
    explicitProtectedColSet.add(colIdx);
    protectedColMap.set(colIdx, {
      col: colIdx,
      header: headers[colIdx] ?? `Col ${colIdx}`,
      reason: "explicit_option",
    });
  }

  const warnings: string[] = [];
  let hasCoverageConflict = false;

  if (hasHeaderRow) {
    for (let c = 0; c < colCount; c++) {
      if (includeColSet.has(c) || protectedColMap.has(c)) continue;
      const reason = detectProtectedHeaderReason(headers[c] ?? "");
      if (reason !== null) {
        // Count explicit USD "$" cells inside this heuristic-protected column
        let explicitDollarCount = 0;
        for (let r = startRow; r < rowCount; r++) {
          const parsed = parseEnUsMoney(originalRows[r]![c]!);
          if (parsed && parsed.format.hasDollar) {
            explicitDollarCount += 1;
          }
        }
        protectedColMap.set(c, {
          col: c,
          header: headers[c] ?? `Col ${c}`,
          reason,
        });
        if (explicitDollarCount > 0) {
          hasCoverageConflict = true;
          warnings.push(
            `COLUMN_CURRENCY_CONFLICT: Column "${headers[c] ?? `Col ${c}`}" (col ${c}) was protected by header rule (${reason}) but contains ${explicitDollarCount} explicit USD ($) value(s). Specify includeColumns or protectedColumns explicitly.`
          );
        }
      }
    }
  }

  const protectedRowMap = new Map<number, ProtectedRowInfo>();
  for (const ref of options.protectedRows ?? []) {
    const rowIdx = resolveRowIndex(ref, originalRows, hasHeaderRow, labelColumn);
    protectedRowMap.set(rowIdx, {
      row: rowIdx,
      label: originalRows[rowIdx]?.[labelColumn] ?? "",
      fingerprint: [],
      reason: "explicit_option",
    });
  }

  // A1: Scan skipped header row & label column for embedded/explicit monetary values
  let residualHeaderMoneyCount = 0;
  if (hasHeaderRow && rowCount > 0) {
    for (let c = 0; c < colCount; c++) {
      if (containsUnmaskedMonetarySignal(headers[c] ?? "")) {
        residualHeaderMoneyCount += 1;
      }
    }
  }
  let residualLabelMoneyCount = 0;
  if (colCount > 0 && !includeColSet.has(labelColumn)) {
    for (let r = startRow; r < rowCount; r++) {
      if (containsUnmaskedMonetarySignal(originalRows[r]?.[labelColumn] ?? "")) {
        residualLabelMoneyCount += 1;
      }
    }
  }

  // 2. Expand & validate ALL declared equations against original table (P0-2)
  const equations = options.equations ?? [];
  if (!Array.isArray(equations)) {
    throw new Error("INVALID_EQUATION: options.equations must be an array");
  }
  const protectedColSet = new Set<number>(protectedColMap.keys());
  const concreteEquations = expandEquations(originalRows, equations, {
    hasHeaderRow,
    labelColumn,
    protectedCols: protectedColSet,
  });

  // Key original evaluations by unique concrete `uid` so duplicate column headers never overwrite (P1-7)
  // Evaluate ALL equations before throwing UNBALANCED_INPUT so strict mode reports exact totalEquations/failedEquations (P2)
  const originalEvaluations = new Map<string, ReturnType<typeof evaluateConcreteEquation>>();
  const balancedLinearEqs: ConcreteLinearEquation[] = [];
  let origFailedCount = 0;
  let firstOrigFailMsg: string | null = null;

  for (const eq of concreteEquations) {
    // On original table, keep knownMonetaryCells=undefined? No: pass empty set so unscaled bare year
    // targets like T=2026 still fail when unbalanced; wait: 100+200 != 2026 fails either way!
    const origEv = evaluateConcreteEquation(originalRows, eq);
    originalEvaluations.set(eq.uid, origEv);

    if (!origEv.passed) {
      origFailedCount += 1;
      const msg =
        origEv.failureReason ??
        `Input equation "${eq.id}" (${eq.targetLabel}) is unbalanced before scaling (original error: ${origEv.errorStr}).`;
      if (firstOrigFailMsg === null) {
        firstOrigFailMsg = msg;
      }
      warnings.push(msg);
    } else if (eq.kind === "linear") {
      balancedLinearEqs.push(eq);
    }
  }

  if (options.strictInputBalance && origFailedCount > 0) {
    throw new UnbalancedInputError(
      `UNBALANCED_INPUT: ${firstOrigFailMsg}`,
      concreteEquations.length,
      origFailedCount
    );
  }

  // 3. Classify cells and run bounded reconciliation (retry factor up to 5 times if non-pinned and infeasible)
  const isPinnedFactor =
    Boolean(options.randomUnit) ||
    (options.minFactor !== undefined &&
      options.maxFactor !== undefined &&
      options.minFactor === options.maxFactor);
  const maxAttempts = isPinnedFactor ? 1 : 5;

  let rational = generateScaleFactor({
    minFactor: options.minFactor,
    maxFactor: options.maxFactor,
    excludeNearOne: options.excludeNearOne,
    randomUnit: options.randomUnit,
  });
  let working = new Map<string, WorkingCell>();
  let scaledColSet = new Set<number>();
  let protectedCellCount = 0;
  let residualMixedCount = 0;
  let residualSciCount = 0;
  let reconResult: { feasible: boolean; failedComponents: string[] } = {
    feasible: true,
    failedComponents: [],
  };

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) {
      rational = generateScaleFactor({
        minFactor: options.minFactor,
        maxFactor: options.maxFactor,
        excludeNearOne: options.excludeNearOne,
      });
    }

    const factorNum = rational.numerator;
    const factorDen = rational.denominator;
    working = new Map<string, WorkingCell>();
    scaledColSet = new Set<number>();
    protectedCellCount = 0;
    residualMixedCount = 0;
    residualSciCount = 0;

    for (let r = startRow; r < rowCount; r++) {
      for (let c = 0; c < colCount; c++) {
        const raw = originalRows[r]![c]!;
        const isExplicitProtected = explicitProtectedColSet.has(c) || protectedRowMap.has(r);
        if (protectedColMap.has(c) || protectedRowMap.has(r)) {
          protectedCellCount += 1;
          // A1: Scan EVERY non-explicitly-exempt unscaled cell (including Notes, heuristic-protected columns,
          // non-letter compounds like "$321.89 / $654.32", footnotes "$321.89*", Unicode minus, trailing USD, sci)
          if (c !== labelColumn && !isExplicitProtected) {
            const sig = detectResidualMonetarySignal(raw, { includePlainMoney: false });
            if (sig === "scientific") {
              residualSciCount += 1;
            } else if (sig === "monetary") {
              residualMixedCount += 1;
            } else {
              const cls = classifyCell(raw);
              if (cls.kind === "protected" && cls.reason === "mixed_text" && /\d/.test(raw)) {
                residualMixedCount += 1;
              }
            }
          }
          continue;
        }

        const cls = classifyCell(raw);
        if (cls.kind === "protected") {
          protectedCellCount += 1;
          const sig = detectResidualMonetarySignal(raw, { includePlainMoney: false });
          if (sig === "scientific") {
            residualSciCount += 1;
          } else if (sig === "monetary" || (cls.reason === "mixed_text" && /\d/.test(raw))) {
            residualMixedCount += 1;
          }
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
        });
        scaledColSet.add(c);
      }
    }

    if (balancedLinearEqs.length > 0) {
      reconResult = attemptReconciliation(
        balancedLinearEqs,
        working,
        originalRows,
        factorNum,
        factorDen
      );
      if (reconResult.feasible) {
        break;
      }
    } else {
      reconResult = { feasible: true, failedComponents: [] };
      break;
    }
  }

  if (!reconResult.feasible) {
    warnings.push(
      `RECONCILIATION_INFEASIBLE: Could not reconcile equation component(s) [${reconResult.failedComponents.join(
        "; "
      )}] within zero-preserving, sign-preserving [floor, ceil] rounding bounds (check for protected terms inside equations or over-constrained factor).`
    );
  }

  if (residualHeaderMoneyCount > 0) {
    warnings.push(
      `UNMASKED_HEADER_AMOUNT: Header row contains ${residualHeaderMoneyCount} monetary value(s). If this table has no header row, pass hasHeaderRow: false.`
    );
  }
  if (residualLabelMoneyCount > 0) {
    warnings.push(
      `UNMASKED_LABEL_AMOUNT: Label column contains ${residualLabelMoneyCount} cell(s) with embedded monetary value(s).`
    );
  }
  if (residualMixedCount > 0) {
    warnings.push(
      `UNMASKED_MIXED_TEXT: ${residualMixedCount} mixed-text cell(s) containing embedded numbers or currency symbols were left unmasked.`
    );
  }
  if (residualSciCount > 0) {
    warnings.push(
      `UNMASKED_SCIENTIFIC_NOTATION: ${residualSciCount} scientific-notation cell(s) were left unmasked.`
    );
  }
  if (working.size === 0) {
    warnings.push(
      "NO_CELLS_SCALED: Zero monetary cells were scaled; output still contains original unmasked values."
    );
  }

  const factorNum = rational.numerator;
  const factorDen = rational.denominator;
  const isIdentityFactor = factorNum === factorDen;
  if (isIdentityFactor && options.strictPrivacy) {
    warnings.push(
      "IDENTITY_FACTOR_BLOCKED: Scaling factor 1.0 leaves monetary values unchanged and is rejected under strictPrivacy."
    );
  }

  let unchangedNonZeroCount = 0;
  for (const cell of working.values()) {
    if (cell.originalCents !== 0n && cell.scaledCents === cell.originalCents) {
      unchangedNonZeroCount += 1;
    }
  }
  if (unchangedNonZeroCount > 0 && !isIdentityFactor) {
    warnings.push(
      `ROUNDING_UNCHANGED_CELLS: ${unchangedNonZeroCount} small non-zero cell(s) rounded to their original value under the chosen factor.`
    );
  }

  // 4. Render scaled rows & construct SessionMap + collision index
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
        `VALUE_COLLISION: Scaled amount ${scaledExamples[0]} maps to ${entries.length} distinct original values. Value-based restoration will refuse silent overwrite.`
      );
    }
  }

  // 5. Re-verify rendered output strings end-to-end (passing knownMonetaryCells so scaled bare integers
  // like 1000*2=2000 verify accurately without false year rejection, B2)
  const knownMonetaryCells = new Set<string>(working.keys());
  let maxAbsCents = 0n;
  let passedEqs = 0;
  let failedEqs = 0;
  const auditEquations: EquationAuditEntry[] = [];

  for (const eq of concreteEquations) {
    const origEv = originalEvaluations.get(eq.uid);
    const scaledEv = evaluateConcreteEquation(scaledRows, eq, knownMonetaryCells);
    // An equation that was already broken on input cannot silently earn a green pass via rounding coincidence (P0-2)
    const entryPassed = scaledEv.passed && (origEv ? origEv.passed : true);

    if (entryPassed) {
      passedEqs += 1;
    } else {
      failedEqs += 1;
      if (!scaledEv.passed && origEv?.passed !== false) {
        warnings.push(
          `EQUATION_FAILED: Scaled equation "${scaledEv.id}" (${scaledEv.target}) failed verification (scaled error: ${scaledEv.errorStr}).`
        );
      }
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
      passed: entryPassed,
    });
  }

  const nowIso = new Date().toISOString();
  const scaledTable = buildFormattedTable(scaledRows);
  const sortedScaledCols = Array.from(scaledColSet).sort((a, b) => a - b);

  // A5: Record PER-ROW unscaled (colIndex, rawValue) fingerprints so mixed columns
  // (where row 3 is scaled but rows 1-2 have unscaled SKU/detail) stay in rows 1-2 fingerprints!
  const rowFingerprints: CellFingerprintEntry[][] = originalRows.map((row, r) => {
    const entries: CellFingerprintEntry[] = [];
    for (let c = 0; c < colCount; c++) {
      if (!working.has(cellKey(r, c))) {
        entries.push([c, row[c] ?? ""]);
      }
    }
    return entries;
  });
  for (const pr of protectedRowMap.values()) {
    pr.fingerprint = (rowFingerprints[pr.row] ?? []).map(([c, v]) => [c, v] as CellFingerprintEntry);
  }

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
    rowFingerprints,
    scaledColumns: sortedScaledCols,
    protectedColumns: Array.from(protectedColMap.values()).sort((a, b) => a.col - b.col),
    protectedRows: Array.from(protectedRowMap.values()).sort((a, b) => a.row - b.row),
    cells: sessionCells,
    valueIndex,
    collisions,
  };

  const residualUnmaskedCount =
    residualMixedCount + residualSciCount + residualHeaderMoneyCount + residualLabelMoneyCount;
  const strictPrivacyFailed =
    Boolean(options.strictPrivacy) && (residualUnmaskedCount > 0 || isIdentityFactor);
  const passed =
    failedEqs === 0 &&
    reconResult.feasible &&
    !hasCoverageConflict &&
    working.size > 0 &&
    !strictPrivacyFailed;

  const verificationStatus: VerificationStatus = !passed
    ? "failed"
    : auditEquations.length === 0
      ? "unverified_no_equations"
      : "verified";

  const auditReport: AuditReport = {
    schemaVersion: "1.0.0",
    tool: "balance-mask",
    locale: "en-US",
    generatedAt: nowIso,
    passed,
    summary: {
      totalEquations: auditEquations.length,
      passedEquations: passedEqs,
      failedEquations: failedEqs,
      maxAbsoluteError: formatCentsDecimal(maxAbsCents),
      scaledCellCount: working.size,
      protectedCellCount,
      collisionCount: collisions.length,
      verificationStatus,
    },
    equations: auditEquations,
    warnings,
  };

  const result: ScaleResult = {
    scaledTable,
    sessionMap,
    auditReport,
  };

  // Never attach privacyNote claiming equations & ratios are preserved when scaling or verification failed (P0-1, P1-2)
  if (options.includePrivacyNote !== false && passed && working.size > 0) {
    result.privacyNote = DEFAULT_PRIVACY_NOTE;
  }

  return result;
}
