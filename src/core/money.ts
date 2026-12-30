import type {
  ClassifiedCell,
  MoneyFormat,
  NegativeStyle,
  ParsedMoney,
  ProtectionReason,
} from "./types.js";

const SENTINEL_RE = /^(?:n\/a|na|tbd|null|none|-|--|—|–)$/i;
const PERCENT_RE = /^\(?[+-]?\d+(?:,\d{3})*(?:\.\d+)?%\)?$/;
const MULTIPLE_RE = /^\(?[+-]?\d+(?:,\d{3})*(?:\.\d+)?\s*[xX×]\)?$/;
const ISO_DATE_RE = /^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/;
const US_DATE_RE = /^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}$/;
const QUARTER_PERIOD_RE =
  /^(?:FY\s*\d{2,4}|\d{4}[-/\s]?Q[1-4]|Q[1-4][-'\s/]*\d{2,4}|H[12][-'\s/]*\d{2,4})$/i;
const MONTH_YEAR_RE =
  /^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[-/\s]+\d{2,4}$/i;
const EIN_OR_DASHED_ID_RE = /^\d+(?:-\d+)+$/;
const NON_US_CURRENCY_RE = /[€£¥₹₩₽₿]/;
const LEADING_ZERO_INT_RE = /^0\d+$/;
const SCIENTIFIC_NOTATION_RE = /^[+-]?\d+(?:\.\d+)?[eE][+-]?\d+$/;

/**
 * Strong non-monetary / identifier header tokens that ALWAYS indicate a metadata
 * column even when combined with a period word (e.g. "SKU Q4", "2026 Account ID").
 * Intentionally excludes ambiguous monetary nouns like "account" (e.g. "Account Balance")
 * and "rate" (e.g. "Unit Rate") so dollar-denominated columns are never silently skipped.
 */
const STRONG_PROTECTED_HEADER_KEYWORDS = new Set([
  "id",
  "ein",
  "ssn",
  "tin",
  "sku",
  "code",
  "gl",
  "number",
  "no",
  "num",
  "date",
  "ratio",
  "margin",
  "pct",
  "percent",
  "percentage",
  "multiple",
  "qty",
  "quantity",
  "units",
  "headcount",
  "count",
  "employees",
  "shares",
  "note",
  "notes",
  "memo",
  "comment",
  "comments",
  "description",
  "category",
  "metric",
  "item",
  "department",
  "entity",
  "ticker",
  "zip",
  "phone",
  "status",
  "currency",
  "region",
  "country",
]);

/**
 * Generic period-dimension headers (e.g. "Period", "Quarter", "Year", "Fiscal Year")
 * that are protected ONLY when the header does NOT denote a specific period value
 * column like "Q1 2026", "FY2026", or "Jan 2026".
 */
const GENERIC_PERIOD_HEADER_KEYWORDS = new Set(["period", "quarter", "year"]);

const PERIOD_VALUE_HEADER_RE =
  /\b(?:Q[1-4]\b|FY\s*\d{2,4}\b|H[12]\b|(?:19|20)\d{2}\b|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b)/i;

const ACCOUNT_ID_PHRASE_RE = /\b(?:acct|account)\s*(?:#|id|no|num|number|code)\b/i;

/**
 * Determine whether a column header identifies a non-monetary metadata column.
 * Strong identifier tokens (SKU, ID, EIN, Account Number, etc.) ALWAYS take
 * precedence over period words (fixing "SKU Q4" and "2026 Account ID").
 * Monetary phrases like "Account Balance" and "Unit Rate" are NOT protected.
 */
export function detectProtectedHeaderReason(header: string): string | null {
  const trimmed = header.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.includes("%")) {
    return "percentage_header";
  }
  if (ACCOUNT_ID_PHRASE_RE.test(trimmed)) {
    return "header_phrase:account_id";
  }

  const normalized = trimmed.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (normalized === "line item" || normalized === "line items") {
    return "label_header";
  }
  if (normalized === "account" || normalized === "acct") {
    return "header_keyword:account";
  }

  const tokens = normalized.split(/\s+/);
  for (const token of tokens) {
    if (STRONG_PROTECTED_HEADER_KEYWORDS.has(token)) {
      return `header_keyword:${token}`;
    }
  }

  // Specific period labels (e.g. "Q1 2026", "FY2026", "Jan 2026") denote monetary value columns
  if (PERIOD_VALUE_HEADER_RE.test(trimmed)) {
    return null;
  }

  for (const token of tokens) {
    if (GENERIC_PERIOD_HEADER_KEYWORDS.has(token)) {
      return `header_keyword:${token}`;
    }
  }

  return null;
}

