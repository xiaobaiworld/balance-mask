# balance-mask

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-xiaobaiworld-balance-mask-48a2117c/badge.svg)](https://www.tensorblock.co/mcp/servers/github-xiaobaiworld-balance-mask-48a2117c)

Zero-dependency TypeScript core library and local `stdio` MCP server for privacy-preserving scaling of `en-US` financial tables with exact bounded `0.00` balance reconciliation.

Try the free browser-based version with no upload required at **[mask.shellnav.com](https://mask.shellnav.com)**.

## Why

When you paste a P&L, balance sheet, or budget into an LLM, naive rounding breaks accounting identities (`$0.01`–`$0.05` subtotal drift), while naive regex replacement corrupts margins (`%`), multiples (`2.5x`), dates (`2026-Q4`), and IDs (`EIN`).

`balance-mask` scales monetary cells locally using a cryptographically random factor (`crypto.getRandomValues`) and an exact `BigInt` bounded integer reconciler (`[floor, ceil]` per cell) so declared linear equations hold with `0.00` error without flipping signs or mutating zeros.

## Before / After Example (`en-US`)

| Line Item | Before (Original) | After (Masked, random factor `1.473829`) | Balance Check |
| --- | ---: | ---: | :---: |
| Product Revenue | `$420,123.45` | `$619,190.12` | — |
| Services Revenue | `$198,456.78` | `$292,491.36` | — |
| Licensing Revenue | `$381,419.77` | `$562,147.52` | — |
| **Total Revenue** | **`$1,000,000.00`** | **`$1,473,829.00`** | `0.00` error |
| Cost of Goods Sold | `$312,345.67` | `$460,344.11` | — |
| Operating Expenses | `$432,654.33` | `$637,658.50` | — |
| **Total Expenses** | **`$745,000.00`** | **`$1,098,002.61`** | `0.00` error |
| **Net Operating Income** | **`$255,000.00`** | **`$375,826.39`** | `0.00` error |
| **Operating Margin** | **`25.50%`** | **`25.50%`** | `0.00` error |
| Valuation Multiple | `4.2x` | `4.2x` | protected |
| Filing Period | `2026-Q4` | `2026-Q4` | protected |
| Entity EIN | `12-3456789` | `12-3456789` | protected |

## Properties & Honest Boundaries

- **Single locale (`en-US`)**: Supports `$1,234.56`, accounting parentheses `($1,234.56)`, leading minus `-$1,234.56`, and trailing minus `1,234.56-`. Non-USD currencies (`€`, `£`, `¥`) are left untouched.
- **Exact `BigInt` bounded reconciliation**: Solves multi-level accounting trees, 2D row+column cross-tabs, and overlapping shared-variable linear equations strictly within `[floor(v*k), ceil(v*k)]` per cell — guaranteeing `0` sign flips, `0` zero-to-nonzero mutations, and `< 1` unit deviation per cell.
- **Fail-closed infeasibility**: If a constraint system has no feasible bounded integer solution (for example, when a non-zero protected row is fixed inside a scaled total, or an over-constrained fixed factor causes a ratio drift on tiny denominators), `balance-mask` explicitly reports `passed: false`, records failure warnings, and suppresses `privacyNote` rather than forging a fake pass.
- **Cryptographic randomness**: Draws a fresh factor per run via `crypto.getRandomValues` (fails closed if CSPRNG is unavailable). Proportional scaling obfuscates absolute magnitudes while preserving ratios; it is not formal k-anonymity or encryption, and very small amounts (such as `$0.01`) can round to their original value under certain factors (surfaced via `ROUNDING_UNCHANGED_CELLS`).
- **Automatic cell protection & privacy residual scanning**: Preserves `%`, `x` multiples, dates/quarters, EIN/SKU/ID codes (including period-qualified ID headers like `SKU Q4` or `2026 Account ID`), empty cells, `N/A`, `—`, scientific notation, and mixed-text notes. Scans skipped header rows and label columns for embedded currency amounts (`UNMASKED_HEADER_AMOUNT`, `UNMASKED_LABEL_AMOUNT`) alongside `COLUMN_CURRENCY_CONFLICT`, `UNMASKED_MIXED_TEXT`, `UNMASKED_SCIENTIFIC_NOTATION`, and `NO_CELLS_SCALED`.
- **Fail-closed restoration guard**: Verifies mathematical factor-to-cell rounding bounds, full bidirectional consistency of `sessionMap` (`cells` ↔ `valueIndex` ↔ `collisions`), header & full non-scaled row fingerprints, and stable `protectedRows` identity; aborts without writing on collisions, swapped rows, tampered cells, or inconsistent maps.
- **Zero runtime dependencies & zero network calls**: Pure TypeScript core (browser and Node.js compatible) + local `stdio` MCP server.

## Node / TypeScript Usage

```bash
npm install balance-mask
```

```ts
import {
  scaleFinancialTable,
  verifyBalance,
  restoreTable,
  type BalanceEquation,
} from "balance-mask";

const rows = [
  ["Line Item", "Q4 2026"],
  ["Product Revenue", "$420,123.45"],
  ["Services Revenue", "$198,456.78"],
  ["Licensing Revenue", "$381,419.77"],
  ["Total Revenue", "$1,000,000.00"],
  ["Cost of Goods Sold", "$312,345.67"],
  ["Operating Expenses", "$432,654.33"],
  ["Total Expenses", "$745,000.00"],
  ["Net Operating Income", "$255,000.00"],
  ["Operating Margin", "25.50%"],
];

const equations: BalanceEquation[] = [
  { id: "total-revenue", type: "sum", target: "Total Revenue", terms: ["Product Revenue", "Services Revenue", "Licensing Revenue"] },
  { id: "total-expenses", type: "sum", target: "Total Expenses", terms: ["Cost of Goods Sold", "Operating Expenses"] },
  { id: "net-operating-income", type: "diff", target: "Net Operating Income", minuend: "Total Revenue", subtrahend: "Total Expenses" },
  { id: "operating-margin", type: "ratio", target: "Operating Margin", numerator: "Net Operating Income", denominator: "Total Revenue" },
];

// 1. Mask locally with bounded 0.00 residual reconciliation
const masked = scaleFinancialTable({ rows }, { equations });
console.log(masked.auditReport.passed); // true
console.log(masked.auditReport.summary.maxAbsoluteError); // "0.00"

// 2. Independently verify any table (rows, CSV, or TSV)
const check = verifyBalance({ csv: masked.scaledTable.csv }, equations);
console.log(check.passed); // true

// 3. Restore either the scaled table or an AI reply referencing scaled figures
const restored = restoreTable(
  `Net Operating Income reached ${masked.scaledTable.rows[8][1]} on Total Revenue of ${masked.scaledTable.rows[4][1]}.`,
  masked.sessionMap
);
console.log(restored.passed); // true
console.log(restored.restoredText);
// "Net Operating Income reached $255,000.00 on Total Revenue of $1,000,000.00."
```

## Local `stdio` MCP Server

`balance-mask` ships a local-only `stdio` MCP server binary (`balance-mask-mcp`) with **0 network calls** and 3 tools:

- `scale_financial_table` — masks a local `.csv`/`.tsv` file (`filePath`, requires `BALANCE_MASK_ALLOWED_DIR`) or inline table under strict privacy checks by default, stores `sessionMap` privately in local process memory, and returns **only** the masked table, sanitized audit report (with original values stripped), and an opaque `sessionId`. Cells explicitly excluded via `protectedRows` or `protectedColumns` are left unmasked as requested by the caller. If balance or privacy checks fail, table output and `sessionId` are withheld (`isError: true`) and only allowlisted error codes, counts, and row/column indices are returned.
- `verify_balance` — verifies declared `sum`, `diff`, and `ratio` equations on any table.
- `restore_table` — restores masked tables or AI prose locally using `sessionId`.

### Trust, Data Boundary & Resource Limits

- **Raw inputs**: Do not paste confidential tables directly into a cloud LLM chat prompt as inline tool arguments — the cloud model sees the prompt before the local MCP tool runs. Configure `BALANCE_MASK_ALLOWED_DIR` and pass `filePath` so the local server reads the `.csv`/`.tsv` file directly from disk via a single opened file descriptor.
- **`restore_table` output boundary**: `restore_table` returns **real restored figures** to the calling MCP host. If your MCP host automatically feeds `restore_table` tool outputs back into a cloud LLM conversation, the cloud provider will see those restored numbers. Run restoration from a trusted local host script/CLI (or local-only workflow) rather than feeding restored values back to a remote model.
- **Resource & session limits**: `filePath` reads are capped at `10 MiB`; inline inputs at `2 MiB`; normalized grids at `100,000` cells; complete encoded JSON-RPC responses (including both `content` and `structuredContent`) at `4 MiB` verified before committing a session (use `outputFormat: "csv"` or `"rows"` for compact payloads); local in-memory sessions are bounded to `256` entries and `16 MiB` cumulative estimated heap with **lazy** 30-minute TTL eviction on access/insert (not a background memory-zeroization timer).

### MCP Client Configuration

Using a local installation (`npm install balance-mask`) with an explicit allowed export directory:

```json
{
  "mcpServers": {
    "balance-mask": {
      "command": "./node_modules/.bin/balance-mask-mcp",
      "env": {
        "BALANCE_MASK_ALLOWED_DIR": "/path/to/your/financial-exports"
      }
    }
  }
}
```

Or via `npx` targeting the published `balance-mask` package and its `balance-mask-mcp` binary:

```json
{
  "mcpServers": {
    "balance-mask": {
      "command": "npx",
      "args": ["-y", "--package=balance-mask", "balance-mask-mcp"],
      "env": {
        "BALANCE_MASK_ALLOWED_DIR": "/path/to/your/financial-exports"
      }
    }
  }
}
```

## Audit Report JSON Schema

Audit reports conform to JSON Schema Draft 2020-12:

- [`schemas/balance-mask-audit.schema.json`](./schemas/balance-mask-audit.schema.json)

## Online Tool

Need a visual spreadsheet masking workflow in the browser? Use **[mask.shellnav.com](https://mask.shellnav.com)** (runs locally in your browser).

## License

MIT © [xiaobaiworld](https://github.com/xiaobaiworld)
