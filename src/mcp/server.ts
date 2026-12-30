#!/usr/bin/env node
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { extname, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  classifyCell,
  normalizeTableInput,
  parseEnUsMoney,
  restoreTable,
  scaleFinancialTable,
  verifyBalance,
  type AuditReport,
  type BalanceEquation,
  type RestoreOptions,
  type ScaleOptions,
  type SessionMap,
  type TableInput,
} from "../index.js";
import { validateBalanceEquation } from "../core/equations.js";
import {
  containsUnmaskedMonetarySignal,
  detectResidualMonetarySignal,
  UnbalancedInputError,
} from "../core/scale.js";

const SERVER_NAME = "balance-mask";
const SERVER_VERSION = "0.1.0";
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const MAX_LOCAL_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB
const MAX_INLINE_INPUT_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_MCP_RESPONSE_BYTES = 4 * 1024 * 1024; // 4 MiB
const DEFAULT_MAX_SESSIONS = 256;
const DEFAULT_MAX_SESSION_TOTAL_BYTES = 16 * 1024 * 1024; // 16 MiB
const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000; // 30 min (lazy expiry on read/write)

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id: string | number | null;
  result: unknown;
}

interface JsonRpcError {
  jsonrpc: "2.0";
  id: string | number | null;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcError;

interface StoredSession {
  sessionMap: SessionMap;
  estimatedBytes: number;
  createdAtMs: number;
  lastAccessedMs: number;
}

class InvalidParamsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidParamsError";
  }
}

class SanitizedMcpError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "SanitizedMcpError";
    this.code = code;
  }
}

/**
 * Private in-process session store keeping original values and scaling factors
 * strictly local to the MCP server process (never exposed to LLM clients, P0-7).
 * Enforces BOTH entry count and cumulative estimated memory byte budgets (B4).
 * TTL is enforced lazily on access/insertion (no background zeroization timer).
 */
export class LocalSessionStore {
  private readonly store = new Map<string, StoredSession>();
  private readonly maxSessions: number;
  private readonly maxTotalBytes: number;
  private readonly ttlMs: number;
  private currentTotalBytes = 0;

  constructor(options?: { maxSessions?: number; maxTotalBytes?: number; ttlMs?: number }) {
    this.maxSessions = options?.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_MAX_SESSION_TOTAL_BYTES;
    this.ttlMs = options?.ttlMs ?? DEFAULT_SESSION_TTL_MS;
  }

  private generateSessionId(): string {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    let hex = "";
    for (const b of bytes) {
      hex += b.toString(16).padStart(2, "0");
    }
    return `bm_sess_${hex}`;
  }

  private estimateBytes(sessionMap: SessionMap): number {
    // Conservative 2x multiplier over UTF-8 JSON representation for JS object heap overhead
    return Buffer.byteLength(JSON.stringify(sessionMap), "utf8") * 2;
  }

  private deleteKey(id: string): void {
    const existing = this.store.get(id);
    if (existing) {
      this.currentTotalBytes = Math.max(0, this.currentTotalBytes - existing.estimatedBytes);
      this.store.delete(id);
    }
  }

  private prune(nowMs: number, incomingBytes: number): void {
    for (const [id, entry] of this.store.entries()) {
      if (nowMs - entry.lastAccessedMs > this.ttlMs) {
        this.deleteKey(id);
      }
    }
    while (
      this.store.size >= this.maxSessions ||
      (this.store.size > 0 && this.currentTotalBytes + incomingBytes > this.maxTotalBytes)
    ) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      this.deleteKey(oldestKey);
    }
  }

  createSessionId(): string {
    return this.generateSessionId();
  }

  estimateSessionBytes(sessionMap: SessionMap): number {
    return this.estimateBytes(sessionMap);
  }

  canAccept(sessionMap: SessionMap, extraPendingBytes = 0): boolean {
    return this.estimateBytes(sessionMap) + extraPendingBytes <= this.maxTotalBytes;
  }

  /** Non-mutating lookup used inside an uncommitted JSON-RPC batch (B4). */
  peek(sessionId: string): SessionMap | null {
    const entry = this.store.get(sessionId);
    if (!entry) return null;
    if (Date.now() - entry.lastAccessedMs > this.ttlMs) {
      return null;
    }
    return entry.sessionMap;
  }

  /** Atomically commit staged batch sessions after the full batch wire response passes size checks (B4). */
  commitStaged(entries: ReadonlyArray<{ id: string; sessionMap: SessionMap; estimatedBytes: number }>): void {
    const now = Date.now();
    for (const item of entries) {
      this.prune(now, item.estimatedBytes);
      this.store.set(item.id, {
        sessionMap: item.sessionMap,
        estimatedBytes: item.estimatedBytes,
        createdAtMs: now,
        lastAccessedMs: now,
      });
      this.currentTotalBytes += item.estimatedBytes;
    }
  }

  put(sessionMap: SessionMap): string {
    const estimatedBytes = this.estimateBytes(sessionMap);
    if (estimatedBytes > this.maxTotalBytes) {
      throw new SanitizedMcpError(
        "SESSION_MEMORY_LIMIT",
        "Session mapping exceeds maximum local session store memory budget."
      );
    }
    const now = Date.now();
    this.prune(now, estimatedBytes);
    const id = this.generateSessionId();
    this.store.set(id, {
      sessionMap,
      estimatedBytes,
      createdAtMs: now,
      lastAccessedMs: now,
    });
    this.currentTotalBytes += estimatedBytes;
    return id;
  }

  get(sessionId: string): SessionMap | null {
    const now = Date.now();
    const entry = this.store.get(sessionId);
    if (!entry) {
      return null;
    }
    if (now - entry.lastAccessedMs > this.ttlMs) {
      this.deleteKey(sessionId);
      return null;
    }
    // Refresh recency (LRU)
    entry.lastAccessedMs = now;
    this.store.delete(sessionId);
    this.store.set(sessionId, entry);
    return entry.sessionMap;
  }

  getMaxSessions(): number {
    return this.maxSessions;
  }

  size(): number {
    return this.store.size;
  }

  totalBytes(): number {
    return this.currentTotalBytes;
  }
}

