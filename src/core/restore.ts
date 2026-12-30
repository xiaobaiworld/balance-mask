import { buildFormattedTable, normalizeTableInput, parseCsv, parseTsv } from "./csv.js";
import { cellKey } from "./equations.js";
import { absBigInt, formatEnUsMoney, parseEnUsMoney } from "./money.js";
import type {
  CellFingerprintEntry,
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

function stringSetsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function isValidCellFingerprintList(val: unknown, colCount: number): val is CellFingerprintEntry[] {
  if (!Array.isArray(val)) return false;
  let prevCol = -1;
  for (const entry of val) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      !Number.isInteger(entry[0]) ||
      (entry[0] as number) <= prevCol ||
      (entry[0] as number) >= colCount ||
      typeof entry[1] !== "string"
    ) {
      return false;
    }
    prevCol = entry[0] as number;
  }
  return true;
}

const YEAR_LIKE_BARE_RE = /^(?:19|20)\d{2}$/;

/**
 * Strictly validate SessionMap structure, mathematical factor/rounding bounds,
 * protected column/row metadata, per-row unscaled cell fingerprints, and full
 * bidirectional consistency between `cells`, `valueIndex`, and `collisions` (P0-4, A4, A5, B2).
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
    "rowFingerprints",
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
  const factorNum = parsePositiveBigIntString(sessionMap.factorNumerator);
  const factorDen = parsePositiveBigIntString(sessionMap.factorDenominator);
  if (typeof factor !== "number" || !Number.isFinite(factor) || factor <= 0) {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.factor",
      message: "sessionMap.factor must be a positive finite number",
    });
  } else if (!factorNum || !factorDen) {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.factorNumerator",
      message: "sessionMap.factorNumerator and factorDenominator must be positive integer strings",
    });
  } else {
    const rationalApprox = Number(factorNum) / Number(factorDen);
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
  const labelColumn = sessionMap.labelColumn as number;

  if (colCount > 0 && labelColumn >= colCount) {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.labelColumn",
      message: `sessionMap.labelColumn (${labelColumn}) is out of bounds for colCount=${colCount}`,
    });
  }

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

  if (
    !Array.isArray(sessionMap.rowFingerprints) ||
    sessionMap.rowFingerprints.length !== rowCount ||
    !sessionMap.rowFingerprints.every((fp) => isValidCellFingerprintList(fp, colCount))
  ) {
    conflicts.push({
      code: "INVALID_SESSION_MAP",
      location: "sessionMap.rowFingerprints",
      message: "sessionMap.rowFingerprints must be an array of per-row [col, raw] tuples",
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
      if (protectedColSet.has(pc.col as number)) {
        conflicts.push({
          code: "SESSION_INTEGRITY_MISMATCH",
          location: `sessionMap.protectedColumns[${i}]`,
          message: `Duplicate column ${pc.col} in sessionMap.protectedColumns`,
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
        typeof pr.reason !== "string" ||
        !isValidCellFingerprintList(pr.fingerprint, colCount)
      ) {
        conflicts.push({
          code: "INVALID_SESSION_MAP",
          location: `sessionMap.protectedRows[${i}]`,
          message: "Malformed entry in sessionMap.protectedRows",
        });
        break;
      }
      if (protectedRowSet.has(pr.row as number)) {
        conflicts.push({
          code: "SESSION_INTEGRITY_MISMATCH",
          location: `sessionMap.protectedRows[${i}]`,
          message: `Duplicate row ${pr.row} in sessionMap.protectedRows`,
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

  // A4: Verify labelColumn is accounted for in protectedColumns or scaledColumns
  const scaledColSetFromMeta = new Set<number>(sessionMap.scaledColumns as number[]);
  if (colCount > 0 && !protectedColSet.has(labelColumn) && !scaledColSetFromMeta.has(labelColumn)) {
    conflicts.push({
      code: "SESSION_INTEGRITY_MISMATCH",
      location: "sessionMap.protectedColumns",
      message: `labelColumn (${labelColumn}) is absent from both protectedColumns and scaledColumns`,
    });
    return conflicts;
  }
  for (const sc of scaledColSetFromMeta) {
    if (protectedColSet.has(sc)) {
      conflicts.push({
        code: "SESSION_INTEGRITY_MISMATCH",
        location: "sessionMap.protectedColumns",
        message: `Column ${sc} appears in both protectedColumns and scaledColumns`,
      });
      return conflicts;
    }
  }

  // Validate every cell entry, enforce mathematical factor rounding bounds (A4),
  // accept year-like scaled bare integers ONLY on registered cells (B2), and rebuild valueIndex + collisions
  const cellsObj = sessionMap.cells as Record<string, unknown>;
  const expectedIndex = new Map<
    string,
    Map<string, { originalRaws: Set<string>; scaledRaws: Set<string>; cells: Set<string> }>
  >();
  const actualScaledColsFromCells = new Set<number>();
  const scaledColsByRow = new Map<number, Set<number>>();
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
    const fmt = rawEntry.format;

    const origCents = parseSignedBigIntString(originalCentsStr);
    const scaledCents = parseSignedBigIntString(scaledCentsStr);

    if (
      !Number.isInteger(row) ||
      !Number.isInteger(col) ||
      typeof originalRaw !== "string" ||
      typeof scaledRaw !== "string" ||
      origCents === null ||
      scaledCents === null ||
      !isPlainObject(fmt)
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

    actualScaledColsFromCells.add(cNum);
    let rowCols = scaledColsByRow.get(rNum);
    if (!rowCols) {
      rowCols = new Set();
      scaledColsByRow.set(rNum, rowCols);
    }
    rowCols.add(cNum);

    // B2: allowYearLike: true strictly on registered cell entries
    const parsedOrig = parseEnUsMoney(originalRaw, { allowYearLike: true });
    const parsedScaled = parseEnUsMoney(scaledRaw, { allowYearLike: true });
    if (!parsedOrig || parsedOrig.cents !== origCents) {
      conflicts.push({
        code: "SESSION_INTEGRITY_MISMATCH",
        location: `sessionMap.cells.${k}`,
        message: `Cell "${k}" originalRaw ("${originalRaw}") does not match originalCents (${originalCentsStr})`,
      });
      return conflicts;
    }
    if (!parsedScaled || parsedScaled.cents !== scaledCents) {
      conflicts.push({
        code: "SESSION_INTEGRITY_MISMATCH",
        location: `sessionMap.cells.${k}`,
        message: `Cell "${k}" scaledRaw ("${scaledRaw}") does not match scaledCents (${scaledCentsStr})`,
      });
      return conflicts;
    }

    // A4: Enforce exact mathematical factor & [floor, ceil] rounding-bound consistency + sign/zero preservation
    if (origCents === 0n && scaledCents !== 0n) {
      conflicts.push({
        code: "SESSION_INTEGRITY_MISMATCH",
        location: `sessionMap.cells.${k}`,
        message: `Cell "${k}" violates zero preservation (originalCents=0 but scaledCents=${scaledCentsStr})`,
      });
      return conflicts;
    }
    if ((origCents > 0n && scaledCents < 0n) || (origCents < 0n && scaledCents > 0n)) {
      conflicts.push({
        code: "SESSION_INTEGRITY_MISMATCH",
        location: `sessionMap.cells.${k}`,
        message: `Cell "${k}" violates sign preservation between originalCents and scaledCents`,
      });
      return conflicts;
    }

    const isWholeDollarUnit =
      fmt.decimals === 0 && origCents % 100n === 0n && scaledCents % 100n === 0n;
    const unit = isWholeDollarUnit ? 100n : 1n;
    const scaledUnits = scaledCents / unit;
    const origUnits = origCents / unit;
    const diffMicros = absBigInt(scaledUnits * factorDen! - origUnits * factorNum!);
    if (diffMicros >= factorDen!) {
      conflicts.push({
        code: "SESSION_INTEGRITY_MISMATCH",
        location: `sessionMap.cells.${k}`,
        message: `Cell "${k}" originalCents/scaledCents are mathematically inconsistent with sessionMap factor`,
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
      group = { originalRaws: new Set(), scaledRaws: new Set(), cells: new Set() };
      byOrig.set(originalCentsStr as string, group);
    }
    group.originalRaws.add(originalRaw);
    group.scaledRaws.add(scaledRaw);
    group.cells.add(k);
  }

  // A5: Verify per-row fingerprints cover exact complement of scaled cells in each row,
  // AND enforce A5/A4 protected-metadata invariant: every unscaled valid en-US monetary cell
  // in a data row MUST be covered by either protectedRows or protectedColumns!
  const rowFps = sessionMap.rowFingerprints as CellFingerprintEntry[][];
  for (let r = 0; r < rowCount; r++) {
    const scaledInRow = scaledColsByRow.get(r) ?? new Set<number>();
    const expectedUnscaledCols: number[] = [];
    for (let c = 0; c < colCount; c++) {
      if (!scaledInRow.has(c)) {
        expectedUnscaledCols.push(c);
      }
    }
    const actualFp = rowFps[r]!;
    if (
      actualFp.length !== expectedUnscaledCols.length ||
      actualFp.some(([c], idx) => c !== expectedUnscaledCols[idx])
    ) {
      conflicts.push({
        code: "SESSION_INTEGRITY_MISMATCH",
        location: `sessionMap.rowFingerprints[${r}]`,
        message: `Row ${r} fingerprint columns do not match unscaled cells in row ${r}`,
      });
      return conflicts;
    }

    if (r >= startRow) {
      for (const [col, rawVal] of actualFp) {
        if (
          !protectedRowSet.has(r) &&
          !protectedColSet.has(col) &&
          parseEnUsMoney(rawVal, { allowYearLike: false }) !== null
        ) {
          conflicts.push({
            code: "SESSION_INTEGRITY_MISMATCH",
            location: `sessionMap.rowFingerprints[${r}]`,
            message: `Unscaled monetary cell at (${r}, ${col}) is not covered by protectedRows or protectedColumns (possible tampered/pruned protection metadata)`,
          });
          return conflicts;
        }
      }
    }
  }

  // Verify every protectedRow record's fingerprint matches rowFingerprints[pr.row]
  for (let i = 0; i < (sessionMap.protectedRows as Array<{ row: number; fingerprint: CellFingerprintEntry[] }>).length; i++) {
    const pr = (sessionMap.protectedRows as Array<{ row: number; fingerprint: CellFingerprintEntry[] }>)[i]!;
    const rowFp = rowFps[pr.row]!;
    if (
      pr.fingerprint.length !== rowFp.length ||
      pr.fingerprint.some(([c, v], idx) => c !== rowFp[idx]![0] || v !== rowFp[idx]![1])
    ) {
      conflicts.push({
        code: "SESSION_INTEGRITY_MISMATCH",
        location: `sessionMap.protectedRows[${i}]`,
        message: `protectedRows[${i}].fingerprint does not match rowFingerprints[${pr.row}]`,
      });
      return conflicts;
    }
  }

  // Verify scaledColumns matches exact set of columns present in cells
  if (
    actualScaledColsFromCells.size !== scaledColSetFromMeta.size ||
    Array.from(actualScaledColsFromCells).some((c) => !scaledColSetFromMeta.has(c))
  ) {
    conflicts.push({
      code: "SESSION_INTEGRITY_MISMATCH",
      location: "sessionMap.scaledColumns",
      message: "sessionMap.scaledColumns does not match columns present in sessionMap.cells",
    });
    return conflicts;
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

  const expectedCollisionBuckets = new Map<
    string,
    { originalCentsSet: Set<string>; scaledExamples: Set<string>; originalRaws: Set<string> }
  >();

  for (const [scaledCentsKey, byOrig] of expectedIndex.entries()) {
    if (byOrig.size > 1) {
      const originalCentsSet = new Set<string>();
      const scaledExamples = new Set<string>();
      const originalRaws = new Set<string>();
      for (const [oc, grp] of byOrig.entries()) {
        originalCentsSet.add(oc);
        for (const sr of grp.scaledRaws) scaledExamples.add(sr);
        for (const oraw of grp.originalRaws) originalRaws.add(oraw);
      }
      expectedCollisionBuckets.set(scaledCentsKey, {
        originalCentsSet,
        scaledExamples,
        originalRaws,
      });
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

      const parsedItemOrig = parseEnUsMoney(item.originalRaw, { allowYearLike: true });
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
      if (!stringSetsEqual(itemCells, expectedGroup.cells)) {
        conflicts.push({
          code: "SESSION_INTEGRITY_MISMATCH",
          location: `sessionMap.valueIndex.${scaledCentsKey}`,
          message: `valueIndex["${scaledCentsKey}"].cells does not match cells coordinates`,
        });
        return conflicts;
      }
    }
  }

  // A4: Deep verification of reconstructed collisions array
  const actualCollisions = sessionMap.collisions as unknown[];
  if (actualCollisions.length !== expectedCollisionBuckets.size) {
    conflicts.push({
      code: "SESSION_INTEGRITY_MISMATCH",
      location: "sessionMap.collisions",
      message: `sessionMap.collisions count (${actualCollisions.length}) does not match cells collisions (${expectedCollisionBuckets.size})`,
    });
    return conflicts;
  }

  const seenCollisionKeys = new Set<string>();
  for (let i = 0; i < actualCollisions.length; i++) {
    const colObj = actualCollisions[i];
    if (
      !isPlainObject(colObj) ||
      typeof colObj.scaledCents !== "string" ||
      !Array.isArray(colObj.originalCentsList) ||
      !colObj.originalCentsList.every((v) => typeof v === "string") ||
      !Array.isArray(colObj.originalExamples) ||
      !colObj.originalExamples.every((v) => typeof v === "string") ||
      !Array.isArray(colObj.scaledExamples) ||
      !colObj.scaledExamples.every((v) => typeof v === "string")
    ) {
      conflicts.push({
        code: "SESSION_INTEGRITY_MISMATCH",
        location: `sessionMap.collisions[${i}]`,
        message: "Malformed collision entry in sessionMap.collisions",
      });
      return conflicts;
    }

    const expectedBucket = expectedCollisionBuckets.get(colObj.scaledCents);
    if (!expectedBucket || seenCollisionKeys.has(colObj.scaledCents)) {
      conflicts.push({
        code: "SESSION_INTEGRITY_MISMATCH",
        location: `sessionMap.collisions[${i}]`,
        message: `Collision bucket "${colObj.scaledCents}" does not match cells`,
      });
      return conflicts;
    }
    seenCollisionKeys.add(colObj.scaledCents);

    const actualOrigCentsSet = new Set(colObj.originalCentsList as string[]);
    if (
      colObj.originalCentsList.length !== expectedBucket.originalCentsSet.size ||
      !stringSetsEqual(actualOrigCentsSet, expectedBucket.originalCentsSet)
    ) {
      conflicts.push({
        code: "SESSION_INTEGRITY_MISMATCH",
        location: `sessionMap.collisions[${i}].originalCentsList`,
        message: `Collision bucket "${colObj.scaledCents}" originalCentsList does not match cells`,
      });
      return conflicts;
    }

    const actualScaledExSet = new Set(colObj.scaledExamples as string[]);
    if (!stringSetsEqual(actualScaledExSet, expectedBucket.scaledExamples)) {
      conflicts.push({
        code: "SESSION_INTEGRITY_MISMATCH",
        location: `sessionMap.collisions[${i}].scaledExamples`,
        message: `Collision bucket "${colObj.scaledCents}" scaledExamples does not match cells`,
      });
      return conflicts;
    }

    if (
      colObj.originalExamples.length !== expectedBucket.originalCentsSet.size ||
      !(colObj.originalExamples as string[]).every((ex) => expectedBucket.originalRaws.has(ex))
    ) {
      conflicts.push({
        code: "SESSION_INTEGRITY_MISMATCH",
        location: `sessionMap.collisions[${i}].originalExamples`,
        message: `Collision bucket "${colObj.scaledCents}" originalExamples does not match cells`,
      });
      return conflicts;
    }
  }

  return conflicts;
}

/**
 * Full Unicode horizontal whitespace class (including U+00A0 NBSP, narrow NBSP,
 * figure/em/ideographic spaces) so "10.00\u00a0%" and "10.00\u00a0x" stay protected (A6).
 */
