import type { FormattedTable, TableInput } from "./types.js";

export const MAX_TABLE_CELLS = 100_000;

/**
 * RFC 4180 compliant delimiter-separated parser supporting quoted fields,
 * escaped quotes (""), CRLF/LF line endings, embedded commas/newlines,
 * and final-line quoted empty cells ("").
 */
export function parseDelimited(text: string, delimiter: "," | "\t"): string[][] {
  if (text.length === 0) {
    return [];
  }

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldHasChars = false;
  let rowHasField = false;
  let i = 0;

  // Strip UTF-8 BOM if present
  if (text.charCodeAt(0) === 0xfeff) {
    i = 1;
  }

  while (i < text.length) {
    const ch = text[i]!;

    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < text.length && text[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        field += ch;
        i += 1;
      }
      continue;
    }

    if (ch === '"' && !fieldHasChars) {
      inQuotes = true;
      fieldHasChars = true;
      rowHasField = true;
      i += 1;
      continue;
    }

    if (ch === delimiter) {
      row.push(field);
      field = "";
      fieldHasChars = false;
      rowHasField = true;
      i += 1;
      continue;
    }

    if (ch === "\r" || ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      fieldHasChars = false;
      rowHasField = false;
      if (ch === "\r" && i + 1 < text.length && text[i + 1] === "\n") {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    field += ch;
    fieldHasChars = true;
    rowHasField = true;
    i += 1;
  }

  if (inQuotes) {
    throw new Error(`Malformed ${delimiter === "," ? "CSV" : "TSV"}: unterminated quoted field`);
  }

  // Push trailing row whenever any field started (including quoted empty "") or delimiter was seen
  if (rowHasField || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

export function parseCsv(csv: string): string[][] {
  return parseDelimited(csv, ",");
}

export function parseTsv(tsv: string): string[][] {
  return parseDelimited(tsv, "\t");
}

function escapeDelimitedField(
  value: string,
  delimiter: "," | "\t",
  forceQuoteEmpty: boolean
): string {
  if (value.length === 0 && forceQuoteEmpty) {
    return '""';
  }
  const needsQuote =
    value.includes(delimiter) ||
    value.includes('"') ||
    value.includes("\n") ||
    value.includes("\r");
  if (!needsQuote) {
    return value;
  }
  return `"${value.replace(/"/g, '""')}"`;
}

export function formatDelimited(rows: readonly (readonly string[])[], delimiter: "," | "\t"): string {
  return rows
    .map((row) => {
      const singleEmptyCol = row.length === 1 && row[0] === "";
      return row
        .map((cell) => escapeDelimitedField(cell, delimiter, singleEmptyCol))
        .join(delimiter);
    })
    .join("\n");
}

export function formatCsv(rows: readonly (readonly string[])[]): string {
  return formatDelimited(rows, ",");
}

export function formatTsv(rows: readonly (readonly string[])[]): string {
  return formatDelimited(rows, "\t");
}

const INVALID_TABLE_INPUT_MSG =
  "Invalid table input: expected rows array, CSV string, or { rows | csv | tsv } object";

export function normalizeTableInput(input: TableInput): string[][] {
  let rawRows: string[][];
  if (typeof input === "string") {
    rawRows = parseCsv(input);
  } else if (Array.isArray(input)) {
    if (!input.every((r) => Array.isArray(r))) {
      throw new TypeError(INVALID_TABLE_INPUT_MSG);
    }
    rawRows = input.map((r) => r.map((c) => String(c)));
  } else if (typeof input === "object" && input !== null) {
    if ("rows" in input && Array.isArray(input.rows) && input.rows.every((r) => Array.isArray(r))) {
      rawRows = input.rows.map((r) => r.map((c) => String(c)));
    } else if ("csv" in input && typeof input.csv === "string") {
      rawRows = parseCsv(input.csv);
    } else if ("tsv" in input && typeof input.tsv === "string") {
      rawRows = parseTsv(input.tsv);
    } else {
      throw new TypeError(INVALID_TABLE_INPUT_MSG);
    }
  } else {
    throw new TypeError(INVALID_TABLE_INPUT_MSG);
  }

  if (rawRows.length === 0) {
    return [];
  }

  const maxCols = rawRows.reduce((max, r) => Math.max(max, r.length), 0);
  if (rawRows.length * maxCols > MAX_TABLE_CELLS) {
    throw new Error(
      `GRID_LIMIT_EXCEEDED: Normalized table (${rawRows.length}x${maxCols} = ${
        rawRows.length * maxCols
      } cells) exceeds maximum budget of ${MAX_TABLE_CELLS} cells`
    );
  }
  return rawRows.map((r) => {
    if (r.length === maxCols) {
      return [...r];
    }
    return [...r, ...Array<string>(maxCols - r.length).fill("")];
  });
}

export function buildFormattedTable(rows: string[][]): FormattedTable {
  const cloned = rows.map((r) => [...r]);
  return {
    rows: cloned,
    csv: formatCsv(cloned),
    tsv: formatTsv(cloned),
  };
}