export const MCP_TOOLS = [
  {
    name: "scale_financial_table",
    description:
      "Locally scale an en-US financial table (from a local .csv/.tsv filePath inside BALANCE_MASK_ALLOWED_DIR or inline rows/csv/tsv) with exact bounded 0.00 balance reconciliation. Enforces strict privacy checks by default, stores the reversible mapping privately in local memory, and returns only the masked table, sanitized audit report, and opaque sessionId. Withholds table output if balance or privacy checks fail.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        filePath: {
          type: "string",
          description:
            "Local path to a .csv or .tsv file inside BALANCE_MASK_ALLOWED_DIR (<= 10 MiB) read directly from disk so raw figures never enter chat context.",
        },
        rows: {
          type: "array",
          description: "2D string array representing the financial table.",
          items: { type: "array", items: { type: "string" } },
        },
        csv: {
          type: "string",
          description: "RFC 4180 CSV string representing the financial table (<= 2 MiB inline).",
        },
        tsv: {
          type: "string",
          description: "Tab-separated string representing the financial table (<= 2 MiB inline).",
        },
        equations: {
          type: "array",
          description: "Declared balance equations (sum, diff, ratio) to reconcile and audit.",
          items: { type: "object" },
        },
        hasHeaderRow: { type: "boolean", default: true },
        labelColumn: { type: "integer", minimum: 0, default: 0 },
        minFactor: { type: "number", exclusiveMinimum: 0 },
        maxFactor: { type: "number", exclusiveMinimum: 0 },
        excludeNearOne: {
          oneOf: [
            { type: "boolean", const: false },
            {
              type: "array",
              minItems: 2,
              maxItems: 2,
              items: { type: "number", exclusiveMinimum: 0 },
            },
          ],
        },
        protectedColumns: {
          type: "array",
          items: { oneOf: [{ type: "integer", minimum: 0 }, { type: "string" }] },
        },
        protectedRows: {
          type: "array",
          items: { oneOf: [{ type: "integer", minimum: 0 }, { type: "string" }] },
        },
        includeColumns: {
          type: "array",
          items: { oneOf: [{ type: "integer", minimum: 0 }, { type: "string" }] },
        },
        includePrivacyNote: { type: "boolean", default: true },
        strictInputBalance: { type: "boolean", default: false },
        strictPrivacy: { type: "boolean", default: true },
        outputFormat: {
          type: "string",
          enum: ["all", "rows", "csv", "tsv"],
          default: "all",
          description: "Select which masked table representation(s) to include in the response.",
        },
      },
    },
  },
  {
    name: "verify_balance",
    description:
      "Verify all declared sum, difference, and ratio accounting equations on an en-US financial table and return an item-by-item audit report.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["equations"],
      properties: {
        rows: {
          type: "array",
          items: { type: "array", items: { type: "string" } },
        },
        csv: { type: "string" },
        tsv: { type: "string" },
        equations: {
          type: "array",
          items: { type: "object" },
        },
        hasHeaderRow: { type: "boolean", default: true },
        labelColumn: { type: "integer", minimum: 0, default: 0 },
      },
    },
  },
  {
    name: "restore_table",
    description:
      "Restore a scaled en-US financial table or AI-generated prose back to original values using the opaque sessionId stored locally by scale_financial_table (or an explicit local sessionMap). Aborts with explicit conflicts on ambiguous collisions or integrity mismatches.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        sessionId: {
          type: "string",
          description: "Opaque local session handle returned by scale_financial_table.",
        },
        sessionMap: {
          type: "object",
          description:
            "Optional explicit SessionMap for trusted local script callers when sessionId is not used (mutually exclusive with sessionId).",
        },
        rows: {
          type: "array",
          items: { type: "array", items: { type: "string" } },
        },
        csv: { type: "string" },
        tsv: { type: "string" },
        text: {
          type: "string",
          description: "AI reply text containing scaled en-US monetary amounts.",
        },
        mode: { type: "string", enum: ["auto", "table", "text"], default: "auto" },
        matchStrategy: { type: "string", enum: ["position", "value"], default: "position" },
        strictUnmapped: { type: "boolean", default: false },
        preserveTextStyle: { type: "boolean", default: false },
      },
    },
  },
] as const;

function assertAllowedKeys(
  args: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  toolName: string
): void {
  const unknown = Object.keys(args).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new InvalidParamsError(`${toolName}: unexpected argument(s): ${unknown.join(", ")}`);
  }
}

function isStringMatrix(val: unknown): val is string[][] {
  return (
    Array.isArray(val) &&
    val.every((row) => Array.isArray(row) && row.every((cell) => typeof cell === "string"))
  );
}

function isRefArray(val: unknown): val is Array<string | number> {
  return (
    Array.isArray(val) &&
    val.every(
      (item) =>
        typeof item === "string" ||
        (typeof item === "number" && Number.isInteger(item) && item >= 0)
    )
  );
}

function assertInlineSizeLimit(val: string | string[][]): void {
  if (typeof val === "string") {
    if (Buffer.byteLength(val, "utf8") > MAX_INLINE_INPUT_BYTES) {
      throw new InvalidParamsError(
        `Inline input exceeds maximum supported size (${MAX_INLINE_INPUT_BYTES} bytes)`
      );
    }
    return;
  }
  let totalBytes = 0;
  for (const row of val) {
    for (const cell of row) {
      totalBytes += Buffer.byteLength(cell, "utf8") + 2;
      if (totalBytes > MAX_INLINE_INPUT_BYTES) {
        throw new InvalidParamsError(
          `Inline rows input exceeds maximum supported size (${MAX_INLINE_INPUT_BYTES} bytes)`
        );
      }
    }
  }
}

/**
 * Safely read a local .csv/.tsv file using:
 * 1) Required BALANCE_MASK_ALLOWED_DIR boundary (B3)
 * 2) Realpath resolution + boundary check + resolved-path extension check
 * 3) Single open file descriptor (`openSync` -> `fstatSync` -> `readSync` -> `closeSync`) to avoid TOCTOU
 * 4) Zero host path echoing in any error returned to the client
 */
