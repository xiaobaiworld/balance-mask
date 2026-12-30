# balance-mask

Zero-dependency TypeScript core library and local `stdio` MCP server for privacy-preserving scaling of `en-US` financial tables with exact `0.00` balance reconciliation.

Try the free browser-based version with no upload required at **[mask.shellnav.com](https://mask.shellnav.com)**.

## Why

When you paste a P&L, balance sheet, or budget into an LLM, naive rounding breaks accounting identities (`$0.01`–`$0.05` subtotal drift), while naive regex replacement corrupts margins (`%`), multiples (`2.5x`), dates (`2026-Q4`), and IDs (`EIN`).

`balance-mask` scales monetary cells locally using a cryptographically random factor (`crypto.getRandomValues`) and exact `BigInt` Largest Remainder reconciliation so every declared sum, difference, and ratio holds with `0.00` error.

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

Every subtotal, net difference, and percentage ratio remains intact; no real dollar amounts leave your machine.

## Properties

- **Single locale (`en-US`)**: Supports `$1,234.56`, accounting parentheses `($1,234.56)`, leading minus `-$1,234.56`, and trailing minus `1,234.56-`.
- **Exact `BigInt` arithmetic**: No floating-point precision loss from `$0.03` to `$999,999,999.99+`.
- **Cryptographic randomness**: Draws a fresh factor per run via `crypto.getRandomValues` (fails closed if CSPRNG is unavailable).
- **Automatic cell protection**: Preserves `%`, `x` multiples, dates/quarters, EIN/SKU/ID codes, empty cells, `N/A`, `—`, and mixed-text notes.
- **Fail-closed restoration guard**: Refuses silent overwrites and returns explicit conflicts if two distinct original values collide to the same scaled value or if required `sessionMap` fields are missing.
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
  ["COGS", "$312,345.67"],
  ["Operating Expenses", "$432,654.33"],
  ["Total Expenses", "$745,000.00"],
  ["Net Operating Income", "$255,000.00"],
  ["Operating Margin", "25.50%"],
];

const equations: BalanceEquation[] = [
  { id: "total-revenue", type: "sum", target: "Total Revenue", terms: ["Product Revenue", "Services Revenue", "Licensing Revenue"] },
  { id: "total-expenses", type: "sum", target: "Total Expenses", terms: ["COGS", "Operating Expenses"] },
  { id: "net-operating-income", type: "diff", target: "Net Operating Income", minuend: "Total Revenue", subtrahend: "Total Expenses" },
  { id: "operating-margin", type: "ratio", target: "Operating Margin", numerator: "Net Operating Income", denominator: "Total Revenue" },
];

// 1. Mask locally with 0.00 residual reconciliation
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

`balance-mask` ships a local-only `stdio` MCP server (`balance-mask-mcp`) with **0 network calls** and 3 tools:

- `scale_financial_table`
- `verify_balance`
- `restore_table`

Add to your MCP client configuration (Claude Desktop, Cursor, Windsurf, or any stdio MCP host):

```json
{
  "mcpServers": {
    "balance-mask": {
      "command": "npx",
      "args": ["-y", "balance-mask-mcp"]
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
