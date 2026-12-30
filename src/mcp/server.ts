#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  restoreTable,
  scaleFinancialTable,
  verifyBalance,
  type BalanceEquation,
  type RestoreOptions,
  type ScaleOptions,
  type SessionMap,
  type TableInput,
} from "../index.js";

const SERVER_NAME = "balance-mask";
const SERVER_VERSION = "0.1.0";
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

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

export const MCP_TOOLS = [
  {
    name: "scale_financial_table",
    description:
      "Locally scale an en-US financial table by a cryptographically random factor while reconciling declared sum, difference, and ratio equations to 0.00 error. Protects percentages, multiples, dates, IDs, sentinels, and mixed text.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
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
      "Restore a scaled en-US financial table or AI-generated prose back to original values using sessionMap. Aborts with explicit conflicts on ambiguous collisions or missing mapping fields.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["sessionMap"],
      properties: {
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
        sessionMap: {
          type: "object",
          description: "Reversible sessionMap returned by scale_financial_table.",
        },
        mode: { type: "string", enum: ["auto", "table", "text"], default: "auto" },
        matchStrategy: { type: "string", enum: ["position", "value"], default: "position" },
        strictUnmapped: { type: "boolean", default: false },
        preserveTextStyle: { type: "boolean", default: false },
      },
    },
  },
] as const;

function extractTableInput(args: Record<string, unknown>): TableInput | null {
  if (Array.isArray(args.rows)) {
    return { rows: args.rows as string[][] };
  }
  if (typeof args.csv === "string") {
    return { csv: args.csv };
  }
  if (typeof args.tsv === "string") {
    return { tsv: args.tsv };
  }
  return null;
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

export function handleJsonRpcMessage(raw: unknown): JsonRpcResponse | null {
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
        typeof params.protocolVersion === "string" ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : DEFAULT_PROTOCOL_VERSION;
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
      const args =
        params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};

      if (typeof toolName !== "string") {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Missing required parameter: name" },
        };
      }

      try {
        if (toolName === "scale_financial_table") {
          const tableInput = extractTableInput(args);
          if (!tableInput) {
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: "Expected one of: rows, csv, or tsv" },
            };
          }
          const options: ScaleOptions = {
            equations: Array.isArray(args.equations) ? (args.equations as BalanceEquation[]) : undefined,
            hasHeaderRow: typeof args.hasHeaderRow === "boolean" ? args.hasHeaderRow : undefined,
            labelColumn: typeof args.labelColumn === "number" ? args.labelColumn : undefined,
            minFactor: typeof args.minFactor === "number" ? args.minFactor : undefined,
            maxFactor: typeof args.maxFactor === "number" ? args.maxFactor : undefined,
            protectedColumns: Array.isArray(args.protectedColumns)
              ? (args.protectedColumns as Array<string | number>)
              : undefined,
            protectedRows: Array.isArray(args.protectedRows)
              ? (args.protectedRows as Array<string | number>)
              : undefined,
            includeColumns: Array.isArray(args.includeColumns)
              ? (args.includeColumns as Array<string | number>)
              : undefined,
            includePrivacyNote:
              typeof args.includePrivacyNote === "boolean" ? args.includePrivacyNote : undefined,
            strictInputBalance:
              typeof args.strictInputBalance === "boolean" ? args.strictInputBalance : undefined,
          };
          const scaled = scaleFinancialTable(tableInput, options);
          return {
            jsonrpc: "2.0",
            id,
            result: makeToolResult(scaled, false),
          };
        }

        if (toolName === "verify_balance") {
          const tableInput = extractTableInput(args);
          if (!tableInput) {
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: "Expected one of: rows, csv, or tsv" },
            };
          }
          if (!Array.isArray(args.equations)) {
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: "Missing required parameter: equations (array)" },
            };
          }
          const verified = verifyBalance(tableInput, args.equations as BalanceEquation[], {
            hasHeaderRow: typeof args.hasHeaderRow === "boolean" ? args.hasHeaderRow : undefined,
            labelColumn: typeof args.labelColumn === "number" ? args.labelColumn : undefined,
          });
          return {
            jsonrpc: "2.0",
            id,
            result: makeToolResult(verified, false),
          };
        }

        if (toolName === "restore_table") {
          const tableInput = extractTableInput(args);
          const textInput = typeof args.text === "string" ? args.text : null;
          if (!tableInput && textInput === null) {
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: "Expected one of: rows, csv, tsv, or text" },
            };
          }
          const restoreInput: TableInput | string = tableInput ?? textInput!;
          const restoreOptions: RestoreOptions = {
            mode:
              args.mode === "auto" || args.mode === "table" || args.mode === "text"
                ? args.mode
                : textInput !== null && !tableInput
                  ? "text"
                  : "auto",
            matchStrategy:
              args.matchStrategy === "position" || args.matchStrategy === "value"
                ? args.matchStrategy
                : undefined,
            strictUnmapped: typeof args.strictUnmapped === "boolean" ? args.strictUnmapped : undefined,
            preserveTextStyle:
              typeof args.preserveTextStyle === "boolean" ? args.preserveTextStyle : undefined,
          };
          const restored = restoreTable(
            restoreInput,
            args.sessionMap as SessionMap,
            restoreOptions
          );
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
}

export function startStdioServer(): void {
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

    const response = handleJsonRpcMessage(parsed);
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