function readLocalTableFile(filePath: string): TableInput {
  if (filePath.trim().length === 0 || filePath.includes("\0")) {
    throw new InvalidParamsError("filePath must be a non-empty path without null bytes");
  }

  // Fast reject non-.csv/.tsv paths before touching the filesystem (also re-checked after realpath below)
  const rawExt = extname(filePath).toLowerCase();
  if (rawExt !== ".csv" && rawExt !== ".tsv") {
    throw new InvalidParamsError("filePath must point to a .csv or .tsv file");
  }

  const allowedDir = process.env.BALANCE_MASK_ALLOWED_DIR;
  if (!allowedDir || allowedDir.trim().length === 0) {
    throw new SanitizedMcpError(
      "FILE_ACCESS_DISABLED",
      "Local filePath access requires BALANCE_MASK_ALLOWED_DIR to be configured on the MCP server."
    );
  }

  let resolvedBase: string;
  try {
    resolvedBase = realpathSync(resolve(allowedDir));
  } catch {
    throw new SanitizedMcpError(
      "FILE_ACCESS_CONFIG_ERROR",
      "Configured BALANCE_MASK_ALLOWED_DIR is unavailable or invalid."
    );
  }

  let resolvedTarget: string;
  try {
    resolvedTarget = realpathSync(resolve(filePath));
  } catch {
    throw new SanitizedMcpError(
      "FILE_NOT_FOUND",
      "Requested local table file could not be accessed."
    );
  }

  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + sep)) {
    throw new SanitizedMcpError(
      "PATH_OUTSIDE_ALLOWED_DIR",
      "Requested file resolves outside the configured allowed directory."
    );
  }

  // Validate extension on the RESOLVED real path (prevents symlink extension bypass)
  const ext = extname(resolvedTarget).toLowerCase();
  if (ext !== ".csv" && ext !== ".tsv") {
    throw new InvalidParamsError("filePath must resolve to a .csv or .tsv file");
  }

  let fd: number;
  try {
    fd = openSync(resolvedTarget, fsConstants.O_RDONLY);
  } catch {
    throw new SanitizedMcpError(
      "FILE_ACCESS_DENIED",
      "Requested local table file could not be opened."
    );
  }

  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new InvalidParamsError("filePath must point to a regular file");
    }
    if (st.size > MAX_LOCAL_FILE_BYTES) {
      throw new InvalidParamsError(
        `filePath exceeds maximum supported size (${MAX_LOCAL_FILE_BYTES} bytes)`
      );
    }

    const chunks: Buffer[] = [];
    let totalRead = 0;
    const chunkBuf = Buffer.allocUnsafe(65536);
    while (true) {
      const bytesRead = readSync(fd, chunkBuf, 0, chunkBuf.length, null);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
      if (totalRead > MAX_LOCAL_FILE_BYTES) {
        throw new InvalidParamsError(
          `filePath exceeds maximum supported size (${MAX_LOCAL_FILE_BYTES} bytes)`
        );
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    }
    const content = Buffer.concat(chunks, totalRead).toString("utf8");
    return ext === ".tsv" ? { tsv: content } : { csv: content };
  } finally {
    closeSync(fd);
  }
}

function extractExclusiveTableInput(
  args: Record<string, unknown>,
  options: { allowFilePath?: boolean; allowText?: boolean }
): { tableInput: TableInput | null; textInput: string | null } {
  const present: string[] = [];
  if (args.rows !== undefined) present.push("rows");
  if (args.csv !== undefined) present.push("csv");
  if (args.tsv !== undefined) present.push("tsv");
  if (options.allowFilePath && args.filePath !== undefined) present.push("filePath");
  if (options.allowText && args.text !== undefined) present.push("text");

  if (present.length === 0) {
    const choices = [
      "rows",
      "csv",
      "tsv",
      ...(options.allowFilePath ? ["filePath"] : []),
      ...(options.allowText ? ["text"] : []),
    ];
    throw new InvalidParamsError(`Expected exactly one of: ${choices.join(", ")}`);
  }
  if (present.length > 1) {
    throw new InvalidParamsError(
      `Table input formats are mutually exclusive; received multiple: ${present.join(", ")}`
    );
  }

  const kind = present[0]!;
  if (kind === "rows") {
    if (!isStringMatrix(args.rows)) {
      throw new InvalidParamsError("rows must be a 2D array of strings (string[][])");
    }
    assertInlineSizeLimit(args.rows);
    return { tableInput: { rows: args.rows }, textInput: null };
  }
  if (kind === "csv") {
    if (typeof args.csv !== "string") {
      throw new InvalidParamsError("csv must be a string");
    }
    assertInlineSizeLimit(args.csv);
    return { tableInput: { csv: args.csv }, textInput: null };
  }
  if (kind === "tsv") {
    if (typeof args.tsv !== "string") {
      throw new InvalidParamsError("tsv must be a string");
    }
    assertInlineSizeLimit(args.tsv);
    return { tableInput: { tsv: args.tsv }, textInput: null };
  }
  if (kind === "filePath") {
    if (typeof args.filePath !== "string") {
      throw new InvalidParamsError("filePath must be a string");
    }
    return { tableInput: readLocalTableFile(args.filePath), textInput: null };
  }
  if (typeof args.text !== "string") {
    throw new InvalidParamsError("text must be a string");
  }
  assertInlineSizeLimit(args.text);
  return { tableInput: null, textInput: args.text };
}

function validateEquationsParam(val: unknown, required: boolean): BalanceEquation[] | undefined {
  if (val === undefined) {
    if (required) {
      throw new InvalidParamsError("Missing required parameter: equations (array)");
    }
    return undefined;
  }
  if (!Array.isArray(val)) {
    throw new InvalidParamsError("equations must be an array of balance equation objects");
  }
  for (let i = 0; i < val.length; i++) {
    try {
      validateBalanceEquation(val[i], i);
    } catch (err) {
      throw new InvalidParamsError(err instanceof Error ? err.message : String(err));
    }
  }
  return val as BalanceEquation[];
}

