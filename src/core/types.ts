export type Locale = "en-US";

export type NegativeStyle =
  | "minus-before-dollar"
  | "minus-after-dollar"
  | "minus-no-dollar"
  | "parens-outside-dollar"
  | "parens-inside-dollar"
  | "parens-no-dollar"
  | "trailing-minus-dollar"
  | "trailing-minus";

export interface MoneyFormat {
  hasDollar: boolean;
  hasCommas: boolean;
  decimals: 0 | 2;
  negativeStyle: NegativeStyle;
  explicitPlus?: boolean;
}

export interface ParsedMoney {
  kind: "money";
  cents: bigint;
  format: MoneyFormat;
  raw: string;
}

export type ProtectionReason =
  | "empty"
  | "sentinel"
  | "percentage"
  | "multiple"
  | "date_or_period"
  | "identifier"
  | "year_like"
  | "leading_zero_code"
  | "scientific_notation"
  | "mixed_text"
  | "protected_column"
  | "protected_row"
  | "non_us_currency"
  | "unparsed";

export interface ProtectedCell {
  kind: "protected";
  reason: ProtectionReason;
  raw: string;
}

export type ClassifiedCell = ParsedMoney | ProtectedCell;

export type TableInput =
  | string
  | string[][]
  | { rows: string[][] }
  | { csv: string }
  | { tsv: string };

export type RowRef = number | string;
export type ColRef = number | string;

export interface EquationTerm {
  ref: RowRef;
  sign?: 1 | -1;
}

export interface SumEquation {
  id?: string;
  label?: string;
  type: "sum";
  axis?: "row" | "column";
  target: RowRef;
  terms: Array<RowRef | EquationTerm>;
  columns?: ColRef[];
  rows?: RowRef[];
}

export interface DiffEquation {
  id?: string;
  label?: string;
  type: "diff";
  axis?: "row" | "column";
  target: RowRef;
  minuend: RowRef;
  subtrahend: RowRef | RowRef[];
  columns?: ColRef[];
  rows?: RowRef[];
}

export interface RatioEquation {
  id?: string;
  label?: string;
  type: "ratio";
  axis?: "row" | "column";
  target: RowRef;
  numerator: RowRef;
  denominator: RowRef;
  decimals?: number;
  columns?: ColRef[];
  rows?: RowRef[];
}

export type BalanceEquation = SumEquation | DiffEquation | RatioEquation;

export interface ScaleOptions {
  equations?: BalanceEquation[];
  hasHeaderRow?: boolean;
  labelColumn?: number;
  minFactor?: number;
  maxFactor?: number;
  excludeNearOne?: [number, number] | false;
  protectedColumns?: ColRef[];
  protectedRows?: RowRef[];
  includeColumns?: ColRef[];
  includePrivacyNote?: boolean;
  strictInputBalance?: boolean;
  /**
   * When true, any residual unmasked numeric strings in prose or scientific notation
   * cells also mark `auditReport.passed = false` and suppress `privacyNote`.
   */
  strictPrivacy?: boolean;
  /**
   * Optional unit RNG in [0, 1) strictly for deterministic tests.
   * When omitted, CSPRNG (`globalThis.crypto.getRandomValues`) is always used.
   */
  randomUnit?: () => number;
}

export interface SessionCellEntry {
  row: number;
  col: number;
  originalRaw: string;
  originalCents: string;
  scaledRaw: string;
  scaledCents: string;
  format: MoneyFormat;
}

export interface ValueIndexEntry {
  originalCents: string;
  originalRaw: string;
  cells: string[];
}

export interface ValueCollision {
  scaledCents: string;
  scaledExamples: string[];
  originalCentsList: string[];
  originalExamples: string[];
}

export interface ProtectedColumnInfo {
  col: number;
  header: string;
  reason: string;
}

export type CellFingerprintEntry = [col: number, raw: string];

export interface ProtectedRowInfo {
  row: number;
  label: string;
  fingerprint: CellFingerprintEntry[];
  reason: string;
}

export interface SessionMap {
  version: "1.0.0";
  locale: Locale;
  createdAt: string;
  factor: number;
  factorNumerator: string;
  factorDenominator: string;
  hasHeaderRow: boolean;
  labelColumn: number;
  rowCount: number;
  colCount: number;
  headers: string[];
  rowLabels: string[];
  rowFingerprints: CellFingerprintEntry[][];
  scaledColumns: number[];
  protectedColumns: ProtectedColumnInfo[];
  protectedRows: ProtectedRowInfo[];
  cells: Record<string, SessionCellEntry>;
  valueIndex: Record<string, ValueIndexEntry[]>;
  collisions: ValueCollision[];
}

export interface EquationAuditEntry {
  id: string;
  label?: string;
  type: "sum" | "diff" | "ratio";
  column?: string;
  target: string;
  originalExpected?: string;
  originalActual?: string;
  originalError?: string;
  scaledExpected: string;
  scaledActual: string;
  scaledError: string;
  passed: boolean;
}

export type VerificationStatus = "verified" | "unverified_no_equations" | "failed";

export interface AuditReportSummary {
  totalEquations: number;
  passedEquations: number;
  failedEquations: number;
  maxAbsoluteError: string;
  scaledCellCount: number;
  protectedCellCount: number;
  collisionCount: number;
  verificationStatus?: VerificationStatus;
}

export interface AuditReport {
  schemaVersion: "1.0.0";
  tool: "balance-mask";
  locale: Locale;
  generatedAt: string;
  passed: boolean;
  summary: AuditReportSummary;
  equations: EquationAuditEntry[];
  warnings: string[];
}

export interface FormattedTable {
  rows: string[][];
  csv: string;
  tsv: string;
}

export interface ScaleResult {
  scaledTable: FormattedTable;
  sessionMap: SessionMap;
  auditReport: AuditReport;
  privacyNote?: string;
}

export interface VerifyOptions {
  hasHeaderRow?: boolean;
  labelColumn?: number;
}

export interface VerifyResult {
  passed: boolean;
  auditReport: AuditReport;
}

export type RestoreConflictCode =
  | "MISSING_SESSION_FIELD"
  | "INVALID_SESSION_MAP"
  | "SESSION_INTEGRITY_MISMATCH"
  | "VALUE_COLLISION"
  | "CELL_MISMATCH"
  | "HEADER_MISMATCH"
  | "ROW_IDENTITY_MISMATCH"
  | "PROTECTED_ROW_IDENTITY_MISMATCH"
  | "DIMENSION_MISMATCH"
  | "UNMAPPED_VALUE"
  | "PRECISION_LOSS";

export interface RestoreConflict {
  code: RestoreConflictCode;
  message: string;
  location?: string;
  scaledToken?: string;
  candidates?: string[];
}

export interface RestoreOptions {
  mode?: "auto" | "table" | "text";
  format?: "rows" | "csv" | "tsv";
  matchStrategy?: "position" | "value";
  strictUnmapped?: boolean;
  preserveTextStyle?: boolean;
}

export interface RestoreResult {
  status: "restored" | "partial" | "conflict" | "error";
  passed: boolean;
  aborted: boolean;
  mode: "table" | "text";
  restoredTable: FormattedTable | null;
  restoredText: string | null;
  restoredCount: number;
  unmappedTokens: Array<{ token: string; location: string }>;
  conflicts: RestoreConflict[];
}