const HWS = "[ \\t\\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000]";

/** Common non-USD 3-letter ISO currency code prefixes/suffixes (A6). */
const NON_USD_ISO_CODES =
  "(?:CAD|AUD|NZD|HKD|SGD|TWD|MXN|BRL|EUR|GBP|JPY|CHF|CNY|RMB|INR|KRW|SEK|NOK|DKK|PLN|ZAR)";

/** Compact non-USD dollar prefixes (CA$, C$, AU$, A$, NZ$, HK$, S$, NT$, MX$, R$) (A6). */
const NON_USD_DOLLAR_PREFIX = "(?:CA|AU|NZ|HK|NT|MX|[CASR])\\$";

/**
 * Strict US numeric body: either proper thousands-grouped integer (1,234 or 1,234,567)
 * or ungrouped integer (10, 100), plus optional decimal part.
 * NEVER eats trailing sentence/list punctuation commas like "$10, $100, and $1,000." (A6).
 */
const STRICT_NUM = "(?:\\d{1,3}(?:,\\d{3})+(?!\\d)|\\d+)(?:\\.\\d+)?";

/** Optional dollar/sign/parenthesized number body used inside non-USD currency spans (A6). */
const OPT_DOLLAR_NUM = `(?:\\(${HWS}*\\$?${HWS}*${STRICT_NUM}${HWS}*\\)|[+-]?\\$?${HWS}*[+-]?${STRICT_NUM})`;

