import type { FormattedTable, TableInput } from "./types.js";

/**
 * RFC 4180 compliant delimiter-separated parser supporting quoted fields,
 * escaped quotes (""), CRLF/LF line endings, and embedded commas/newlines.
 */
export function parseDelimited(text: string, delimiter: "," | "\t"): string[][] {
  if (text.length === 0) {
    return [];
  }

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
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

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      i += 1;
      continue;
    }

    if (ch === delimiter) {
      row.push(field);
      field = "";
      i += 1;
      continue;
    }

    if (ch === "\r" || ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      if (ch === "\r" && i + 1 < text.length && text[i + 1] === "\n") {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    field += ch;
    i += 1;
  }

  if (inQuotes) {
    throw new Error(`Malformed ${delimiter === "," ? "CSV" : "TSV"}: unterminated quoted field`);
  }

  // Push trailing row only if there is remaining content or trailing delimiter
  if (field.length > 0 || row.length > 0) {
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

function escapeDelimitedField(value: string, delimiter: "," | "\t"): string {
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
    .map((row) => row.map((cell) => escapeDelimitedField(cell, delimiter)).join(delimiter))
    .join("\n");
}

export function formatCsv(rows: readonly (readonly string[])[]): string {
  return formatDelimited(rows, ",");
}

export function formatTsv(rows: readonly (readonly string[])[]): string {
  return formatDelimited(rows, "\t");
}

export function normalizeTableInput(input: TableInput): string[][] {
  let rawRows: string[][];
  if (Array.isArray(input)) {
    rawRows = input.map((r) => r.map((c) => String(c)));
  } else if ("rows" in input) {
    rawRows = input.rows.map((r) => r.map((c) => String(c)));
  } else if ("csv" in input) {
    rawRows = parseCsv(input.csv);
  } else if ("tsv" in input) {
    rawRows = parseTsv(input.tsv);
  } else {
    throw new Error("Invalid table input: expected rows, csv, or tsv");
  }

  if (rawRows.length === 0) {
    return [];
  }

  const maxCols = rawRows.reduce((max, r) => Math.max(max, r.length), 0);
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