/**
 * Strip all original monetary figures, original errors, and potentially sensitive text
 * from AuditReport before returning it over MCP (P0-7, A7).
 */
export function sanitizeAuditReportForMcp(report: AuditReport): AuditReport {
  return {
    schemaVersion: report.schemaVersion,
    tool: report.tool,
    locale: report.locale,
    generatedAt: report.generatedAt,
    passed: report.passed,
    summary: { ...report.summary },
    equations: report.equations.map((eq) => ({
      id: eq.id,
      ...(eq.label ? { label: eq.label } : {}),
      type: eq.type,
      ...(eq.column ? { column: eq.column } : {}),
      target: eq.target,
      scaledExpected: eq.scaledExpected,
      scaledActual: eq.scaledActual,
      scaledError: eq.scaledError,
      passed: eq.passed,
    })),
    warnings: report.warnings.map((w) =>
      w.replace(/\(original error: [^)]+\)/g, "(original input unbalanced)")
    ),
  };
}

const PRIVACY_BLOCKING_WARNING_PREFIXES = [
  "COLUMN_CURRENCY_CONFLICT:",
  "UNMASKED_HEADER_AMOUNT:",
  "UNMASKED_LABEL_AMOUNT:",
  "UNMASKED_MIXED_TEXT:",
  "UNMASKED_SCIENTIFIC_NOTATION:",
  "NO_CELLS_SCALED:",
  "IDENTITY_FACTOR_BLOCKED:",
];

function extractWarningCodes(warnings: readonly string[]): string[] {
  const codes = new Set<string>();
  for (const w of warnings) {
    const colon = w.indexOf(":");
    if (colon > 0 && /^[A-Z0-9_]+$/.test(w.slice(0, colon))) {
      codes.add(w.slice(0, colon));
    } else {
      codes.add("VALIDATION_WARNING");
    }
  }
  return Array.from(codes);
}

export interface SanitizedMcpFailurePayload {
  passed: false;
  errorCode: string;
  summary: {
    totalEquations: number;
    failedEquations: number;
    warningCount: number;
    warningCodes: string[];
    affectedRowIndices: number[];
    affectedColumnIndices: number[];
  };
}

function buildSanitizedFailurePayload(params: {
  errorCode: string;
  totalEquations?: number;
  failedEquations?: number;
  warningCodes?: string[];
  warningCount?: number;
  affectedRowIndices?: number[];
  affectedColumnIndices?: number[];
}): SanitizedMcpFailurePayload {
  const warningCodes =
    params.warningCodes && params.warningCodes.length > 0
      ? params.warningCodes
      : [params.errorCode];
  return {
    passed: false,
    errorCode: params.errorCode,
    summary: {
      totalEquations: params.totalEquations ?? 0,
      failedEquations: params.failedEquations ?? 0,
      warningCount: params.warningCount ?? warningCodes.length,
      warningCodes,
      affectedRowIndices: params.affectedRowIndices ?? [],
      affectedColumnIndices: params.affectedColumnIndices ?? [],
    },
  };
}

function collectAffectedFailureIndices(
  normalizedRows: readonly (readonly string[])[],
  sessionMap: SessionMap
): { affectedRowIndices: number[]; affectedColumnIndices: number[] } {
  const rowSet = new Set<number>();
  const colSet = new Set<number>();
  const rowCount = normalizedRows.length;
  const colCount = normalizedRows[0]?.length ?? 0;
  const startRow = sessionMap.hasHeaderRow ? 1 : 0;

  if (sessionMap.hasHeaderRow && rowCount > 0) {
    for (let c = 0; c < colCount; c++) {
      if (containsUnmaskedMonetarySignal(normalizedRows[0]?.[c] ?? "")) {
        rowSet.add(0);
        colSet.add(c);
      }
    }
  }

  const labelCol = sessionMap.labelColumn;
  if (colCount > 0 && labelCol >= 0 && labelCol < colCount) {
    for (let r = startRow; r < rowCount; r++) {
      if (containsUnmaskedMonetarySignal(normalizedRows[r]?.[labelCol] ?? "")) {
        rowSet.add(r);
        colSet.add(labelCol);
      }
    }
  }

  for (const pc of sessionMap.protectedColumns) {
    if (pc.reason === "label_column" || pc.reason === "explicit_option") continue;
    for (let r = startRow; r < rowCount; r++) {
      const parsed = parseEnUsMoney(normalizedRows[r]?.[pc.col] ?? "");
      if (parsed && parsed.format.hasDollar) {
        rowSet.add(r);
        colSet.add(pc.col);
      }
    }
  }

  const explicitProtCols = new Set(
    sessionMap.protectedColumns.filter((pc) => pc.reason === "explicit_option").map((pc) => pc.col)
  );
  const explicitProtRows = new Set(sessionMap.protectedRows.map((pr) => pr.row));

  for (let r = startRow; r < rowCount; r++) {
    if (explicitProtRows.has(r)) continue;
    for (let c = 0; c < colCount; c++) {
      if (c === labelCol || explicitProtCols.has(c)) continue;
      if (Object.prototype.hasOwnProperty.call(sessionMap.cells, `${r}:${c}`)) continue;
      const raw = normalizedRows[r]?.[c] ?? "";
      const sig = detectResidualMonetarySignal(raw, { includePlainMoney: false });
      const cls = classifyCell(raw);
      if (sig !== null || (cls.kind === "protected" && cls.reason === "mixed_text" && /\d/.test(raw))) {
        rowSet.add(r);
        colSet.add(c);
      }
    }
  }

  return {
    affectedRowIndices: Array.from(rowSet).sort((a, b) => a - b),
    affectedColumnIndices: Array.from(colSet).sort((a, b) => a - b),
  };
}

/**
 * Sanitize internal exceptions into strictly allowlisted error codes with ZERO
 * original numbers, cell contents, factor literals, or host filesystem paths (A7, B3).
 */