/**
 * Strict en-US numeric magnitude regex:
 * - Either proper thousands-grouped integer: 1,234 or 12,345,678
 * - Or ungrouped integer without leading zeros (except single 0): 0, 5, 12345
 * - Optional decimal part with 1 or 2 digits (.5 or .56)
 */
const US_MAGNITUDE_RE = /^(?:(?:0|[1-9]\d{0,2})(?:,\d{3})+|\d+)(?:\.\d{1,2})?$/;

function parseMagnitudeToCents(magnitude: string): {
  cents: bigint;
  hasCommas: boolean;
  decimals: 0 | 2;
} | null {
  if (!US_MAGNITUDE_RE.test(magnitude)) {
    return null;
  }

  const hasCommas = magnitude.includes(",");
  const dotIdx = magnitude.indexOf(".");
  const intPartRaw = dotIdx === -1 ? magnitude : magnitude.slice(0, dotIdx);
  const fracPartRaw = dotIdx === -1 ? "" : magnitude.slice(dotIdx + 1);
  const intPart = intPartRaw.replace(/,/g, "");

  // Reject leading-zero integer codes such as "00123" when there is no decimal part
  if (dotIdx === -1 && LEADING_ZERO_INT_RE.test(intPart)) {
    return null;
  }

  const dollars = BigInt(intPart);
  let centsPart = 0n;
  let decimals: 0 | 2 = 0;

  if (dotIdx !== -1) {
    decimals = 2;
    const padded = fracPartRaw.length === 1 ? `${fracPartRaw}0` : fracPartRaw;
    centsPart = BigInt(padded);
  }

  return {
    cents: dollars * 100n + centsPart,
    hasCommas,
    decimals,
  };
}

export interface ParseMoneyOptions {
  /**
   * When true, bare 4-digit integers in 1900–2099 (e.g., 1000 scaled by 2 -> 2000)
   * are accepted as monetary values. Used when validating/restoring known scaled cells (B2).
   */
  allowYearLike?: boolean;
}

export function parseEnUsMoney(raw: string, options: ParseMoneyOptions = {}): ParsedMoney | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (NON_US_CURRENCY_RE.test(trimmed)) {
    return null;
  }

  let isNegative = false;
  let hasDollar = false;
  let explicitPlus = false;
  let negativeStyle: NegativeStyle = "minus-no-dollar";
  let core = trimmed;

  if (core.startsWith("($") && core.endsWith(")")) {
    isNegative = true;
    hasDollar = true;
    negativeStyle = "parens-outside-dollar";
    core = core.slice(2, -1).trim();
  } else if (core.startsWith("$(") && core.endsWith(")")) {
    isNegative = true;
    hasDollar = true;
    negativeStyle = "parens-inside-dollar";
    core = core.slice(2, -1).trim();
  } else if (core.startsWith("(") && core.endsWith(")")) {
    isNegative = true;
    hasDollar = false;
    negativeStyle = "parens-no-dollar";
    core = core.slice(1, -1).trim();
  } else if (core.startsWith("-$")) {
    isNegative = true;
    hasDollar = true;
    negativeStyle = "minus-before-dollar";
    core = core.slice(2).trim();
  } else if (core.startsWith("$-")) {
    isNegative = true;
    hasDollar = true;
    negativeStyle = "minus-after-dollar";
    core = core.slice(2).trim();
  } else if (core.startsWith("+$")) {
    explicitPlus = true;
    hasDollar = true;
    negativeStyle = "minus-before-dollar";
    core = core.slice(2).trim();
  } else if (core.startsWith("$+")) {
    explicitPlus = true;
    hasDollar = true;
    negativeStyle = "minus-after-dollar";
    core = core.slice(2).trim();
  } else if (core.startsWith("$") && core.endsWith("-")) {
    isNegative = true;
    hasDollar = true;
    negativeStyle = "trailing-minus-dollar";
    core = core.slice(1, -1).trim();
  } else if (core.startsWith("$")) {
    hasDollar = true;
    negativeStyle = "minus-before-dollar";
    core = core.slice(1).trim();
  } else if (core.startsWith("-")) {
    isNegative = true;
    hasDollar = false;
    negativeStyle = "minus-no-dollar";
    core = core.slice(1).trim();
  } else if (core.startsWith("+")) {
    explicitPlus = true;
    hasDollar = false;
    negativeStyle = "minus-no-dollar";
    core = core.slice(1).trim();
  } else if (core.endsWith("-")) {
    isNegative = true;
    hasDollar = false;
    negativeStyle = "trailing-minus";
    core = core.slice(0, -1).trim();
  }

  const parsed = parseMagnitudeToCents(core);
  if (!parsed) {
    return null;
  }

  // Guard standalone 4-digit years (e.g. 2024, 2026) when bare unformatted integer,
  // unless parsing a known monetary coordinate during validation/restoration (B2).
  if (
    !options.allowYearLike &&
    !hasDollar &&
    !parsed.hasCommas &&
    parsed.decimals === 0 &&
    !isNegative &&
    !explicitPlus &&
    parsed.cents >= 190000n &&
    parsed.cents <= 209900n
  ) {
    return null;
  }

  const signedCents = parsed.cents === 0n ? 0n : isNegative ? -parsed.cents : parsed.cents;

  return {
    kind: "money",
    cents: signedCents,
    format: {
      hasDollar,
      hasCommas: parsed.hasCommas,
      decimals: parsed.decimals,
      negativeStyle,
      ...(explicitPlus ? { explicitPlus: true } : {}),
    },
    raw,
  };
}

