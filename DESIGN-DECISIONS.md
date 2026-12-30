# Design Decisions (`balance-mask`)

This document records the core architectural, mathematical, and safety decisions made during Wave 1 and Wave 1.1 (post-R1 audit remediation) of `balance-mask` (`en-US`, MIT, zero runtime dependencies), including alternatives evaluated and explicit reopen triggers.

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
- **Rationale**: Zero runtime dependencies, zero floating-point rounding drift across arbitrary dollar magnitudes, exact tie-free residual comparison, and exact lossless JSON serialization (`factorNumerator` / `factorDenominator` as decimal strings).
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
- **Rationale**: `globalThis.crypto.getRandomValues` works natively in both Node.js (`>=20`) and browsers/Chrome Extensions without `node:*` imports in `src/core/`. A lower bound of `0.35` guarantees `$0.03 * 0.35 = $0.0105 -> $0.01`, while excluding `[0.90, 1.10]` ensures meaningful obfuscation on every run.
- **Rejected Options**:
  - Option 1 is cryptographically predictable and collapses tiny amounts below `0.17`.
  - Option 2 breaks browser-extension portability without bundlers/polyfills.
- **Reopen Trigger**: If callers need custom obfuscation ranges (already overridable via `minFactor`, `maxFactor`, `excludeNearOne`).

---

## DD-003: Exact Bounded Integer Reconciliation (`[floor, ceil]` Tree DP + Branch-and-Bound with Propagation)

- **Date**: 2026-12-30 (Supersedes initial greedy top-down + 2D transfer heuristic from Wave 1 initial commit)
- **Status**: Accepted & Verified
- **Problem**: Independent R1 blind audit across 47,916 synthetic financial tables proved that greedy top-down Largest Remainder plus unconstrained 2D swap transfers could violate zero preservation (`0 -> -1`), flip signs (`1 -> -1`), deviate by `> 1` unit on depth-2 trees, leave residuals on overlapping shared-variable systems (`D=A+B, E=A+C, F=B+C`), and mis-handle protected monetary cells inside equations.
- **Options Considered**:
  1. Patch the greedy 2D swap with ad-hoc sign/zero guards.
  2. Pull in an external ILP/MILP solver.
  3. Formulate every linear component directly over exact per-cell binary variables `Y_i in {floor(y_i*), ceil(y_i*)}` (locking zero cells to `0` and protected cells to their true unscaled original values), solving pure trees via exact `O(n log n)` bottom-up Tree DP and general non-tree components (2D cross-tabs and overlapping shared-variable DAGs) via exact Branch-and-Bound with iterative bound/unit propagation; retry fresh CSPRNG factors when non-pinned, and fail closed (`passed: false`, suppress `privacyNote`) when infeasible.
- **Decision**: **Option 3**.
- **Rationale**: Hard bounds `[floor(y*), ceil(y*)]` make sign flips, zero-to-nonzero mutations, and `>= 1` unit deviations mathematically impossible by construction. By the Bacharach/Cox controlled rounding theorem, all balanced 2D additive tables admit an exact integer solution inside `[floor, ceil]`. Protected cells lock at their real original values so infeasible protected-term equations fail immediately instead of distorting sibling rows.
- **Rejected Options**:
  - Option 1 cannot guarantee feasibility across multi-level 2D grids or overlapping shared-variable constraints.
  - Option 2 breaks zero runtime dependencies and browser-extension compactness.
- **Reopen Trigger**: If very large (>100-variable) dense non-tree cross-tabs hit the exact search budget and require a dedicated min-cost circulation network-flow fallback.

---

## DD-004: Strict Single-Locale (`en-US`) Parser, Identifier-First Header Rules & Currency Conflict Detection

- **Date**: 2026-12-30 (Updated after R1 audit P0-1)
- **Status**: Accepted & Verified
- **Problem**: R1 audit showed two opposite header-heuristic failures: `"Account Balance"` / `"Unit Rate"` were silently skipped because of generic tokens `account`/`rate`, while `"SKU Q4"` / `"2026 Account ID"` were mistakenly scaled because period tokens (`Q4`, `2026`) bypassed keyword protection.
- **Options Considered**:
  1. Remove header heuristics entirely and rely only on cell patterns.
  2. Two-tier header classifier: strong identifier/metadata tokens (`sku`, `id`, `ein`, `number`, `code`, `account id`, etc.) ALWAYS take precedence over period tokens; ambiguous monetary nouns (`account`, `rate`) no longer auto-protect phrases like `"Account Balance"` or `"Unit Rate"`; plus data-driven `COLUMN_CURRENCY_CONFLICT` detection whenever a heuristic-protected column contains explicit `$` values, explicit warnings for unmasked mixed-text/scientific-notation cells, and hard `passed: false` + suppressed `privacyNote` whenever `scaledCellCount === 0` or a conflict occurs.