/** Range connector supporting ASCII hyphen, en-dash (U+2013), em-dash (U+2014), Unicode minus (U+2212), or "to" (A6). */
const RANGE_SEP = `(?:${HWS}*[-\\u2013\\u2014\\u2212]${HWS}*|${HWS}+to${HWS}+)`;

/**
 * Stage-1 maximal lexical tokenizer for AI reply prose (P0-6, A6).
 * Precedence groups shared-unit ranges (10.00–100.00%, 10.00–100.00x) and foreign currency
 * combinations (CAD $10.00, C$10.00, $10.00 CAD, EUR 10.00–100.00, €10.00–100.00) BEFORE
 * splitting individual USD or bare numbers.
 */
const LEX_TEXT_SPAN_RE = new RegExp(
  [
    // 0a. Shared-unit percentage or multiple ranges (e.g. "10.00–100.00%", "10.00–100.00x", "10.00 to 100.00%") -> skip intact
    `(?<![\\w.$€£¥₹₩₽₿])[+-]?${STRICT_NUM}${RANGE_SEP}[+-]?${STRICT_NUM}${HWS}*(?:%|(?:[xX×](?!\\w)))`,
    // 0b. Prefixed non-USD 3-letter ISO currency code + optional "$" / parens / range (e.g. "CAD $10.00", "CAD ($10.00)", "CAD $10.00–$100.00", "EUR 10.00–100.00") -> skip intact
    `\\b${NON_USD_ISO_CODES}${HWS}+${OPT_DOLLAR_NUM}(?:${RANGE_SEP}${OPT_DOLLAR_NUM})?(?:${HWS}*[%xX×](?!\\w))?`,
    // 0c. Compact non-USD dollar prefix (e.g. "C$10.00", "CA$10.00", "A$10.00", "HK$10.00", "(C$10.00)", "C$10.00–$100.00") -> skip intact
    `(?:\\(${HWS}*(?<![A-Za-z])${NON_USD_DOLLAR_PREFIX}${HWS}*${STRICT_NUM}${HWS}*\\)|(?<![A-Za-z])[+-]?${NON_USD_DOLLAR_PREFIX}${HWS}*[+-]?${STRICT_NUM}(?:${RANGE_SEP}(?:${NON_USD_DOLLAR_PREFIX}|\\$)?${HWS}*[+-]?${STRICT_NUM})?)(?:${HWS}*[%xX×](?!\\w))?`,
    // 0d. Trailing non-USD 3-letter ISO currency code after "$"/parens/plain single OR range (e.g. "$10.00 CAD", "($10.00) CAD", "10.00 EUR", "$10.00–$100.00 CAD") -> skip intact
    `(?<![\\w.$€£¥₹₩₽₿])${OPT_DOLLAR_NUM}(?:${RANGE_SEP}${OPT_DOLLAR_NUM})?${HWS}+${NON_USD_ISO_CODES}\\b`,
    // 1. Foreign currency symbols single OR range (e.g. "€10.00", "€10.00–100.00") -> skip intact
    `\\(${HWS}*[€£¥₹₩₽₿]${HWS}*[+-]?${STRICT_NUM}${HWS}*\\)`,
    `[€£¥₹₩₽₿]${HWS}*[+-]?${STRICT_NUM}(?:${RANGE_SEP}(?:[€£¥₹₩₽₿]${HWS}*)?[+-]?${STRICT_NUM})?(?:${HWS}*[%xX×](?!\\w))?`,
    // 2. Parenthesized USD or plain numeric with %/x suffix -> skip intact
    `\\(${HWS}*\\$?${HWS}*[+-]?${STRICT_NUM}${HWS}*[%xX×]${HWS}*\\)`,
    // 3. Alphanumeric dashed codes (SKU-12.00, ID-2026) -> skip intact
    `[A-Za-z][A-Za-z0-9]*-\\d[\\d,.]*`,
    // 4. Multi-dash numeric IDs / ISO dates (2026-12-30, 12-3456789) -> skip intact
    `\\d+(?:-\\d+)+`,
    // 5. Multi-dot versions (1.00.2) -> skip intact
    `\\d+(?:\\.\\d+){2,}`,
    // 6. Scientific notation (1.2e5, 3.4E-2) -> skip intact
    `[+-]?\\d+(?:\\.\\d+)?[eE][+-]?\\d+`,
    // 7. Parenthesized en-US USD (including horizontal spaces inside parens like "($ 10.00)" or "$( 10.00)")
    `\\(${HWS}*\\$${HWS}*${STRICT_NUM}${HWS}*\\)(?:${HWS}*[%xX×](?!\\w))?`,
    `\\$${HWS}*\\(${HWS}*${STRICT_NUM}${HWS}*\\)(?:${HWS}*[%xX×](?!\\w))?`,
    // 8. Malformed comma-grouped USD (e.g. "$1,00") so strictUnmapped catches it instead of partial matching
    `(?:(?<![\\w.$€£¥₹₩₽₿])[+-])?\\$${HWS}*[+-]?\\d+(?:,\\d{1,2}(?!\\d)|,\\d{4,})(?:\\.\\d+)?(?:${HWS}*[%xX×](?!\\w))?`,
    // 9. Signed/unsigned USD: -$10.00, $10.00-, $10, $1,000, $1,000.00%
    `(?:(?<![\\w.$€£¥₹₩₽₿])[+-])?\\$${HWS}*[+-]?${STRICT_NUM}(?:-(?![\\d$€£¥₹₩₽₿]))?(?:${HWS}*[%xX×](?!\\w))?`,
    // 10. Parenthesized plain number: (1,234.56)
    `\\(${HWS}*${STRICT_NUM}${HWS}*\\)(?:${HWS}*[%xX×](?!\\w))?`,
    // 11. Plain number (supports bare ranges like "10.00-100.00" and Unicode whitespace before %/x)
    `(?:(?<![\\w.$€£¥₹₩₽₿-])|(?<=(?:\\.\\d{2}|,\\d{3})-))(?:-?${STRICT_NUM})(?:-(?![\\d$€£¥₹₩₽₿]))?(?:${HWS}*[%xX×](?!\\w))?`,
  ].join("|"),
  "g"
);

