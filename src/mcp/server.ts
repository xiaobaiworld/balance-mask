#!/usr/bin/env node
import { readFileSync, realpathSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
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

const SERVER_NAME = "balance-mask";
const SERVER_VERSION = "0.1.0";
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const MAX_LOCAL_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB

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
  createdAtMs: number;
  lastAccessedMs: number;
}

/**
 * Private in-process session store keeping original values and scaling factors
 * strictly local to the MCP server process (never exposed to LLM clients, P0-7).
 */
export class LocalSessionStore {
  private readonly store = new Map<string, StoredSession>();
  private readonly maxSessions: number;
  private readonly ttlMs: number;

  constructor(options?: { maxSessions?: number; ttlMs?: number }) {
    this.maxSessions = options?.maxSessions ?? 256;
    this.ttlMs = options?.ttlMs ?? 30 * 60 * 1000;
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

  private prune(nowMs: number): void {
    for (const [id, entry] of this.store.entries()) {
      if (nowMs - entry.lastAccessedMs > this.ttlMs) {
        this.store.delete(id);
      }
    }
    while (this.store.size >= this.maxSessions) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      this.store.delete(oldestKey);
    }
  }

  put(sessionMap: SessionMap): string {
    const now = Date.now();
    this.prune(now);
    const id = this.generateSessionId();
    this.store.set(id, {
      sessionMap,
      createdAtMs: now,
      lastAccessedMs: now,
    });
    return id;
  }

  get(sessionId: string): SessionMap | null {
    const now = Date.now();
    const entry = this.store.get(sessionId);
    if (!entry) {
      return null;
    }
    if (now - entry.lastAccessedMs > this.ttlMs) {
      this.store.delete(sessionId);
      return null;
    }
    entry.lastAccessedMs = now;
    return entry.sessionMap;
  }

  size(): number {
    return this.store.size;
  }
}

export const MCP_TOOLS = [
  {
    name: "scale_financial_table",
    description:
      "Locally scale an en-US financial table (from a local CSV/TSV filePath or inline rows/csv/tsv) by a cryptographically random factor with exact 0.00 balance reconciliation. Stores the reversible mapping privately in local memory and returns only the masked table, sanitized audit report, and an opaque sessionId (zero original values or factors are returned).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        filePath: {
          type: "string",
          description:
            "Recommended for privacy: local path to a .csv or .tsv file read directly from disk so raw figures never enter model chat context.",
        },
        rows: {
          type: "array",
          description: "2D string array representing the financial table.",
          items: { type: "array", items: { type: "string" } },
        },
        csv: {
          type: "string",
          description: "RFC 4180 CSV string representing the financial table.",
        },
        tsv: {
          type: "string",
          description: "Tab-separated string representing the financial table.",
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
        strictPrivacy: { type: "boolean", default: false },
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

class InvalidParamsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidParamsError";
  }
}

function assertAllowedKeys(args: Record<string, unknown>, allowed: ReadonlySet<string>, toolName: string): void {
  const unknown = Object.keys(args).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new InvalidParamsError(
      `${toolName}: unexpected argument(s): ${unknown.join(", ")}`
    );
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

function readLocalTableFile(filePath: string): TableInput {
  if (filePath.trim().length === 0 || filePath.includes("\0")) {
    throw new InvalidParamsError("filePath must be a non-empty path without null bytes");
  }
  const ext = extname(filePath).toLowerCase();
  if (ext !== ".csv" && ext !== ".tsv") {
    throw new InvalidParamsError(
      `filePath must point to a .csv or .tsv file (received "${ext || "(none)"}")`
    );
  }

  let resolved: string;
  try {
    resolved = realpathSync(resolve(filePath));
  } catch {
    throw new Error(`FILE_NOT_FOUND: Cannot access local table file "${filePath}"`);
  }

  const allowedDir = process.env.BALANCE_MASK_ALLOWED_DIR;
  if (allowedDir && allowedDir.trim().length > 0) {
    const resolvedBase = realpathSync(resolve(allowedDir));
    if (resolved !== resolvedBase && !resolved.startsWith(resolvedBase + sep)) {
      throw new Error(
        `PATH_OUTSIDE_ALLOWED_DIR: filePath resolves outside BALANCE_MASK_ALLOWED_DIR`
      );
    }
  }

  const st = statSync(resolved);
  if (!st.isFile()) {
    throw new InvalidParamsError("filePath must point to a regular file");
  }
  if (st.size > MAX_LOCAL_FILE_BYTES) {
    throw new InvalidParamsError(
      `filePath exceeds maximum supported size (${MAX_LOCAL_FILE_BYTES} bytes)`
    );
  }

  const content = readFileSync(resolved, "utf8");
  return ext === ".tsv" ? { tsv: content } : { csv: content };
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
    return { tableInput: { rows: args.rows }, textInput: null };
  }
  if (kind === "csv") {
    if (typeof args.csv !== "string") {
      throw new InvalidParamsError("csv must be a string");
    }
    return { tableInput: { csv: args.csv }, textInput: null };
  }
  if (kind === "tsv") {
    if (typeof args.tsv !== "string") {
      throw new InvalidParamsError("tsv must be a string");
    }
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
 * Strip all original monetary figures and original errors from AuditReport before
 * returning it over MCP so zero sensitive input values leak to the LLM client (P0-7).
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

function makeToolResult(payload: unknown, isError = false) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload, null, 2),
      },
    ],
    structuredContent: payload,
    isError,
  };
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