function sanitizeCoreErrorCodeForMcp(err: unknown): string {
  if (err instanceof SanitizedMcpError) {
    return err.code;
  }
  const msg = err instanceof Error ? err.message : String(err);

  if (msg.startsWith("UNBALANCED_INPUT:")) return "UNBALANCED_INPUT";
  if (msg.startsWith("CYCLIC_EQUATIONS:")) return "CYCLIC_EQUATIONS";
  if (msg.startsWith("UNKNOWN_REFERENCE:")) return "UNKNOWN_REFERENCE";
  if (msg.startsWith("AMBIGUOUS_LABEL:")) return "AMBIGUOUS_LABEL";
  if (msg.startsWith("INVALID_EQUATION:")) return "INVALID_EQUATION";
  if (msg.startsWith("GRID_LIMIT_EXCEEDED:")) return "GRID_LIMIT_EXCEEDED";
  if (msg.includes("CSPRNG unavailable")) return "CSPRNG_UNAVAILABLE";
  if (msg.startsWith("Malformed CSV:") || msg.startsWith("Malformed TSV:")) {
    return "MALFORMED_TABLE_INPUT";
  }
  if (msg.startsWith("Invalid scale factor bounds") || msg.startsWith("No valid scale factor interval")) {
    return "INVALID_FACTOR_BOUNDS";
  }
  return "INTERNAL_ERROR";
}

function encodeToolResponse(
  id: string | number | null,
  payload: unknown,
  isError = false
): { response: JsonRpcSuccess; wireBytes: number } {
  const result = {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload),
      },
    ],
    structuredContent: payload,
    isError,
  };
  const response: JsonRpcSuccess = {
    jsonrpc: "2.0",
    id,
    result,
  };
  const wireBytes = Buffer.byteLength(`${JSON.stringify(response)}\n`, "utf8");
  return { response, wireBytes };
}

function makeWireBudgetedResponse(
  id: string | number | null,
  payload: unknown,
  isError = false
): JsonRpcSuccess {
  const encoded = encodeToolResponse(id, payload, isError);
  if (encoded.wireBytes > MAX_MCP_RESPONSE_BYTES) {
    const errPayload = buildSanitizedFailurePayload({
      errorCode: "RESPONSE_TOO_LARGE",
      warningCodes: ["RESPONSE_TOO_LARGE"],
      warningCount: 1,
    });
    return encodeToolResponse(id, errPayload, true).response;
  }
  return encoded.response;
}

const SCALE_ALLOWED_KEYS = new Set([
  "filePath",
  "rows",
  "csv",
  "tsv",
  "equations",
  "hasHeaderRow",
  "labelColumn",
  "minFactor",
  "maxFactor",
  "excludeNearOne",
  "protectedColumns",
  "protectedRows",
  "includeColumns",
  "includePrivacyNote",
  "strictInputBalance",
  "strictPrivacy",
  "outputFormat",
]);

const VERIFY_ALLOWED_KEYS = new Set([
  "rows",
  "csv",
  "tsv",
  "equations",
  "hasHeaderRow",
  "labelColumn",
]);

const RESTORE_ALLOWED_KEYS = new Set([
  "sessionId",
  "sessionMap",
  "rows",
  "csv",
  "tsv",
  "text",
  "mode",
  "matchStrategy",
  "strictUnmapped",
  "preserveTextStyle",
]);

export interface McpServerInstance {
  sessionStore: LocalSessionStore;
  getNegotiatedProtocolVersion: () => string | null;
  handleMessage: (raw: unknown) => JsonRpcResponse | null;
  handlePayload: (parsed: unknown) => JsonRpcResponse | JsonRpcResponse[] | null;
}

interface BatchSessionOverlay {
  staged: Array<{ id: string; sessionMap: SessionMap; estimatedBytes: number }>;
  byId: Map<string, SessionMap>;
  stagedBytes: number;
}