export function classifyCell(raw: string): ClassifiedCell {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { kind: "protected", reason: "empty", raw };
  }
  if (SENTINEL_RE.test(trimmed)) {
    return { kind: "protected", reason: "sentinel", raw };
  }
  if (PERCENT_RE.test(trimmed)) {
    return { kind: "protected", reason: "percentage", raw };
  }
  if (MULTIPLE_RE.test(trimmed)) {
    return { kind: "protected", reason: "multiple", raw };
  }
  if (
    ISO_DATE_RE.test(trimmed) ||
    US_DATE_RE.test(trimmed) ||
    QUARTER_PERIOD_RE.test(trimmed) ||
    MONTH_YEAR_RE.test(trimmed)
  ) {
    return { kind: "protected", reason: "date_or_period", raw };
  }
  if (NON_US_CURRENCY_RE.test(trimmed)) {
    return { kind: "protected", reason: "non_us_currency", raw };
  }
  if (EIN_OR_DASHED_ID_RE.test(trimmed)) {
    return { kind: "protected", reason: "identifier", raw };
  }
  if (LEADING_ZERO_INT_RE.test(trimmed)) {
    return { kind: "protected", reason: "leading_zero_code", raw };
  }
  if (SCIENTIFIC_NOTATION_RE.test(trimmed)) {
    return { kind: "protected", reason: "scientific_notation", raw };
  }
  if (/^(?:19|20)\d{2}$/.test(trimmed)) {
    return { kind: "protected", reason: "year_like", raw };
  }

  const money = parseEnUsMoney(raw);
  if (money) {
    return money;
  }

  const reason: ProtectionReason = /[a-zA-Z]/.test(trimmed)
    ? /\d/.test(trimmed)
      ? "mixed_text"
      : "unparsed"
    : "identifier";
  return { kind: "protected", reason, raw };
}

