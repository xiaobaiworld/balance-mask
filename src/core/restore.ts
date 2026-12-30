import { buildFormattedTable, normalizeTableInput, parseCsv, parseTsv } from "./csv.js";
import { formatEnUsMoney, parseEnUsMoney } from "./money.js";
import type {
  RestoreConflict,
  RestoreOptions,
  RestoreResult,
  SessionMap,
  TableInput,
} from "./types.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePositiveBigIntString(val: unknown): bigint | null {
  if (typeof val !== "string" || !/^\d+$/.test(val)) {
    return null;
  }
  const n = BigInt(val);
  return n > 0n ? n : null;
}

/**
 * Strictly validate SessionMap before performing any restoration.
 * Any missing required mapping field or invalid factor aborts restoration immediately.
 */
function validateSessionMap(sessionMap: unknown): RestoreConflict[] {
  const conflicts: RestoreConflict[] = [];
  if (!isPlainObject(sessionMap)) {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      message: "sessionMap must be a non-null object",
    });
    return conflicts;
  }

  const requiredFields = [
    "version",
    "locale",
    "factor",
    "factorNumerator",
    "factorDenominator",
    "rowCount",
    "colCount",
    "cells",
    "valueIndex",
  ] as const;

  for (const field of requiredFields) {
    if (sessionMap[field] === undefined || sessionMap[field] === null) {
      conflicts.push({
        code: "MISSING_SESSION_FIELD",
        location: `sessionMap.${field}`,
        message: `Required sessionMap field "${field}" is missing`,
      });
    }
  }

  if (conflicts.length > 0) {
    return conflicts;
  }

  if (sessionMap.version !== "1.0.0") {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.version",
      message: `Unsupported sessionMap version "${String(sessionMap.version)}"`,
    });
  }

  if (sessionMap.locale !== "en-US") {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.locale",
      message: `Unsupported sessionMap locale "${String(sessionMap.locale)}"; only "en-US" is supported`,
    });
  }

  if (typeof sessionMap.factor !== "number" || !Number.isFinite(sessionMap.factor) || sessionMap.factor <= 0) {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.factor",
      message: "sessionMap.factor must be a positive finite number",
    });
  }

  const num = parsePositiveBigIntString(sessionMap.factorNumerator);
  const den = parsePositiveBigIntString(sessionMap.factorDenominator);
  if (!num || !den) {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.factorNumerator",
      message: "sessionMap.factorNumerator and factorDenominator must be positive integer strings",
    });
  }

  if (!Number.isInteger(sessionMap.rowCount) || (sessionMap.rowCount as number) < 0) {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.rowCount",
      message: "sessionMap.rowCount must be a non-negative integer",
    });
  }

  if (!Number.isInteger(sessionMap.colCount) || (sessionMap.colCount as number) < 0) {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.colCount",
      message: "sessionMap.colCount must be a non-negative integer",
    });
  }

  if (!isPlainObject(sessionMap.cells)) {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.cells",
      message: "sessionMap.cells must be a record object",
    });
  } else {
    for (const [k, v] of Object.entries(sessionMap.cells)) {
      if (
        !isPlainObject(v) ||
        !Number.isInteger(v.row) ||
        !Number.isInteger(v.col) ||
        typeof v.originalRaw !== "string" ||
        typeof v.scaledRaw !== "string" ||
        typeof v.scaledCents !== "string" ||
        !/^-?\d+$/.test(v.scaledCents)
      ) {
        conflicts.push({
          code: "INVALID_SESSION_MAP",
          location: `sessionMap.cells.${k}`,
          message: `Malformed cell entry at sessionMap.cells["${k}"]`,
        });
        break;
      }
    }
  }

  if (!isPlainObject(sessionMap.valueIndex)) {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.valueIndex",
      message: "sessionMap.valueIndex must be a record object",
    });
  } else {
    for (const [k, v] of Object.entries(sessionMap.valueIndex)) {
      if (
        !Array.isArray(v) ||
        v.some(
          (item) =>
            !isPlainObject(item) ||
            typeof item.originalRaw !== "string" ||
            typeof item.originalCents !== "string" ||
            !/^-?\d+$/.test(item.originalCents)
        )
      ) {
        conflicts.push({
          code: "INVALID_SESSION_MAP",
          location: `sessionMap.valueIndex.${k}`,
          message: `Malformed valueIndex entry at sessionMap.valueIndex["${k}"]`,
        });
        break;
      }
    }
  }

  return conflicts;
}

/**
 * Regex to locate en-US monetary tokens inside free-form AI prose while avoiding
 * percentages (25.50%), multiples (2.5x), dates (2026-03-31), EINs (12-3456789),
 * version numbers (1.0.0), and bare integers (e.g. "3 quarters").
 */