export function createMcpServer(options?: { sessionStore?: LocalSessionStore }): McpServerInstance {
  const sessionStore = options?.sessionStore ?? new LocalSessionStore();
  let negotiatedProtocolVersion: string | null = null;

  const handleMessageInternal = (
    raw: unknown,
    batchOverlay?: BatchSessionOverlay
  ): JsonRpcResponse | null => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      };
    }

    const req = raw as Partial<JsonRpcRequest>;
    const hasId = Object.prototype.hasOwnProperty.call(req, "id") && req.id !== undefined;
    const id = hasId ? (req.id as string | number | null) : null;

    if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
      };
    }

    // Notifications have no id and must not receive a response
    if (!hasId) {
      return null;
    }

    const params =
      req.params && typeof req.params === "object" && !Array.isArray(req.params)
        ? req.params
        : {};

    switch (req.method) {
      case "initialize": {
        const requestedVersion =
          typeof params.protocolVersion === "string"
            ? params.protocolVersion
            : DEFAULT_PROTOCOL_VERSION;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
          ? requestedVersion
          : DEFAULT_PROTOCOL_VERSION;
        negotiatedProtocolVersion = protocolVersion;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: SERVER_NAME,
              version: SERVER_VERSION,
            },
          },
        };
      }

      case "ping": {
        return {
          jsonrpc: "2.0",
          id,
          result: {},
        };
      }

      case "tools/list": {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            tools: MCP_TOOLS,
          },
        };
      }

      case "tools/call": {
        const toolName = params.name;
        if (typeof toolName !== "string") {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Missing required parameter: name" },
          };
        }

        if (
          params.arguments !== undefined &&
          (typeof params.arguments !== "object" ||
            params.arguments === null ||
            Array.isArray(params.arguments))
        ) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Parameter 'arguments' must be an object" },
          };
        }
        const args = (params.arguments as Record<string, unknown> | undefined) ?? {};

        try {
          if (toolName === "scale_financial_table") {
            assertAllowedKeys(args, SCALE_ALLOWED_KEYS, toolName);
            const { tableInput } = extractExclusiveTableInput(args, { allowFilePath: true });
            const equations = validateEquationsParam(args.equations, false);

            if (args.hasHeaderRow !== undefined && typeof args.hasHeaderRow !== "boolean") {
              throw new InvalidParamsError("hasHeaderRow must be a boolean");
            }
            if (
              args.labelColumn !== undefined &&
              (!Number.isInteger(args.labelColumn) || (args.labelColumn as number) < 0)
            ) {
              throw new InvalidParamsError("labelColumn must be a non-negative integer");
            }
            if (
              args.minFactor !== undefined &&
              (typeof args.minFactor !== "number" || !Number.isFinite(args.minFactor) || args.minFactor <= 0)
            ) {
              throw new InvalidParamsError("minFactor must be a positive finite number");
            }
            if (
              args.maxFactor !== undefined &&
              (typeof args.maxFactor !== "number" || !Number.isFinite(args.maxFactor) || args.maxFactor <= 0)
            ) {
              throw new InvalidParamsError("maxFactor must be a positive finite number");
            }
            if (
              args.minFactor !== undefined &&
              args.maxFactor !== undefined &&
              (args.minFactor as number) > (args.maxFactor as number)
            ) {
              throw new InvalidParamsError("minFactor must be <= maxFactor");
            }
            // B1: Strictly enforce schema contract: excludeNearOne tuple elements MUST be > 0 and lo <= hi
            if (args.excludeNearOne !== undefined && args.excludeNearOne !== false) {
              if (
                !Array.isArray(args.excludeNearOne) ||
                args.excludeNearOne.length !== 2 ||
                typeof args.excludeNearOne[0] !== "number" ||
                typeof args.excludeNearOne[1] !== "number" ||
                !Number.isFinite(args.excludeNearOne[0]) ||
                !Number.isFinite(args.excludeNearOne[1]) ||
                args.excludeNearOne[0] <= 0 ||
                args.excludeNearOne[1] <= 0 ||
                args.excludeNearOne[0] > args.excludeNearOne[1]
              ) {
                throw new InvalidParamsError(
                  "excludeNearOne must be false or [low, high] with 0 < low <= high"
                );
              }
            }
            if (args.protectedColumns !== undefined && !isRefArray(args.protectedColumns)) {
              throw new InvalidParamsError("protectedColumns must be an array of string or non-negative integer");
            }
            if (args.protectedRows !== undefined && !isRefArray(args.protectedRows)) {
              throw new InvalidParamsError("protectedRows must be an array of string or non-negative integer");
            }
            if (args.includeColumns !== undefined && !isRefArray(args.includeColumns)) {
              throw new InvalidParamsError("includeColumns must be an array of string or non-negative integer");
            }
            if (args.includePrivacyNote !== undefined && typeof args.includePrivacyNote !== "boolean") {
              throw new InvalidParamsError("includePrivacyNote must be a boolean");
            }
            if (args.strictInputBalance !== undefined && typeof args.strictInputBalance !== "boolean") {
              throw new InvalidParamsError("strictInputBalance must be a boolean");
            }
            if (args.strictPrivacy !== undefined && typeof args.strictPrivacy !== "boolean") {
              throw new InvalidParamsError("strictPrivacy must be a boolean");
            }
            const outputFormat = args.outputFormat ?? "all";
            if (
              outputFormat !== "all" &&
              outputFormat !== "rows" &&
              outputFormat !== "csv" &&
              outputFormat !== "tsv"
            ) {
              throw new InvalidParamsError('outputFormat must be one of "all", "rows", "csv", "tsv"');
            }

            // B1: Validate labelColumn against actual table width before scaling
            const normalizedRows = normalizeTableInput(tableInput!);
            const actualCols = normalizedRows[0]?.length ?? 0;
            const effectiveLabelCol = (args.labelColumn as number | undefined) ?? 0;
            if (actualCols > 0 && effectiveLabelCol >= actualCols) {
              throw new InvalidParamsError(
                `labelColumn (${effectiveLabelCol}) is out of bounds for table width ${actualCols}`
              );
            }

            // A1/A7: MCP enforces strictPrivacy by default to prevent leaking unmasked headers/labels/mixed prose/1x tables
            const effectiveStrictPrivacy =
              args.strictPrivacy !== undefined ? (args.strictPrivacy as boolean) : true;

            const scaleOptions: ScaleOptions = {
              equations,
              hasHeaderRow: args.hasHeaderRow as boolean | undefined,
              labelColumn: effectiveLabelCol,
              minFactor: args.minFactor as number | undefined,
              maxFactor: args.maxFactor as number | undefined,
              excludeNearOne: args.excludeNearOne as [number, number] | false | undefined,
              protectedColumns: args.protectedColumns as Array<string | number> | undefined,
              protectedRows: args.protectedRows as Array<string | number> | undefined,
              includeColumns: args.includeColumns as Array<string | number> | undefined,
              includePrivacyNote: args.includePrivacyNote as boolean | undefined,
              strictInputBalance: args.strictInputBalance as boolean | undefined,
              strictPrivacy: effectiveStrictPrivacy,
            };

            const scaled = scaleFinancialTable({ rows: normalizedRows }, scaleOptions);
            const sanitizedAuditReport = sanitizeAuditReportForMcp(scaled.auditReport);

            const hasBlockingPrivacyWarning = scaled.auditReport.warnings.some((w) =>
              PRIVACY_BLOCKING_WARNING_PREFIXES.some((prefix) => w.startsWith(prefix))
            );
            const isIdentityFactor =
              scaled.sessionMap.factorNumerator === scaled.sessionMap.factorDenominator;

            // A7: Strict allowlisted outbound privacy/verification gate — ZERO input strings,
            // ZERO original/scaled error numbers, ZERO factor literals, ZERO scaledTable/sessionId
            if (
              !scaled.auditReport.passed ||
              scaled.auditReport.summary.scaledCellCount === 0 ||
              isIdentityFactor ||
              (effectiveStrictPrivacy && hasBlockingPrivacyWarning)
            ) {
              const warningCodes = extractWarningCodes(sanitizedAuditReport.warnings);
              if (isIdentityFactor && !warningCodes.includes("IDENTITY_FACTOR_BLOCKED")) {
                warningCodes.push("IDENTITY_FACTOR_BLOCKED");
              }
              const { affectedRowIndices, affectedColumnIndices } = collectAffectedFailureIndices(
                normalizedRows,
                scaled.sessionMap
              );
              const withheldPayload = buildSanitizedFailurePayload({
                errorCode: "SCALE_PRIVACY_OR_BALANCE_FAILED",
                totalEquations: sanitizedAuditReport.summary.totalEquations,
                failedEquations: sanitizedAuditReport.summary.failedEquations,
                warningCount: sanitizedAuditReport.warnings.length || warningCodes.length,
                warningCodes,
                affectedRowIndices,
                affectedColumnIndices,
              });
              return makeWireBudgetedResponse(id, withheldPayload, true);
            }

            // B4: Verify session memory budget AND exact final encoded JSON-RPC wire line size (<= 4 MiB)
            // BEFORE committing the session into LocalSessionStore so rejected calls leave store untouched!
            const pendingBatchBytes = batchOverlay ? batchOverlay.stagedBytes : 0;
            if (!sessionStore.canAccept(scaled.sessionMap, pendingBatchBytes)) {
              const memPayload = buildSanitizedFailurePayload({
                errorCode: "SESSION_MEMORY_LIMIT",
                warningCodes: ["SESSION_MEMORY_LIMIT"],
                warningCount: 1,
              });
              return makeWireBudgetedResponse(id, memPayload, true);
            }

            const formattedOutput =
              outputFormat === "all"
                ? scaled.scaledTable
                : outputFormat === "rows"
                  ? { rows: scaled.scaledTable.rows }
                  : outputFormat === "csv"
                    ? { csv: scaled.scaledTable.csv }
                    : { tsv: scaled.scaledTable.tsv };

            const probePayload = {
              sessionId: "bm_sess_00000000000000000000000000000000",
              scaledTable: formattedOutput,
              auditReport: sanitizedAuditReport,
              ...(scaled.privacyNote ? { privacyNote: scaled.privacyNote } : {}),
            };
            const probeEncoded = encodeToolResponse(id, probePayload, false);
            if (probeEncoded.wireBytes > MAX_MCP_RESPONSE_BYTES) {
              const tooLargePayload = buildSanitizedFailurePayload({
                errorCode: "RESPONSE_TOO_LARGE",
                totalEquations: sanitizedAuditReport.summary.totalEquations,
                failedEquations: sanitizedAuditReport.summary.failedEquations,
                warningCodes: ["RESPONSE_TOO_LARGE"],
                warningCount: 1,
              });
              return makeWireBudgetedResponse(id, tooLargePayload, true);
            }

            // Wire budget verified -> commit directly for single calls, or stage atomically for batches (B4)
            let sessionId: string;
            if (batchOverlay) {
              sessionId = sessionStore.createSessionId();
              const estimatedBytes = sessionStore.estimateSessionBytes(scaled.sessionMap);
              batchOverlay.staged.push({ id: sessionId, sessionMap: scaled.sessionMap, estimatedBytes });
              batchOverlay.byId.set(sessionId, scaled.sessionMap);
              batchOverlay.stagedBytes += estimatedBytes;
            } else {
              sessionId = sessionStore.put(scaled.sessionMap);
            }
            const safePayload = {
              sessionId,
              scaledTable: formattedOutput,
              auditReport: sanitizedAuditReport,
              ...(scaled.privacyNote ? { privacyNote: scaled.privacyNote } : {}),
            };

            return makeWireBudgetedResponse(id, safePayload, false);
          }

          if (toolName === "verify_balance") {
            assertAllowedKeys(args, VERIFY_ALLOWED_KEYS, toolName);
            const { tableInput } = extractExclusiveTableInput(args, {});
            const equations = validateEquationsParam(args.equations, true)!;

            if (args.hasHeaderRow !== undefined && typeof args.hasHeaderRow !== "boolean") {
              throw new InvalidParamsError("hasHeaderRow must be a boolean");
            }
            if (
              args.labelColumn !== undefined &&
              (!Number.isInteger(args.labelColumn) || (args.labelColumn as number) < 0)
            ) {
              throw new InvalidParamsError("labelColumn must be a non-negative integer");
            }

            const normalizedRows = normalizeTableInput(tableInput!);
            const actualCols = normalizedRows[0]?.length ?? 0;
            const effectiveLabelCol = (args.labelColumn as number | undefined) ?? 0;
            if (actualCols > 0 && effectiveLabelCol >= actualCols) {
              throw new InvalidParamsError(
                `labelColumn (${effectiveLabelCol}) is out of bounds for table width ${actualCols}`
              );
            }

            const verified = verifyBalance({ rows: normalizedRows }, equations, {
              hasHeaderRow: args.hasHeaderRow as boolean | undefined,
              labelColumn: effectiveLabelCol,
            });
            return makeWireBudgetedResponse(id, verified, false);
          }

          if (toolName === "restore_table") {
            assertAllowedKeys(args, RESTORE_ALLOWED_KEYS, toolName);
            const { tableInput, textInput } = extractExclusiveTableInput(args, { allowText: true });

            const hasSessionId = args.sessionId !== undefined;
            const hasSessionMap = args.sessionMap !== undefined;
            if (!hasSessionId && !hasSessionMap) {
              throw new InvalidParamsError(
                "restore_table requires sessionId (preferred) or sessionMap"
              );
            }
            if (hasSessionId && hasSessionMap) {
              throw new InvalidParamsError(
                "restore_table accepts either sessionId or sessionMap, not both"
              );
            }

            let resolvedSessionMap: SessionMap;
            if (hasSessionId) {
              if (typeof args.sessionId !== "string" || args.sessionId.trim().length === 0) {
                throw new InvalidParamsError("sessionId must be a non-empty string");
              }
              const stored = batchOverlay
                ? (batchOverlay.byId.get(args.sessionId) ?? sessionStore.peek(args.sessionId))
                : sessionStore.get(args.sessionId);
              if (!stored) {
                const missingPayload = {
                  status: "error",
                  passed: false,
                  aborted: true,
                  mode: tableInput ? "table" : "text",
                  restoredTable: null,
                  restoredText: null,
                  restoredCount: 0,
                  unmappedTokens: [],
                  conflicts: [
                    {
                      code: "MISSING_SESSION_FIELD",
                      location: "sessionId",
                      message: "Requested sessionId was not found or has expired in local session store.",
                    },
                  ],
                };
                return makeWireBudgetedResponse(id, missingPayload, true);
              }
              resolvedSessionMap = stored;
            } else {
              if (
                typeof args.sessionMap !== "object" ||
                args.sessionMap === null ||
                Array.isArray(args.sessionMap)
              ) {
                throw new InvalidParamsError("sessionMap must be an object");
              }
              resolvedSessionMap = args.sessionMap as SessionMap;
            }

            if (
              args.mode !== undefined &&
              args.mode !== "auto" &&
              args.mode !== "table" &&
              args.mode !== "text"
            ) {
              throw new InvalidParamsError('mode must be one of "auto", "table", "text"');
            }
            if (
              args.matchStrategy !== undefined &&
              args.matchStrategy !== "position" &&
              args.matchStrategy !== "value"
            ) {
              throw new InvalidParamsError('matchStrategy must be "position" or "value"');
            }
            if (args.strictUnmapped !== undefined && typeof args.strictUnmapped !== "boolean") {
              throw new InvalidParamsError("strictUnmapped must be a boolean");
            }
            if (args.preserveTextStyle !== undefined && typeof args.preserveTextStyle !== "boolean") {
              throw new InvalidParamsError("preserveTextStyle must be a boolean");
            }

            const restoreInput: TableInput | string = tableInput ?? textInput!;
            const restoreOptions: RestoreOptions = {
              mode:
                args.mode !== undefined
                  ? (args.mode as "auto" | "table" | "text")
                  : textInput !== null && !tableInput
                    ? "text"
                    : "auto",
              matchStrategy: args.matchStrategy as "position" | "value" | undefined,
              strictUnmapped: args.strictUnmapped as boolean | undefined,
              preserveTextStyle: args.preserveTextStyle as boolean | undefined,
            };

            const restored = restoreTable(restoreInput, resolvedSessionMap, restoreOptions);
            return makeWireBudgetedResponse(id, restored, restored.aborted);
          }

          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: `Unknown tool: ${toolName}` },
          };
        } catch (err) {
          if (err instanceof InvalidParamsError) {
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: err.message },
            };
          }
          // A7, B3 & P2: Strictly allowlisted failure payload preserving exact equation counts on UNBALANCED_INPUT
          const errorCode = sanitizeCoreErrorCodeForMcp(err);
          const totalEquations = err instanceof UnbalancedInputError ? err.totalEquations : 0;
          const failedEquations = err instanceof UnbalancedInputError ? err.failedEquations : 0;
          const errPayload = buildSanitizedFailurePayload({
            errorCode,
            totalEquations,
            failedEquations,
            warningCodes: [errorCode],
            warningCount: 1,
          });
          return makeWireBudgetedResponse(id, errPayload, true);
        }
      }

      default: {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        };
      }
    }
  };

  const handleMessage = (raw: unknown): JsonRpcResponse | null => handleMessageInternal(raw);

  /**
   * Handle a single JSON-RPC object OR a JSON-RPC 2.0 batch array according to the
   * negotiated MCP protocol version (2025-03-26/2024-11-05 allow batches; 2025-06-18 rejects batches, P2-1).
   * Batch session writes are staged atomically and committed ONLY if the complete batch wire response <= 4 MiB (B4).
   */
  const handlePayload = (parsed: unknown): JsonRpcResponse | JsonRpcResponse[] | null => {
    if (Array.isArray(parsed)) {
      if (negotiatedProtocolVersion === "2025-06-18") {
        return {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32600,
            message: "JSON-RPC batching is not supported in MCP protocolVersion 2025-06-18",
          },
        };
      }
      if (parsed.length === 0) {
        return {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request: empty batch array" },
        };
      }
      const batchOverlay: BatchSessionOverlay = {
        staged: [],
        byId: new Map(),
        stagedBytes: 0,
      };
      const responses: JsonRpcResponse[] = [];
      for (const item of parsed) {
        const res = handleMessageInternal(item, batchOverlay);
        if (res !== null) {
          responses.push(res);
        }
      }
      // B4: Reject any single batch creating more sessions than maxSessions so returned IDs are never evicted mid-batch
      if (batchOverlay.staged.length > sessionStore.getMaxSessions()) {
        return {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32000,
            message: "Batch exceeds session store capacity",
          },
        };
      }
      if (responses.length === 0) {
        if (batchOverlay.staged.length > 0) {
          sessionStore.commitStaged(batchOverlay.staged);
        }
        return null;
      }
      const batchWireBytes = Buffer.byteLength(`${JSON.stringify(responses)}\n`, "utf8");
      if (batchWireBytes > MAX_MCP_RESPONSE_BYTES) {
        // Discard all staged sessions so SessionStore size, bytes, and existing sessions remain 100% untouched (B4)
        return {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32000,
            message: "Encoded JSON-RPC batch response exceeds 4 MiB wire budget",
          },
        };
      }
      if (batchOverlay.staged.length > 0) {
        sessionStore.commitStaged(batchOverlay.staged);
      }
      return responses;
    }

    return handleMessageInternal(parsed);
  };

  return {
    sessionStore,
    getNegotiatedProtocolVersion: () => negotiatedProtocolVersion,
    handleMessage,
    handlePayload,
  };
}

const defaultServer = createMcpServer();

export function handleJsonRpcMessage(raw: unknown): JsonRpcResponse | null {
  return defaultServer.handleMessage(raw);
}

export function startStdioServer(): void {
  const server = createMcpServer();
  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      const parseErr: JsonRpcError = {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      };
      process.stdout.write(`${JSON.stringify(parseErr)}\n`);
      return;
    }

    const response = server.handlePayload(parsed);
    if (response !== null) {
      process.stdout.write(`${JSON.stringify(response)}\n`);
    }
  });
}

function isExecutedDirectly(): boolean {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  startStdioServer();
}