const NON_MONETARY_SPAN_RE = new RegExp(
  `^(?:${NON_USD_ISO_CODES}${HWS}+)|(?:${HWS}+${NON_USD_ISO_CODES}$)|(?:(?<![A-Za-z])${NON_USD_DOLLAR_PREFIX})|[€£¥₹₩₽₿]|[%xX×]${HWS}*$|^[A-Za-z]|\\d+-\\d+-\\d+|^\\d{2}-\\d{7}$|\\d+\\.\\d+\\.\\d+|[eE][+-]?\\d+$`
);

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

function rowMatchesCellFingerprint(
  row: readonly string[],
  fingerprint: readonly CellFingerprintEntry[]
): boolean {
  for (const [col, expectedVal] of fingerprint) {
    if ((row[col] ?? "") !== expectedVal) {
      return false;
    }
  }
  return true;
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

    // A5: Verify PER-ROW unscaled (col, raw) fingerprint for every data row (even in mixed columns!)
    const startRow = sessionMap.hasHeaderRow ? 1 : 0;
    for (let r = startRow; r < sessionMap.rowCount; r++) {
      const expectedFp = sessionMap.rowFingerprints[r] ?? [];
      for (const [col, expectedVal] of expectedFp) {
        const actualVal = rows[r]?.[col] ?? "";
        if (actualVal !== expectedVal) {
          conflicts.push({
            code: "ROW_IDENTITY_MISMATCH",
            location: `R${r}C${col}`,
            scaledToken: actualVal,
            candidates: [expectedVal],
            message: `Row ${r} unscaled cell identity mismatch at col ${col} (expected "${expectedVal}", found "${actualVal}"). Refusing positional overwrite.`,
          });
          break;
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

    // Restore every mapped cell strictly by registered coordinates (B2: allowYearLike: true ONLY on registered cells)
    for (const [key, entry] of Object.entries(sessionMap.cells) as Array<[string, SessionCellEntry]>) {
      const currentRaw = rows[entry.row]?.[entry.col] ?? "";
      const expectedScaledCents = BigInt(entry.scaledCents);
      const parsedCurrent = parseEnUsMoney(currentRaw, { allowYearLike: true });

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

    // Completeness check: catch any non-protected monetary cell missing from sessionMap.cells (P0-4).
    // B2: Keep allowYearLike: false here so real unscaled years (e.g. Year | 2000 or 2026) in the same
    // column as scaled integers are NEVER falsely flagged as unmapped money!
    for (let r = startRow; r < rows.length; r++) {
      if (protectedRowSet.has(r)) continue;
      for (let c = 0; c < (rows[r]?.length ?? 0); c++) {
        if (protectedColSet.has(c)) continue;
        const key = cellKey(r, c);
        if (Object.prototype.hasOwnProperty.call(sessionMap.cells, key)) continue;
        const raw = rows[r]![c]!;
        if (parseEnUsMoney(raw, { allowYearLike: false }) !== null) {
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
    // Value-based structured table restoration with:
    // 1) A5: Dual-identity protected row guard (missing, edited, or ambiguous protected row ABORTS entire write!)
    // 2) B2: Year-like value collision guard (never overwrite real unscaled year 2000 when a scaled cell also became 2000!)
    const startRow = sessionMap.hasHeaderRow ? 1 : 0;

    const matchedProtectedRows = new Set<number>();
    for (const pr of sessionMap.protectedRows) {
      const exactMatches: number[] = [];
      for (let r = startRow; r < rows.length; r++) {
        if (rowMatchesCellFingerprint(rows[r]!, pr.fingerprint)) {
          exactMatches.push(r);
        }
      }
      if (exactMatches.length === 0) {
        conflicts.push({
          code: "PROTECTED_ROW_IDENTITY_MISMATCH",
          location: `protectedRow:${pr.row}`,
          scaledToken: pr.label,
          message: `Recorded protected row "${pr.label}" (original row ${pr.row}) could not be uniquely matched (missing or metadata edited). Refusing to downgrade protected row to writable.`,
        });
        continue;
      }
      if (exactMatches.length > 1) {
        conflicts.push({
          code: "PROTECTED_ROW_IDENTITY_MISMATCH",
          location: `protectedRow:${pr.row}`,
          scaledToken: pr.label,
          message: `Recorded protected row "${pr.label}" matched multiple rows (${exactMatches.join(", ")}). Refusing ambiguous value restore.`,
        });
        continue;
      }
      const matchedIdx = exactMatches[0]!;
      if (matchedProtectedRows.has(matchedIdx)) {
        conflicts.push({
          code: "PROTECTED_ROW_IDENTITY_MISMATCH",
          location: `R${matchedIdx}`,
          scaledToken: pr.label,
          message: `Multiple protected row records matched row ${matchedIdx}. Refusing ambiguous value restore.`,
        });
        continue;
      }
      matchedProtectedRows.add(matchedIdx);
    }

    // Also guard against any non-matched row sharing a protected row's label (e.g. duplicate label collision)
    const protectedLabels = new Set(
      sessionMap.protectedRows.map((pr) => pr.label.trim()).filter((l) => l.length > 0)
    );
    if (conflicts.length === 0 && protectedLabels.size > 0) {
      for (let r = startRow; r < rows.length; r++) {
        if (matchedProtectedRows.has(r)) continue;
        const lbl = (rows[r]?.[sessionMap.labelColumn] ?? "").trim();
        if (lbl.length > 0 && protectedLabels.has(lbl)) {
          conflicts.push({
            code: "PROTECTED_ROW_IDENTITY_MISMATCH",
            location: `R${r}`,
            scaledToken: lbl,
            message: `Row ${r} shares label "${lbl}" with a protected row but does not match its fingerprint. Refusing value restore.`,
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

    // B2: Collect bare 4-digit year values that existed UNSCALED in non-protected columns of the original table
    const unscaledYearValues = new Set<string>();
    for (let r = startRow; r < sessionMap.rowCount; r++) {
      if (protectedRowSet.has(r)) continue;
      for (const [col, val] of sessionMap.rowFingerprints[r] ?? []) {
        if (protectedColSet.has(col)) continue;
        const trimmed = val.trim();
        if (YEAR_LIKE_BARE_RE.test(trimmed)) {
          unscaledYearValues.add(trimmed);
        }
      }
    }

    for (let r = startRow; r < rows.length; r++) {
      if (matchedProtectedRows.has(r)) {
        continue;
      }

      for (let c = 0; c < (rows[r]?.length ?? 0); c++) {
        if (protectedColSet.has(c)) continue;
        const raw = rows[r]![c]!;
        const trimmed = raw.trim();

        let parsed = parseEnUsMoney(raw, { allowYearLike: false });
        if (!parsed && YEAR_LIKE_BARE_RE.test(trimmed)) {
          // B2: Only treat a bare 4-digit year-like integer as scaled money if valueIndex actually contains it
          // AND no unscaled year with the same display value existed in the table (otherwise VALUE_COLLISION!).
          const yearAsMoney = parseEnUsMoney(raw, { allowYearLike: true });
          const yearMatches = yearAsMoney ? sessionMap.valueIndex[yearAsMoney.cents.toString()] : undefined;
          if (!yearMatches || yearMatches.length === 0) {
            // Genuine unscaled year (e.g. "2026") -> leave untouched!
            continue;
          }
          if (unscaledYearValues.has(trimmed)) {
            conflicts.push({
              code: "VALUE_COLLISION",
              location: `R${r}C${c}`,
              scaledToken: raw,
              candidates: [...yearMatches.map((m) => m.originalRaw), raw],
              message: `Ambiguous collision at (${r}, ${c}): "${raw}" matches both a scaled monetary value and an unscaled year in this table. Refusing silent overwrite.`,
            });
            continue;
          }
          parsed = yearAsMoney;
        }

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

    // Stage 2: skip non-monetary spans (non-USD ISO codes, foreign symbols, %, x multiples, dates, EINs, versions, SKUs, scientific notation)
    if (NON_MONETARY_SPAN_RE.test(token)) {
      continue;
    }

    const hasDollar = token.includes("$");
    // For plain numbers without "$", only treat as monetary prose if formatted with commas or .xx decimals
    if (!hasDollar && !token.includes(",") && !/\.\d{2}/.test(token)) {
      continue;
    }

    const parsed = parseEnUsMoney(token, { allowYearLike: hasDollar });
    if (!parsed) {
      if (hasDollar) {
        unmappedTokens.push({ token, location: `char:${start}` });
        if (options.strictUnmapped) {
          conflicts.push({
            code: "UNMAPPED_VALUE",
            location: `char:${start}`,
            scaledToken: token,
            message: `Monetary-like token "${token}" at offset ${start} could not be parsed as a valid en-US amount.`,
          });
        }
      }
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
    const replacement = options.preserveTextStyle
      ? formatEnUsMoney(origCents, parsed.format)
      : entry.originalRaw;
    replacements.push({ start, end, replacement });
  }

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
