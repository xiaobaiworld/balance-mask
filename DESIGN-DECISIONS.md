# Design Decisions (`balance-mask`)

This document records the core architectural, mathematical, and safety decisions made during Wave 1 of `balance-mask` (`en-US`, MIT, zero runtime dependencies), including alternatives evaluated and explicit reopen triggers.

---

## DD-001: Pure `BigInt` Rational Arithmetic Instead of IEEE-754 `number`

- **Date**: 2026-12-30
- **Status**: Accepted & Verified
- **Problem**: Scaling large monetary values (e.g., `$999,999,999.99`, which is `99,999,999,999` cents) by a multi-digit factor exceeds `Number.MAX_SAFE_INTEGER` (`9.007e15`) during intermediate multiplication and introduces binary floating-point drift during remainder comparison.
- **Options Considered**:
  1. Native IEEE-754 `number` with `Math.round`.
  2. External arbitrary-precision library (`decimal.js` / `big.js`).
  3. Pure `BigInt` cents with exact rational factor `numerator / 1_000_000n` (6 decimal places).
- **Decision**: **Option 3 (Pure `BigInt` cents + exact rational factor)**.
- **Rationale**: Zero runtime dependencies, zero floating-point rounding drift across arbitrary dollar magnitudes, exact tie-free residual comparison in Largest Remainder allocation, and exact lossless JSON serialization (`factorNumerator` / `factorDenominator` as decimal strings).
- **Rejected Options**:
  - Option 1 fails precision bounds near `$100M+` and produces unstable remainder ordering.
  - Option 2 violates the zero-runtime-dependency micro-package goal and increases bundle size for browser extensions.
- **Reopen Trigger**: Only if a future requirement demands sub-cent precision (e.g., 4-decimal FX rates or unit prices in core scaling).

---

## DD-002: CSPRNG Factor Bounds (`[0.35, 2.85]` Excluding `[0.90, 1.10]`)

- **Date**: 2026-12-30
- **Status**: Accepted & Verified
- **Problem**: A random scaling factor too close to `1.0` leaks approximate real values; a factor too close to `0` collapses small amounts (such as `$0.03`) to `$0.00` and causes value collisions; a predictable PRNG (`Math.random`) leaks the factor.
- **Options Considered**:
  1. `Math.random()` in `[0.1, 10.0]`.
  2. `node:crypto` `randomBytes` only (Node-locked).
  3. Web Crypto `globalThis.crypto.getRandomValues` (53 bits of entropy), default range `[0.35, 2.85]` excluding `[0.90, 1.10]`, fail-closed when CSPRNG is absent, with test-only `randomUnit` injection.
- **Decision**: **Option 3**.
- **Rationale**: `globalThis.crypto.getRandomValues` works natively in both Node.js (`>=20`) and browsers/Chrome Extensions without `node:*` imports in `src/core/`. A lower bound of `0.35` guarantees `$0.03 * 0.35 = $0.0105 -> $0.01` (preventing small amounts from collapsing to zero under default settings), while excluding `[0.90, 1.10]` ensures meaningful obfuscation on every run.
- **Rejected Options**:
  - Option 1 is cryptographically predictable and collapses tiny amounts below `0.17`.
  - Option 2 breaks browser-extension portability without bundlers/polyfills.
- **Reopen Trigger**: If callers need custom obfuscation ranges (already overridable via `minFactor`, `maxFactor`, `excludeNearOne`).

---

## DD-003: Top-Down Hierarchical Largest Remainder + 2D Cross-Tab Transfer

- **Date**: 2026-12-30
- **Status**: Accepted & Verified
- **Problem**: Naive per-cell rounding creates `$0.01`–`$0.05` subtotal drift; bottom-up recomputation of totals from rounded leaves breaks top-level ratio preservation and creates compounding drift on multi-level trees (`Details -> Total Revenue / Total Expenses -> Net Operating Income -> Operating Margin %`).
- **Options Considered**:
  1. Bottom-up: scale leaves, recompute totals by summing scaled leaves.
  2. Plug-the-last-item: dump all rounding residual into the last line item.
  3. Top-down topological Largest Remainder (Hamilton allocation) over the equation DAG, plus minimal-cost 1-unit transfers when both row and column equations exist (2D cross-tab), with zero-original protection and non-collapse preference.
- **Decision**: **Option 3**.
- **Rationale**: Top-down allocation anchors the highest-level totals (`Net Operating Income`, `Total Revenue`) to within `±$0.005` of exact scaled values (keeping `Operating Margin %` accurate to `0.00` error), then distributes `±$0.01` adjustments only to the terms whose exact fractional residuals most strongly favored that direction, never mutating `$0.00` cells when nonzero terms exist.
- **Rejected Options**:
  - Option 1 accumulates leaf rounding bias into subtotals and distorts grand totals/margins.
  - Option 2 creates a visible distortion on a single line item and breaks if the last item is `$0.00`.
- **Reopen Trigger**: If arbitrary general linear systems with weights other than `±1` or overlapping non-tree DAG constraints are required in a future wave.