const TEXT_MONEY_TOKEN_RE =
  /(?<![\w.$-])(?:\(\$\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?\)|\(\$\d+(?:\.\d{1,2})?\)|\$\(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?\)|\$\(\d+(?:\.\d{1,2})?\)|[+-]?\$\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?(?:-(?![\d$]))?|[+-]?\$\d+(?:\.\d{1,2})?(?:-(?![\d$]))?|\$[+-]\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\$[+-]\d+(?:\.\d{1,2})?|\(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?\)|\(\d+\.\d{2}\)|-?\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?(?:-(?![\d$]))?|-?\d+\.\d{2}(?:-(?![\d$]))?)(?![\w%xX×]|\.\d)/g;

function detectStringMode(
  text: string,
  sessionMap: SessionMap,
  options: RestoreOptions
): { mode: "table"; format: "csv" | "tsv" } | { mode: "text" } {
  if (options.mode === "text") {
    return { mode: "text" };
  }
  if (options.format === "csv") {
    return { mode: "table", format: "csv" };
  }
  if (options.format === "tsv") {
    return { mode: "table", format: "tsv" };
  }
  if (options.mode === "table") {
    const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
    return { mode: "table", format: firstLine.includes("\t") ? "tsv" : "csv" };
  }

  // Auto-detect if string looks like the exported TSV/CSV table
  const lines = text.trim().split(/\r?\n/);
  if (lines.length >= 2) {
    const firstLine = lines[0]!;
    if (firstLine.includes("\t")) {
      try {
        const parsed = parseTsv(text);
        if (parsed.length === sessionMap.rowCount && (parsed[0]?.length ?? 0) === sessionMap.colCount) {
          return { mode: "table", format: "tsv" };
        }
      } catch {
        // fall through to text
      }
    }
    if (firstLine.includes(",")) {
      try {
        const parsed = parseCsv(text);
        if (parsed.length === sessionMap.rowCount && (parsed[0]?.length ?? 0) === sessionMap.colCount) {
          return { mode: "table", format: "csv" };
        }
      } catch {
        // fall through to text
      }
    }
  }

  return { mode: "text" };
}

function restoreStructuredTable(
  rows: string[][],
  sessionMap: SessionMap,
  options: RestoreOptions
): RestoreResult {
  const conflicts: RestoreConflict[] = [];
  const unmappedTokens: Array<{ token: string; location: string }> = [];
  const strategy = options.matchStrategy ?? "position";
  const outRows = rows.map((r) => [...r]);
  let restoredCount = 0;

  if (strategy === "position") {
    const actualRowCount = rows.length;
    const actualColCount = rows[0]?.length ?? 0;

    if (actualRowCount !== sessionMap.rowCount || actualColCount !== sessionMap.colCount) {
      conflicts.push({
        code: "DIMENSION_MISMATCH",
        message: `Table dimensions (${actualRowCount}x${actualColCount}) do not match sessionMap (${sessionMap.rowCount}x${sessionMap.colCount}). Refusing silent overwrite.`,
      });
      return {
        status: "conflict",
        passed: false,
        aborted: true,
        mode: "table",
        restoredTable: null,
        restoredText: null,
        restoredCount: 0,
        unmappedTokens,
        conflicts,
      };
    }

    for (const [key, entry] of Object.entries(sessionMap.cells)) {
      const currentRaw = rows[entry.row]?.[entry.col] ?? "";
      const expectedScaledCents = BigInt(entry.scaledCents);
      const parsedCurrent = parseEnUsMoney(currentRaw);

      if (currentRaw === entry.scaledRaw || (parsedCurrent && parsedCurrent.cents === expectedScaledCents)) {
        outRows[entry.row]![entry.col] = entry.originalRaw;
        restoredCount += 1;
      } else {
        conflicts.push({
          code: "CELL_MISMATCH",
          location: `R${entry.row}C${entry.col} (${key})`,
          scaledToken: currentRaw,
          candidates: [entry.scaledRaw],
          message: `Cell (${entry.row}, ${entry.col}) expected scaled value "${entry.scaledRaw}" but found "${currentRaw}". Refusing silent overwrite.`,
        });
      }
    }
  } else {
    // Value-based structured table restoration (strict collision guard)
    const startRow = sessionMap.hasHeaderRow ? 1 : 0;
    const protectedCols = new Set(sessionMap.protectedColumns.map((p) => p.col));

    for (let r = startRow; r < rows.length; r++) {
      for (let c = 0; c < (rows[r]?.length ?? 0); c++) {
        if (protectedCols.has(c)) continue;
        const raw = rows[r]![c]!;
        const parsed = parseEnUsMoney(raw);
        if (!parsed) continue;

        const matches = sessionMap.valueIndex[parsed.cents.toString()];
        if (!matches || matches.length === 0) {
          unmappedTokens.push({ token: raw, location: `R${r}C${c}` });
          conflicts.push({
            code: "UNMAPPED_VALUE",
            location: `R${r}C${c}`,
            scaledToken: raw,
            message: `Scaled value "${raw}" at (${r}, ${c}) has no entry in sessionMap.valueIndex.`,
          });
          continue;
        }
        if (matches.length > 1) {
          conflicts.push({
            code: "VALUE_COLLISION",
            location: `R${r}C${c}`,
            scaledToken: raw,
            candidates: matches.map((m) => m.originalRaw),
            message: `Ambiguous collision for "${raw}" at (${r}, ${c}): matches multiple distinct original values [${matches
              .map((m) => m.originalRaw)
              .join(", ")}]. Refusing silent overwrite.`,
          });
          continue;
        }

        outRows[r]![c] = matches[0]!.originalRaw;
        restoredCount += 1;
      }
    }
  }

  if (conflicts.length > 0) {
    return {
      status: "conflict",
      passed: false,
      aborted: true,
      mode: "table",
      restoredTable: null,
      restoredText: null,
      restoredCount: 0,
      unmappedTokens,
      conflicts,
    };
  }

  return {
    status: "restored",
    passed: true,
    aborted: false,
    mode: "table",
    restoredTable: buildFormattedTable(outRows),
    restoredText: null,
    restoredCount,
    unmappedTokens,
    conflicts: [],
  };
}