function addThousandsCommas(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * Format exact BigInt cents into an en-US monetary string preserving sign style,
 * dollar symbol, thousands grouping, and decimal places without floating-point math.
 * Never silently truncates non-zero cents when `format.decimals === 0`.
 */
export function formatEnUsMoney(cents: bigint, format: MoneyFormat): string {
  const isNegative = cents < 0n;
  const absCents = isNegative ? -cents : cents;
  const dollarsBig = absCents / 100n;
  const remCentsBig = absCents % 100n;

  const effectiveDecimals: 0 | 2 = remCentsBig !== 0n ? 2 : format.decimals;

  const dollarsStr = dollarsBig.toString();
  const formattedDollars =
    format.hasCommas || (format.hasDollar && dollarsStr.length > 3)
      ? addThousandsCommas(dollarsStr)
      : dollarsStr;

  const magnitude =
    effectiveDecimals === 2
      ? `${formattedDollars}.${remCentsBig.toString().padStart(2, "0")}`
      : formattedDollars;

  // Never emit negative zero (e.g. -$0.00 or ($0.00))
  if (cents === 0n) {
    return format.hasDollar ? `$${magnitude}` : magnitude;
  }

  if (!isNegative) {
    const plus = format.explicitPlus ? "+" : "";
    return format.hasDollar ? `${plus}$${magnitude}` : `${plus}${magnitude}`;
  }

  switch (format.negativeStyle) {
    case "parens-outside-dollar":
      return `($${magnitude})`;
    case "parens-inside-dollar":
      return `$(${magnitude})`;
    case "parens-no-dollar":
      return `(${magnitude})`;
    case "minus-before-dollar":
      return `-$${magnitude}`;
    case "minus-after-dollar":
      return `$-${magnitude}`;
    case "trailing-minus-dollar":
      return `$${magnitude}-`;
    case "trailing-minus":
      return `${magnitude}-`;
    case "minus-no-dollar":
    default:
      return format.hasDollar ? `-$${magnitude}` : `-${magnitude}`;
  }
}

/**
 * Format exact BigInt cents into canonical decimal string (e.g. "1234.56", "-0.01", "0.00").
 */
export function formatCentsDecimal(cents: bigint): string {
  const isNeg = cents < 0n;
  const abs = isNeg ? -cents : cents;
  const dollars = abs / 100n;
  const rem = abs % 100n;
  const body = `${dollars.toString()}.${rem.toString().padStart(2, "0")}`;
  return isNeg ? `-${body}` : body;
}

export interface ParsedPercentage {
  /** Percentage value scaled by 10^decimals (e.g. "25.50%" -> 2550n, decimals: 2). */
  scaledValue: bigint;
  decimals: number;
}

export function parsePercentage(raw: string): ParsedPercentage | null {
  const trimmed = raw.trim();
  if (!PERCENT_RE.test(trimmed)) {
    return null;
  }
  let s = trimmed;
  let neg = false;
  if (s.startsWith("(") && s.endsWith(")")) {
    neg = true;
    s = s.slice(1, -1);
  }
  s = s.slice(0, -1); // strip '%'
  if (s.startsWith("-")) {
    neg = true;
    s = s.slice(1);
  } else if (s.startsWith("+")) {
    s = s.slice(1);
  }
  s = s.replace(/,/g, "");
  const dotIdx = s.indexOf(".");
  const intPart = dotIdx === -1 ? s : s.slice(0, dotIdx);
  const fracPart = dotIdx === -1 ? "" : s.slice(dotIdx + 1);
  const decimals = fracPart.length;
  const combined = BigInt(intPart + fracPart);
  return {
    scaledValue: combined === 0n ? 0n : neg ? -combined : combined,
    decimals,
  };
}

export function formatPercentageScaled(scaledValue: bigint, decimals: number): string {
  const neg = scaledValue < 0n;
  const abs = neg ? -scaledValue : scaledValue;
  if (decimals === 0) {
    return `${neg ? "-" : ""}${abs.toString()}%`;
  }
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  const frac = abs % scale;
  return `${neg ? "-" : ""}${whole.toString()}.${frac.toString().padStart(decimals, "0")}%`;
}

/**
 * Exact BigInt floor division (toward -Infinity) for divisor `d > 0n`.
 */
export function floorDivBigInt(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) {
    throw new Error("Denominator must be positive");
  }
  const rem = numerator % denominator;
  if (rem === 0n) {
    return numerator / denominator;
  }
  if (numerator >= 0n) {
    return numerator / denominator;
  }
  return numerator / denominator - 1n;
}

/**
 * Exact BigInt ceil division (toward +Infinity) for divisor `d > 0n`.
 */
export function ceilDivBigInt(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) {
    throw new Error("Denominator must be positive");
  }
  const rem = numerator % denominator;
  if (rem === 0n) {
    return numerator / denominator;
  }
  if (numerator >= 0n) {
    return numerator / denominator + 1n;
  }
  return numerator / denominator;
}

/**
 * Exact BigInt division rounding half away from zero.
 * Divisor `d` must be strictly positive (> 0n).
 */
export function roundHalfAwayFromZero(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) {
    throw new Error("Denominator must be positive");
  }
  const neg = numerator < 0n;
  const absNum = neg ? -numerator : numerator;
  const q = absNum / denominator;
  const r = absNum % denominator;
  const roundedAbs = r * 2n >= denominator ? q + 1n : q;
  return neg ? -roundedAbs : roundedAbs;
}

export function absBigInt(value: bigint): bigint {
  return value < 0n ? -value : value;
}
