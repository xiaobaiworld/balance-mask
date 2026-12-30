# balance-mask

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
| Cost of Goods Sold | `$312,345.67` | `$460,344.10` | — |
| Operating Expenses | `$432,654.33` | `$637,658.50` | — |
| **Total Expenses** | **`$745,000.00`** | **`$1,098,002.60`** | `0.00` error |
| **Net Operating Income** | **`$255,000.00`** | **`$375,826.40`** | `0.00` error |
| **Operating Margin** | **`25.50%`** | **`25.50%`** | `0.00` error |
| Valuation Multiple | `4.2x` | `4.2x` | protected |
| Filing Period | `2026-Q4` | `2026-Q4` | protected |
| Entity EIN | `12-3456789` | `12-3456789` | protected |

## Properties & Honest Boundaries

- **Single locale (`en-US`)**: Supports `$1,234.56`, accounting parentheses `($1,234.56)`, leading minus `-$1,234.56`, and trailing minus `1,234.56-`. Non-USD currencies (`€`, `£`, `¥`) are left untouched.
- **Exact `BigInt` bounded reconciliation**: Solves multi-level accounting trees, 2D row+column cross-tabs, and overlapping shared-variable linear equations strictly within `[floor(v*k), ceil(v*k)]` per cell — guaranteeing `0` sign flips, `0` zero-to-nonzero mutations, and `< 1` unit deviation per cell.
- **Fail-closed infeasibility**: If a constraint system has no feasible bounded integer solution (for example, when a non-zero protected row is fixed inside a scaled total, or an over-constrained fixed factor violates a ratio on very small denominators), `balance-mask` explicitly reports `passed: false` with diagnostic warnings and suppresses `privacyNote` rather than forging a fake pass.
- **Cryptographic randomness**: Draws a fresh factor per run via `crypto.getRandomValues` (fails closed if CSPRNG is unavailable). Proportional scaling obfuscates absolute magnitudes while preserving ratios; it is not formal k-anonymity or encryption.
- **Automatic cell protection & conflict warnings**: Preserves `%`, `x` multiples, dates/quarters, EIN/SKU/ID codes (including period-qualified ID headers like `SKU Q4` or `2026 Account ID`), empty cells, `N/A`, `—`, scientific notation, and mixed-text notes. Flags header-vs-`$` conflicts (`COLUMN_CURRENCY_CONFLICT`), unmasked prose/scientific numbers, and zero-cell scaling (`NO_CELLS_SCALED`).
- **Fail-closed restoration guard**: Verifies full bidirectional consistency of `sessionMap` (`cells` ↔ `valueIndex` ↔ `collisions`), header & row-label identity, and `protectedRows`; aborts without writing on collisions, reordered rows, tampered cells, or corrupted maps.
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

- `scale_financial_table` — masks a local `.csv`/`.tsv` file (`filePath`, recommended) or inline table, stores the reversible `sessionMap` privately in local process memory, and returns **only** the masked table, sanitized audit report (with original figures stripped), and an opaque `sessionId`.
- `verify_balance` — verifies declared `sum`, `diff`, and `ratio` equations on any table.
- `restore_table` — restores masked tables or AI prose locally using `sessionId`.

### Trust & Data Boundary

- **Do not paste raw confidential tables directly into a cloud LLM chat prompt**: if a cloud model constructs inline `rows`/`csv`/`tsv` tool arguments from chat text, the cloud provider has already seen the raw figures before the local MCP tool runs.
- **Recommended workflow**: Pass a local `filePath` (`.csv` or `.tsv`, optionally restricted via `BALANCE_MASK_ALLOWED_DIR`) to `scale_financial_table` so the MCP server reads raw figures directly from local disk and only exposes masked values + an opaque `sessionId` to the model. Alternatively, mask locally via the Node API or **[mask.shellnav.com](https://mask.shellnav.com)** before pasting into chat.

### MCP Client Configuration

Using a local installation (`npm install balance-mask`):

```json
{
  "mcpServers": {
    "balance-mask": {
      "command": "./node_modules/.bin/balance-mask-mcp"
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
      "args": ["-y", "--package=balance-mask", "balance-mask-mcp"]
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