function restoreAiText(
  text: string,
  sessionMap: SessionMap,
  options: RestoreOptions
): RestoreResult {
  const conflicts: RestoreConflict[] = [];
  const unmappedTokens: Array<{ token: string; location: string }> = [];
  const replacements: Array<{ start: number; end: number; replacement: string }> = [];

  TEXT_MONEY_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = TEXT_MONEY_TOKEN_RE.exec(text)) !== null) {
    const token = match[0];
    const start = match.index;
    const end = start + token.length;
    const parsed = parseEnUsMoney(token);
    if (!parsed) {
      continue;
    }

    const key = parsed.cents.toString();
    const matches = sessionMap.valueIndex[key];

    if (!matches || matches.length === 0) {
      unmappedTokens.push({ token, location: `char:${start}` });
      if (options.strictUnmapped) {
        conflicts.push({
          code: "UNMAPPED_VALUE",
          location: `char:${start}`,
          scaledToken: token,
          message: `Monetary token "${token}" at offset ${start} is not present in sessionMap.valueIndex.`,
        });
      }
      continue;
    }

    if (matches.length > 1) {
      conflicts.push({
        code: "VALUE_COLLISION",
        location: `char:${start}`,
        scaledToken: token,
        candidates: matches.map((m) => m.originalRaw),
        message: `Ambiguous collision for "${token}" at offset ${start}: maps to multiple distinct original values [${matches
          .map((m) => m.originalRaw)
          .join(", ")}]. Aborting restoration to prevent silent corruption.`,
      });
      continue;
    }

    const entry = matches[0]!;
    const replacement = options.preserveTextStyle
      ? formatEnUsMoney(BigInt(entry.originalCents), parsed.format)
      : entry.originalRaw;
    replacements.push({ start, end, replacement });
  }

  // Hard abort on any collision or strict unmapped conflict: never emit silently overwritten output
  if (conflicts.length > 0) {
    return {
      status: "conflict",
      passed: false,
      aborted: true,
      mode: "text",
      restoredTable: null,
      restoredText: null,
      restoredCount: 0,
      unmappedTokens,
      conflicts,
    };
  }

  // Apply replacements from right to left so character offsets remain exact
  let restoredText = text;
  for (let i = replacements.length - 1; i >= 0; i--) {
    const rep = replacements[i]!;
    restoredText = restoredText.slice(0, rep.start) + rep.replacement + restoredText.slice(rep.end);
  }

  if (unmappedTokens.length > 0) {
    return {
      status: "partial",
      passed: false,
      aborted: false,
      mode: "text",
      restoredTable: null,
      restoredText,
      restoredCount: replacements.length,
      unmappedTokens,
      conflicts: [],
    };
  }

  return {
    status: "restored",
    passed: true,
    aborted: false,
    mode: "text",
    restoredTable: null,
    restoredText,
    restoredCount: replacements.length,
    unmappedTokens: [],
    conflicts: [],
  };
}

export function restoreTable(
  scaledOrAiText: TableInput | string,
  sessionMap: SessionMap,
  options: RestoreOptions = {}
): RestoreResult {
  const validationConflicts = validateSessionMap(sessionMap);
  if (validationConflicts.length > 0) {
    const inferredMode: "table" | "text" =
      typeof scaledOrAiText === "string" && options.mode !== "table" ? "text" : "table";
    return {
      status: "error",
      passed: false,
      aborted: true,
      mode: inferredMode,
      restoredTable: null,
      restoredText: null,
      restoredCount: 0,
      unmappedTokens: [],
      conflicts: validationConflicts,
    };
  }

  if (typeof scaledOrAiText === "string") {
    const detected = detectStringMode(scaledOrAiText, sessionMap, options);
    if (detected.mode === "table") {
      const rows = normalizeTableInput(
        detected.format === "tsv" ? { tsv: scaledOrAiText } : { csv: scaledOrAiText }
      );
      return restoreStructuredTable(rows, sessionMap, options);
    }
    return restoreAiText(scaledOrAiText, sessionMap, options);
  }

  const rows = normalizeTableInput(scaledOrAiText);
  return restoreStructuredTable(rows, sessionMap, options);
}
