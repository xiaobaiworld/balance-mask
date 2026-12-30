import { buildFormattedTable, normalizeTableInput, parseCsv, parseTsv } from "./csv.js";
import { cellKey } from "./equations.js";
import { formatEnUsMoney, parseEnUsMoney } from "./money.js";
import type {
  RestoreConflict,
  RestoreOptions,
  RestoreResult,
  SessionCellEntry,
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

function parseSignedBigIntString(val: unknown): bigint | null {
  if (typeof val !== "string" || !/^-?\d+$/.test(val)) {
    return null;
  }
  return BigInt(val);
}

/**
 * Strictly validate SessionMap structure AND full bidirectional consistency
 * between `cells`, `valueIndex`, `collisions`, `protectedColumns`, `protectedRows`,
 * `headers`, and `rowLabels` (P0-4 & P0-5).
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
    "createdAt",
    "factor",
    "factorNumerator",
    "factorDenominator",
    "hasHeaderRow",
    "labelColumn",
    "rowCount",
    "colCount",
    "headers",
    "rowLabels",
    "scaledColumns",
    "protectedColumns",
    "protectedRows",
    "cells",
    "valueIndex",
    "collisions",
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

  if (typeof sessionMap.createdAt !== "string" || sessionMap.createdAt.trim().length === 0) {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.createdAt",
      message: "sessionMap.createdAt must be a non-empty string",
    });
  }

  const factor = sessionMap.factor;
  const num = parsePositiveBigIntString(sessionMap.factorNumerator);
  const den = parsePositiveBigIntString(sessionMap.factorDenominator);
  if (typeof factor !== "number" || !Number.isFinite(factor) || factor <= 0) {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.factor",
      message: "sessionMap.factor must be a positive finite number",
    });
  } else if (!num || !den) {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.factorNumerator",
      message: "sessionMap.factorNumerator and factorDenominator must be positive integer strings",
    });
  } else {
    const rationalApprox = Number(num) / Number(den);
    if (Math.abs(rationalApprox - factor) > 1e-6) {
      conflicts.push({
        code: "SESSION_INTEGRITY_MISMATCH",
        location: "sessionMap.factor",
        message: "sessionMap.factor does not match factorNumerator / factorDenominator",
      });
    }
  }

  if (typeof sessionMap.hasHeaderRow !== "boolean") {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.hasHeaderRow",
      message: "sessionMap.hasHeaderRow must be a boolean",
    });
  }

  if (!Number.isInteger(sessionMap.labelColumn) || (sessionMap.labelColumn as number) < 0) {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.labelColumn",
      message: "sessionMap.labelColumn must be a non-negative integer",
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

  if (conflicts.length > 0) {
    return conflicts;
  }

  const rowCount = sessionMap.rowCount as number;
  const colCount = sessionMap.colCount as number;
  const hasHeaderRow = sessionMap.hasHeaderRow as boolean;

  if (
    !Array.isArray(sessionMap.headers) ||
    !sessionMap.headers.every((h) => typeof h === "string") ||
    (hasHeaderRow && rowCount > 0 && sessionMap.headers.length !== colCount)
  ) {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.headers",
      message: "sessionMap.headers must be a string array matching colCount when hasHeaderRow is true",
    });
  }

  if (
    !Array.isArray(sessionMap.rowLabels) ||
    !sessionMap.rowLabels.every((l) => typeof l === "string") ||
    sessionMap.rowLabels.length !== rowCount
  ) {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.rowLabels",
      message: "sessionMap.rowLabels must be a string array matching rowCount",
    });
  }

  if (
    !Array.isArray(sessionMap.scaledColumns) ||
    !sessionMap.scaledColumns.every((c) => Number.isInteger(c) && (c as number) >= 0 && (c as number) < colCount)
  ) {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.scaledColumns",
      message: "sessionMap.scaledColumns must contain valid column indices",
    });
  }

  const protectedColSet = new Set<number>();
  if (!Array.isArray(sessionMap.protectedColumns)) {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.protectedColumns",
      message: "sessionMap.protectedColumns must be an array",
    });
  } else {
    for (let i = 0; i < sessionMap.protectedColumns.length; i++) {
      const pc = sessionMap.protectedColumns[i];
      if (
        !isPlainObject(pc) ||
        !Number.isInteger(pc.col) ||
        (pc.col as number) < 0 ||
        (pc.col as number) >= colCount ||
        typeof pc.header !== "string" ||
        typeof pc.reason !== "string"
      ) {
        conflicts.push({
          code: "INVALID_SESSION_MAP",
          location: `sessionMap.protectedColumns[${i}]`,
          message: "Malformed entry in sessionMap.protectedColumns",
        });
        break;
      }
      protectedColSet.add(pc.col as number);
    }
  }

  const protectedRowSet = new Set<number>();
  if (!Array.isArray(sessionMap.protectedRows)) {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.protectedRows",
      message: "sessionMap.protectedRows must be an array",
    });
  } else {
    for (let i = 0; i < sessionMap.protectedRows.length; i++) {
      const pr = sessionMap.protectedRows[i];
      if (
        !isPlainObject(pr) ||
        !Number.isInteger(pr.row) ||
        (pr.row as number) < 0 ||
        (pr.row as number) >= rowCount ||
        typeof pr.label !== "string" ||
        typeof pr.reason !== "string"
      ) {
        conflicts.push({
          code: "INVALID_SESSION_MAP",
          location: `sessionMap.protectedRows[${i}]`,
          message: "Malformed entry in sessionMap.protectedRows",
        });
        break;
      }
      protectedRowSet.add(pr.row as number);
    }
  }

  if (!isPlainObject(sessionMap.cells)) {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.cells",
      message: "sessionMap.cells must be a record object",
    });
  }
  if (!isPlainObject(sessionMap.valueIndex)) {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.valueIndex",
      message: "sessionMap.valueIndex must be a record object",
    });
  }
  if (!Array.isArray(sessionMap.collisions)) {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.collisions",
      message: "sessionMap.collisions must be an array",
    });
  }

  if (conflicts.length > 0) {
    return conflicts;
  }

  // Validate every cell entry AND rebuild expected valueIndex + collisions from cells
  const cellsObj = sessionMap.cells as Record<string, unknown>;
  const expectedIndex = new Map<string, Map<string, { originalRaws: Set<string>; cells: Set<string> }>>();
  const startRow = hasHeaderRow ? 1 : 0;

  for (const [k, rawEntry] of Object.entries(cellsObj)) {
    if (!isPlainObject(rawEntry)) {
      conflicts.push({
        code: "INVALID_SESSION_MAP",
        location: `sessionMap.cells.${k}`,
        message: `Cell entry "${k}" must be an object`,
      });
      return conflicts;
    }

    const row = rawEntry.row;
    const col = rawEntry.col;
    const originalRaw = rawEntry.originalRaw;
    const originalCentsStr = rawEntry.originalCents;
    const scaledRaw = rawEntry.scaledRaw;
    const scaledCentsStr = rawEntry.scaledCents;

    if (
      !Number.isInteger(row) ||
      !Number.isInteger(col) ||
      typeof originalRaw !== "string" ||
      typeof scaledRaw !== "string" ||
      parseSignedBigIntString(originalCentsStr) === null ||
      parseSignedBigIntString(scaledCentsStr) === null ||
      !isPlainObject(rawEntry.format)
    ) {
      conflicts.push({
        code: "INVALID_SESSION_MAP",
        location: `sessionMap.cells.${k}`,
        message: `Malformed cell entry at sessionMap.cells["${k}"] (missing or invalid required fields)`,
      });
      return conflicts;
    }

    const rNum = row as number;
    const cNum = col as number;
    if (k !== cellKey(rNum, cNum)) {
      conflicts.push({
        code: "SESSION_INTEGRITY_MISMATCH",
        location: `sessionMap.cells.${k}`,
        message: `Cell key "${k}" does not match coordinates (${rNum}, ${cNum})`,
      });
      return conflicts;
    }

    if (rNum < startRow || rNum >= rowCount || cNum < 0 || cNum >= colCount) {
      conflicts.push({
        code: "SESSION_INTEGRITY_MISMATCH",
        location: `sessionMap.cells.${k}`,
        message: `Cell coordinates (${rNum}, ${cNum}) out of bounds for table ${rowCount}x${colCount}`,
      });
      return conflicts;
    }

    if (protectedColSet.has(cNum) || protectedRowSet.has(rNum)) {
      conflicts.push({
        code: "SESSION_INTEGRITY_MISMATCH",
        location: `sessionMap.cells.${k}`,
        message: `Cell (${rNum}, ${cNum}) conflicts with protectedColumns/protectedRows`,
      });
      return conflicts;
    }

    const parsedOrig = parseEnUsMoney(originalRaw);
    const parsedScaled = parseEnUsMoney(scaledRaw);
    if (!parsedOrig || parsedOrig.cents.toString() !== originalCentsStr) {
      conflicts.push({
        code: "SESSION_INTEGRITY_MISMATCH",
        location: `sessionMap.cells.${k}`,
        message: `Cell "${k}" originalRaw ("${originalRaw}") does not match originalCents (${originalCentsStr})`,
      });
      return conflicts;
    }
    if (!parsedScaled || parsedScaled.cents.toString() !== scaledCentsStr) {
      conflicts.push({
        code: "SESSION_INTEGRITY_MISMATCH",
        location: `sessionMap.cells.${k}`,
        message: `Cell "${k}" scaledRaw ("${scaledRaw}") does not match scaledCents (${scaledCentsStr})`,
      });
      return conflicts;
    }

    let byOrig = expectedIndex.get(scaledCentsStr as string);
    if (!byOrig) {
      byOrig = new Map();
      expectedIndex.set(scaledCentsStr as string, byOrig);
    }
    let group = byOrig.get(originalCentsStr as string);
    if (!group) {
      group = { originalRaws: new Set(), cells: new Set() };
      byOrig.set(originalCentsStr as string, group);
    }
    group.originalRaws.add(originalRaw);
    group.cells.add(k);
  }

  // Bidirectional consistency check: sessionMap.valueIndex MUST exactly match cells
  const valueIndexObj = sessionMap.valueIndex as Record<string, unknown>;
  const actualIndexKeys = Object.keys(valueIndexObj);
  if (actualIndexKeys.length !== expectedIndex.size) {
    conflicts.push({
      code: "SESSION_INTEGRITY_MISMATCH",
      location: "sessionMap.valueIndex",
      message: `sessionMap.valueIndex has ${actualIndexKeys.length} keys but cells produce ${expectedIndex.size} distinct scaled values`,
    });
    return conflicts;
  }

  const expectedCollisionKeys = new Set<string>();
  for (const [scaledCentsKey, byOrig] of expectedIndex.entries()) {
    if (byOrig.size > 1) {
      expectedCollisionKeys.add(scaledCentsKey);
    }
    const rawList = valueIndexObj[scaledCentsKey];
    if (!Array.isArray(rawList) || rawList.length !== byOrig.size) {
      conflicts.push({
        code: "SESSION_INTEGRITY_MISMATCH",
        location: `sessionMap.valueIndex.${scaledCentsKey}`,
        message: `sessionMap.valueIndex["${scaledCentsKey}"] does not match cells (possible pruned collision candidate or tampered index)`,
      });
      return conflicts;
    }

    const seenOrigCents = new Set<string>();
    for (const item of rawList) {
      if (
        !isPlainObject(item) ||
        typeof item.originalRaw !== "string" ||
        parseSignedBigIntString(item.originalCents) === null ||
        !Array.isArray(item.cells) ||
        !item.cells.every((ck) => typeof ck === "string")
      ) {
        conflicts.push({
          code: "INVALID_SESSION_MAP",
          location: `sessionMap.valueIndex.${scaledCentsKey}`,
          message: `Malformed valueIndex entry at "${scaledCentsKey}"`,
        });
        return conflicts;
      }

      const origCentsStr = item.originalCents as string;
      if (seenOrigCents.has(origCentsStr)) {
        conflicts.push({
          code: "SESSION_INTEGRITY_MISMATCH",
          location: `sessionMap.valueIndex.${scaledCentsKey}`,
          message: `Duplicate originalCents "${origCentsStr}" in valueIndex["${scaledCentsKey}"]`,
        });
        return conflicts;
      }
      seenOrigCents.add(origCentsStr);

      const expectedGroup = byOrig.get(origCentsStr);
      if (!expectedGroup) {
        conflicts.push({
          code: "SESSION_INTEGRITY_MISMATCH",
          location: `sessionMap.valueIndex.${scaledCentsKey}`,
          message: `valueIndex["${scaledCentsKey}"] references originalCents "${origCentsStr}" absent from cells`,
        });
        return conflicts;
      }

      const parsedItemOrig = parseEnUsMoney(item.originalRaw);
      if (
        !parsedItemOrig ||
        parsedItemOrig.cents.toString() !== origCentsStr ||
        !expectedGroup.originalRaws.has(item.originalRaw)
      ) {
        conflicts.push({
          code: "SESSION_INTEGRITY_MISMATCH",
          location: `sessionMap.valueIndex.${scaledCentsKey}`,
          message: `valueIndex["${scaledCentsKey}"].originalRaw ("${item.originalRaw}") does not match cells`,
        });
        return conflicts;
      }

      const itemCells = new Set(item.cells as string[]);
      if (itemCells.size !== expectedGroup.cells.size) {
        conflicts.push({
          code: "SESSION_INTEGRITY_MISMATCH",
          location: `sessionMap.valueIndex.${scaledCentsKey}`,
          message: `valueIndex["${scaledCentsKey}"].cells does not match cells coordinates`,
        });
        return conflicts;
      }
      for (const ck of expectedGroup.cells) {
        if (!itemCells.has(ck)) {
          conflicts.push({
            code: "SESSION_INTEGRITY_MISMATCH",
            location: `sessionMap.valueIndex.${scaledCentsKey}`,
            message: `valueIndex["${scaledCentsKey}"].cells is missing coordinate "${ck}"`,
          });
          return conflicts;
        }
      }
    }
  }

  // Verify collisions array matches expectedCollisionKeys
  const actualCollisions = sessionMap.collisions as unknown[];
  if (actualCollisions.length !== expectedCollisionKeys.size) {
    conflicts.push({
      code: "SESSION_INTEGRITY_MISMATCH",
      location: "sessionMap.collisions",
      message: `sessionMap.collisions count (${actualCollisions.length}) does not match cells collisions (${expectedCollisionKeys.size})`,
    });
    return conflicts;
  }

  for (const colObj of actualCollisions) {
    if (
      !isPlainObject(colObj) ||
      typeof colObj.scaledCents !== "string" ||
      !expectedCollisionKeys.has(colObj.scaledCents)
    ) {
      conflicts.push({
        code: "SESSION_INTEGRITY_MISMATCH",
        location: "sessionMap.collisions",
        message: "sessionMap.collisions does not match recomputed collisions from cells",
      });
      return conflicts;
    }
  }

  return conflicts;
}

/**
 * Stage-1 maximal lexical tokenizer for AI reply prose (P0-6).
 * Consumes FULL currency, percentage, multiple, foreign-currency, date/ID, version,
 * and scientific-notation spans without prefix backtracking so:
 * - "$10.00-$100.00" tokenizes as "$10.00", then "$100.00"
 * - "$1,000.00%" tokenizes as one complete non-monetary span and is skipped intact
 * - "€10.00" tokenizes as one complete foreign-currency span and is skipped intact
 * - "10.00 %" and "10.00 x" tokenize with their trailing unit and are skipped intact
 */
const LEX_TEXT_SPAN_RE = new RegExp(
  [
    // 1. Foreign currency symbols (optionally parenthesized or with trailing unit) -> skip
    "\\(\\s*[€£¥₹₩₽₿]\\s*[+-]?\\d[\\d,]*(?:\\.\\d+)?\\s*\\)",
    "[€£¥₹₩₽₿]\\s*[+-]?\\d[\\d,]*(?:\\.\\d+)?(?:\\s*[%xX×](?!\\w))?",
    // 2. Parenthesized USD or plain numeric with %/x suffix -> skip
    "\\(\\s*\\$?\\s*[+-]?\\d[\\d,]*(?:\\.\\d+)?\\s*[%xX×]\\s*\\)",
    // 3. Alphanumeric dashed codes (SKU-12.00, ID-2026) -> skip
    "[A-Za-z][A-Za-z0-9]*-\\d[\\d,.]*",
    // 4. Multi-dash numeric IDs / ISO dates (2026-12-30, 12-3456789) -> skip
    "\\d+(?:-\\d+)+",
    // 5. Multi-dot versions (1.00.2) -> skip
    "\\d+(?:\\.\\d+){2,}",
    // 6. Scientific notation (1.2e5, 3.4E-2) -> skip
    "[+-]?\\d+(?:\\.\\d+)?[eE][+-]?\\d+",
    // 7. Parenthesized en-US USD: ($1,234.56) or $(1,234.56), capturing optional trailing unit
    "\\(\\$\\d[\\d,]*(?:\\.\\d+)?\\)(?:\\s*[%xX×](?!\\w))?",
    "\\$\\(\\d[\\d,]*(?:\\.\\d+)?\\)(?:\\s*[%xX×](?!\\w))?",
    // 8. Signed/unsigned USD: -$10.00, $10.00-, $10.00, $1,000.00%
    // Leading +/- only allowed if not preceded by word/digit/currency (so "$10.00-$100.00" starts span 2 at "$100.00")
    // Trailing '-' only consumed if NOT followed by digit or currency symbol
    "(?:(?<![\\w.$€£¥₹₩₽₿])[+-])?\\$[+-]?\\d[\\d,]*(?:\\.\\d+)?(?:-(?![\\d$€£¥₹₩₽₿]))?(?:\\s*[%xX×](?!\\w))?",
    // 9. Parenthesized plain number: (1,234.56)
    "\\(\\d[\\d,]*(?:\\.\\d+)?\\)(?:\\s*[%xX×](?!\\w))?",
    // 10. Plain number with commas or decimals (capturing optional trailing unit with space!)
    "(?<![\\w.$€£¥₹₩₽₿-])(?:-?\\d[\\d,]*(?:\\.\\d+)?)(?:-(?![\\d$€£¥₹₩₽₿]))?(?:\\s*[%xX×](?!\\w))?",
  ].join("|"),
  "g"
);

const NON_MONETARY_SPAN_RE =
  /[€£¥₹₩₽₿]|[%xX×]\s*$|^[A-Za-z]|\d+-\d+-\d+|^\d{2}-\d{7}$|\d+\.\d+\.\d+|[eE][+-]?\d+$/;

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

  const protectedColSet = new Set(sessionMap.protectedColumns.map((p) => p.col));
  const protectedRowSet = new Set(sessionMap.protectedRows.map((p) => p.row));
  const protectedRowLabelSet = new Set(
    sessionMap.protectedRows.map((p) => p.label.trim()).filter((l) => l.length > 0)
  );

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

    // Verify header row identity (P0-5)
    if (sessionMap.hasHeaderRow && sessionMap.rowCount > 0) {
      for (let c = 0; c < sessionMap.colCount; c++) {
        const actualHeader = rows[0]?.[c] ?? "";
        const expectedHeader = sessionMap.headers[c] ?? "";
        if (actualHeader !== expectedHeader) {
          conflicts.push({
            code: "HEADER_MISMATCH",
            location: `R0C${c}`,
            scaledToken: actualHeader,
            candidates: [expectedHeader],
            message: `Column header at col ${c} expected "${expectedHeader}" but found "${actualHeader}". Refusing positional overwrite.`,
          });
        }
      }
    }

    // Verify row label identity so swapped/reordered rows NEVER write to the wrong row (P0-5)
    const startRow = sessionMap.hasHeaderRow ? 1 : 0;
    if (sessionMap.labelColumn >= 0 && sessionMap.labelColumn < sessionMap.colCount) {
      for (let r = startRow; r < sessionMap.rowCount; r++) {
        const actualLabel = rows[r]?.[sessionMap.labelColumn] ?? "";
        const expectedLabel = sessionMap.rowLabels[r] ?? "";
        if (actualLabel !== expectedLabel) {
          conflicts.push({
            code: "ROW_IDENTITY_MISMATCH",
            location: `R${r}C${sessionMap.labelColumn}`,
            scaledToken: actualLabel,
            candidates: [expectedLabel],
            message: `Row ${r} label expected "${expectedLabel}" but found "${actualLabel}" (possible row reorder). Refusing positional overwrite.`,
          });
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

    // Restore every mapped cell and verify its scaled value matches
    for (const [key, entry] of Object.entries(sessionMap.cells) as Array<[string, SessionCellEntry]>) {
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

    // Completeness check: catch any non-protected monetary cell missing from sessionMap.cells (P0-4)
    for (let r = startRow; r < rows.length; r++) {
      if (protectedRowSet.has(r)) continue;
      for (let c = 0; c < (rows[r]?.length ?? 0); c++) {
        if (protectedColSet.has(c)) continue;
        const key = cellKey(r, c);
        if (Object.prototype.hasOwnProperty.call(sessionMap.cells, key)) continue;
        const raw = rows[r]![c]!;
        if (parseEnUsMoney(raw) !== null) {
          unmappedTokens.push({ token: raw, location: `R${r}C${c}` });
          conflicts.push({
            code: "UNMAPPED_VALUE",
            location: `R${r}C${c}`,
            scaledToken: raw,
            message: `Monetary cell "${raw}" at (${r}, ${c}) is missing from sessionMap.cells. Refusing partial silent restore.`,
          });
        }
      }
    }
  } else {
    // Value-based structured table restoration (strictly respects protectedColumns AND protectedRows, P0-5)
    const startRow = sessionMap.hasHeaderRow ? 1 : 0;

    for (let r = startRow; r < rows.length; r++) {
      const rowLabel = (rows[r]?.[sessionMap.labelColumn] ?? "").trim();
      if (protectedRowSet.has(r) || (rowLabel.length > 0 && protectedRowLabelSet.has(rowLabel))) {
        continue;
      }

      for (let c = 0; c < (rows[r]?.length ?? 0); c++) {
        if (protectedColSet.has(c)) continue;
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

  LEX_TEXT_SPAN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = LEX_TEXT_SPAN_RE.exec(text)) !== null) {
    const token = match[0];
    const start = match.index;
    const end = start + token.length;

    // Stage 2: skip any non-monetary span (foreign currencies, %, x multiples, dates, EINs, versions, SKUs, scientific notation)
    if (NON_MONETARY_SPAN_RE.test(token)) {
      continue;
    }

    // For plain numbers without "$", only treat as monetary prose if formatted with commas or .xx decimals
    const hasDollar = token.includes("$");
    if (!hasDollar && !token.includes(",") && !/\.\d{2}/.test(token)) {
      continue;
    }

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
    const origCents = BigInt(entry.originalCents);
    // formatEnUsMoney guarantees non-zero cents are NEVER truncated even when parsed.format.decimals === 0 (P0-6)
    const replacement = options.preserveTextStyle
      ? formatEnUsMoney(origCents, parsed.format)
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