export function createMcpServer(options?: { sessionStore?: LocalSessionStore }): McpServerInstance {
  const sessionStore = options?.sessionStore ?? new LocalSessionStore();
  let negotiatedProtocolVersion: string | null = null;

  const handleMessage = (raw: unknown): JsonRpcResponse | null => {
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
            if (args.excludeNearOne !== undefined && args.excludeNearOne !== false) {
              if (
                !Array.isArray(args.excludeNearOne) ||
                args.excludeNearOne.length !== 2 ||
                typeof args.excludeNearOne[0] !== "number" ||
                typeof args.excludeNearOne[1] !== "number" ||
                !Number.isFinite(args.excludeNearOne[0]) ||
                !Number.isFinite(args.excludeNearOne[1])
              ) {
                throw new InvalidParamsError("excludeNearOne must be false or [low, high]");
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

            const scaleOptions: ScaleOptions = {
              equations,
              hasHeaderRow: args.hasHeaderRow as boolean | undefined,
              labelColumn: args.labelColumn as number | undefined,
              minFactor: args.minFactor as number | undefined,
              maxFactor: args.maxFactor as number | undefined,
              excludeNearOne: args.excludeNearOne as [number, number] | false | undefined,
              protectedColumns: args.protectedColumns as Array<string | number> | undefined,
              protectedRows: args.protectedRows as Array<string | number> | undefined,
              includeColumns: args.includeColumns as Array<string | number> | undefined,
              includePrivacyNote: args.includePrivacyNote as boolean | undefined,
              strictInputBalance: args.strictInputBalance as boolean | undefined,
              strictPrivacy: args.strictPrivacy as boolean | undefined,
            };

            const scaled = scaleFinancialTable(tableInput!, scaleOptions);
            // Store full SessionMap strictly in local private memory; return ONLY opaque sessionId + sanitized output (P0-7)
            const sessionId = sessionStore.put(scaled.sessionMap);
            const sanitizedAuditReport = sanitizeAuditReportForMcp(scaled.auditReport);
            const safePayload: {
              sessionId: string;
              scaledTable: typeof scaled.scaledTable;
              auditReport: AuditReport;
              privacyNote?: string;
            } = {
              sessionId,
              scaledTable: scaled.scaledTable,
              auditReport: sanitizedAuditReport,
              ...(scaled.privacyNote ? { privacyNote: scaled.privacyNote } : {}),
            };

            return {
              jsonrpc: "2.0",
              id,
              result: makeToolResult(safePayload, false),
            };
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

            const verified = verifyBalance(tableInput!, equations, {
              hasHeaderRow: args.hasHeaderRow as boolean | undefined,
              labelColumn: args.labelColumn as number | undefined,
            });
            return {
              jsonrpc: "2.0",
              id,
              result: makeToolResult(verified, false),
            };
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
              const stored = sessionStore.get(args.sessionId);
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
                      message: `Session "${args.sessionId}" not found or expired in local session store`,
                    },
                  ],
                };
                return {
                  jsonrpc: "2.0",
                  id,
                  result: makeToolResult(missingPayload, true),
                };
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
            return {
              jsonrpc: "2.0",
              id,
              result: makeToolResult(restored, restored.aborted),
            };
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
          const message = err instanceof Error ? err.message : String(err);
          return {
            jsonrpc: "2.0",
            id,
            result: makeToolResult({ error: message }, true),
          };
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

  /**
   * Handle a single JSON-RPC object OR a JSON-RPC 2.0 batch array according to the
   * negotiated MCP protocol version (2025-03-26/2024-11-05 allow batches; 2025-06-18 rejects batches, P2-1).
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
      const responses: JsonRpcResponse[] = [];
      for (const item of parsed) {
        const res = handleMessage(item);
        if (res !== null) {
          responses.push(res);
        }
      }
      return responses.length > 0 ? responses : null;
    }

    return handleMessage(parsed);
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