- **Decision**: **Option 2**.
- **Rationale**: Eliminates both false-positive skipping of monetary columns and false-negative scaling of period-qualified ID columns, while failing closed whenever column semantics clash with explicit `$` values.
- **Rejected Options**:
  - Option 1 would mis-scale plain integer IDs in columns named `Account Number` or `SKU`.
- **Reopen Trigger**: Future explicit multi-locale roadmap wave (out of scope for Wave 1).

---

## DD-005: Mixed Decimal Precision Promotion & Ratio Sign Normalization

- **Date**: 2026-12-30 (Updated after R1 audit P1-2, P1-5)
- **Status**: Accepted & Verified
- **Problem**: Mixed `0`-decimal and `2`-decimal equations cannot reconcile to `0.00` without decimal promotion; negative denominators in ratio equations (e.g. `1.00 / -4.00 = -25.00%`) threw an error; `ratio.decimals = 0` emitted `"0"` which violated the audit schema error regex.
- **Decision**:
  1. Reconcile pure whole-dollar equation components in whole-dollar units (`100n` cents), and promote mixed `0`/`2`-decimal components (including protected cells with cents) to `2` decimals.
  2. Normalize denominator sign before `roundHalfAwayFromZero` so negative denominators compute exact signed percentages.
  3. Always emit at least 2 decimal places in `scaledError` / `originalError` (e.g. `"0.00"` even when `ratio.decimals === 0`), and reject empty `equation.id`.
  4. Never emit `privacyNote` when any equation fails (including ratio quantization drift on tiny denominators).
- **Reopen Trigger**: If callers request configurable ratio tolerance in a future version.

---

## DD-006: Fail-Closed Restoration Integrity, Identity Verification & Lexical Text Scanner

- **Date**: 2026-12-30 (Updated after R1 audit P0-4, P0-5, P0-6)
- **Status**: Accepted & Verified
- **Problem**: R1 audit showed that tampered/pruned `sessionMap` indexes, swapped row orders with collided amounts, `protectedRows` under value-mode restoration, and backtracking regex matches on `$10.00-$100.00`, `$1,000.00%`, `€10.00`, `10.00 %`, and `preserveTextStyle` cent truncation could silently corrupt restored output.
- **Decision**:
  1. Validate ALL required `sessionMap` fields (including `protectedRows`, `headers`, `rowLabels`) and recompute `valueIndex` + `collisions` from `cells` to enforce full bidirectional consistency (`SESSION_INTEGRITY_MISMATCH`).
  2. In positional table restore, verify dimensions, header row (`HEADER_MISMATCH`), every row label (`ROW_IDENTITY_MISMATCH`), every mapped cell, AND completeness against unmapped non-protected monetary cells (`UNMAPPED_VALUE`).
  3. In value-based table restore, skip both `protectedColumns` AND `protectedRows`.
  4. In AI text restore, use a non-backtracking two-stage maximal span lexer that consumes full currency/unit/foreign/code spans before classification, and enforce non-truncation of non-zero cents in `formatEnUsMoney`.
- **Reopen Trigger**: Optional row-context disambiguation hints for AI prose in a future wave.

---

## DD-007: Zero-Leakage Local `stdio` MCP Server (`SessionStore`, `filePath`, Strict Contracts, Versioned Batching)

- **Date**: 2026-12-30 (Updated after R1 audit P0-7, P1-4, P1-6, P2-1, P2-3)
- **Status**: Accepted & Verified
- **Problem**: Returning `sessionMap`, `factor`, or original audit values from MCP `scale_financial_table` exposed raw financial data directly to LLM clients; loose parameter handling ignored invalid options (`equations: "typo"`, `type: "bogus"`); JSON-RPC batch arrays were rejected under negotiated `2025-03-26`.
- **Options Considered**:
  1. Depend on `@modelcontextprotocol/sdk` and return `sessionMap` to clients.
  2. Keep zero-dependency `stdio` JSON-RPC 2.0 server (`src/mcp/server.ts`), store `sessionMap` exclusively inside an in-process private `LocalSessionStore` (TTL + max-entry eviction) keyed by a 128-bit CSPRNG `sessionId`, return only masked tables + sanitized audit reports (zero original values or factors), support direct local disk `.csv`/`.tsv` reads via `filePath` (with extension, regular-file, size, and optional `BALANCE_MASK_ALLOWED_DIR` checks), enforce strict per-tool argument schemas (`-32602` on unknown keys / invalid types / multiple table inputs), and support JSON-RPC 2.0 batches on `2025-03-26`/`2024-11-05` while rejecting them on `2025-06-18`.
- **Decision**: **Option 2**.
- **Rationale**: Keeps runtime `dependencies` at `0` and zero network imports (`node:fs`, `node:path`, `node:readline`, `node:url` only), eliminates original-value leakage from MCP tool outputs, and keeps packed npm tarball size compact (`~47 kB`, enforced under a `64 KiB` CI budget via `npm run pack:check`).
- **Reopen Trigger**: If persistent cross-process encrypted session storage or MCP resources/subscriptions are required in a future wave.