---

## DD-004: Strict Single-Locale (`en-US`) Parser & Two-Layer Cell Protection

- **Date**: 2026-12-30
- **Status**: Accepted & Verified
- **Problem**: Multi-locale parsers (`1.234,56` vs `1,234.56`) introduce ambiguity between decimal separators and thousands separators; naive regexes corrupt percentages, multiples, dates/quarters, EINs, SKUs, years, and mixed prose cells.
- **Options Considered**:
  1. Heuristic multi-locale number detector.
  2. Strict `en-US` anchored parser + two-layer protection (metadata column header classifier that explicitly preserves period value headers like `Q1 2026`/`FY2026`, combined with cell-level classification for `%`, `x`, dates, EIN/dashed IDs, leading-zero codes, 4-digit years, sentinels, non-USD symbols, and mixed text).
- **Decision**: **Option 2**.
- **Rationale**: Matches Wave 1 scope ("single en-US locale, minimal surface"), fails closed on non-USD currencies (`€`, `£`, `¥`) and mixed text (e.g., `"See note 4 ($1,200 deferred)"`), and prevents false-positive protection of monetary period columns such as `Q4 2026` or `FY2026`.
- **Reopen Trigger**: Future explicit multi-locale roadmap wave (out of scope for Wave 1).

---

## DD-005: Mixed Decimal Precision Promotion Within Connected Equations

- **Date**: 2026-12-30
- **Status**: Accepted & Verified
- **Problem**: If an equation mixes whole-dollar cells (`$1,200`) and cent-precision cells (`$345.67`), rounding `$1,200` to whole dollars after scaling prevents exact `0.00` reconciliation.
- **Options Considered**:
  1. Always force 2 decimal places on every cell in the table.
  2. Keep 0-decimal formatting on all whole-dollar cells even if it leaves up to `$0.50` error.
  3. Reconcile pure whole-dollar equation components in whole-dollar units (`100n` cents), and promote mixed `0`/`2`-decimal connected equations to 2 decimal places (`1n` cent).
- **Decision**: **Option 3**.
- **Rationale**: Preserves whole-dollar styling on pure whole-dollar statements while guaranteeing strict `0.00` balance when cents are present.
- **Reopen Trigger**: If callers require an option to forbid decimal promotion and reject mixed-precision equations instead.

---

## DD-006: Fail-Closed Restoration Guard (No Silent Overwrite, No Fake Green Checks)

- **Date**: 2026-12-30
- **Status**: Accepted & Verified
- **Problem**: When two distinct original amounts scale to the same displayed amount (collision), or when `sessionMap` is incomplete, or when AI prose contains unmapped dollar amounts, silently picking the first match or guessing via inverse division corrupts financial outputs while returning a misleading success flag.
- **Options Considered**:
  1. Best-effort restoration: pick the first candidate on collision and fall back to dividing by `factor` on unmapped numbers.
  2. Fail-closed restoration: validate all required `sessionMap` fields first; abort with `aborted: true`, `passed: false`, `restoredTable/restoredText: null`, and structured `conflicts[]` on any `MISSING_SESSION_FIELD`, `INVALID_SESSION_MAP`, `VALUE_COLLISION`, `CELL_MISMATCH`, or `DIMENSION_MISMATCH`; return `status: "partial", passed: false` (leaving unmapped prose tokens untouched) when non-strict prose contains unmapped amounts.
- **Decision**: **Option 2**.
- **Rationale**: Financial integrity requires explicit failure rather than silent corruption. Exact position-based restoration remains lossless for unmodified tables even if values collide across rows, while value-based table restoration and AI text restoration strictly enforce uniqueness.
- **Reopen Trigger**: Optional explicit opt-in disambiguation hints (e.g., row-context matching in prose) in a future release.

---

## DD-007: Zero-Dependency Local `stdio` MCP Server (No External SDK / Zero Network Stack)

- **Date**: 2026-12-30
- **Status**: Accepted & Verified
- **Problem**: Using `@modelcontextprotocol/sdk` introduces dozens of transitive runtime packages (including HTTP/Express/CORS stacks), enlarging package footprint and adding unnecessary network code to a strictly offline privacy tool.
- **Options Considered**:
  1. Depend on `@modelcontextprotocol/sdk`.
  2. Implement a minimal, spec-compliant JSON-RPC 2.0 `stdio` MCP server directly in `src/mcp/server.ts` using only Node built-ins (`node:readline`, `node:fs`, `node:url`).
- **Decision**: **Option 2**.
- **Rationale**: Keeps runtime `dependencies` at `0`, guarantees statically auditable zero network imports (`http`, `https`, `net`, `fetch`, `dns`), keeps tarball size under ~20 KB, and cleanly exposes `initialize`, `ping`, `tools/list`, and `tools/call` for the exact 3 tools (`scale_financial_table`, `verify_balance`, `restore_table`).
- **Reopen Trigger**: If future MCP protocol features (such as resources/subscriptions/streaming) become required for `balance-mask`.
