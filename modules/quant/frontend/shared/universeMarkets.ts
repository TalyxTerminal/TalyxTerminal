/* Single-source-of-truth frontend universe market classification shared by Signal, Strategy, DataSettings, and FundamentalsControls. */
import type { DataSettings } from "../objects";

export const EQUITY_MARKETS = new Set(["CN", "US", "HK", "TW"]);
export const FUND_ASSET_CLASSES = new Set(["etf", "fund"]);
const FUNDAMENTALS_INELIGIBLE_CLASSES = new Set(["etf", "fund", "fixed_income", "bond", "warrant", "commodity"]);
export const CN_VENUES = new Set(["XSHG", "XSHE", "BJSE", "SSE", "SZSE", "CN", "CN_A"]);
export const HK_VENUES = new Set(["XHKG", "HKEX", "HK"]);
export const TW_VENUES = new Set(["XTAI", "ROCO", "TWSE", "TPEX", "TW"]);
export const NON_EQUITY_ASSET_CLASSES = new Set([
  "crypto",
  "fx",
  "forex",
  "metal",
  "precious_metal",
  "cfd",
  "future",
  "option",
  "index",
  "rate",
  "rates",
]);
export const NON_EQUITY_VENUES = new Set([
  "FX",
  "MT5",
  "BINANCE",
  "OKX",
  "BYBIT",
  "COINBASE",
  "KRAKEN",
  "BITGET",
  "GATE",
  "HUOBI",
  "HTX",
  "KUCOIN",
  "DERIBIT",
  "MEXC",
  "HYPERLIQUID",
  "BITFINEX",
  "CRYPTO",
]);

const PERP_SETTLE_SUFFIXES = [":USDT", ":USD", ":USDC", ":BUSD", ":BTC", ":ETH"];
const PERP_MARKERS = ["-SWAP", "_SWAP", "-PERP", "_PERP", ".PERP", "_SWAP_"];

function looksLikePerpSymbol(raw: string): boolean {
  const up = raw.trim().toUpperCase();
  if (!up) return false;
  const colon = up.indexOf(":");
  const body = colon > 0 && !up.slice(0, colon).includes("/") ? up.slice(colon + 1) : up;
  if (body.includes("/") && PERP_SETTLE_SUFFIXES.some(sfx => body.endsWith(sfx))) return true;
  if (PERP_MARKERS.some(marker => body.includes(marker))) return true;
  return (body.endsWith("SWAP") || body.endsWith("PERP")) && /[-_:]/.test(body);
}

function scopeHasList(scope: unknown): boolean {
  if (!scope || typeof scope !== "object") return false;
  const rec = scope as Record<string, unknown>;
  return Boolean(rec.list || rec.listId);
}

function extractInstrumentRecord(entry: unknown): Record<string, unknown> | null {
  if (!entry || typeof entry !== "object") return null;
  const rec = entry as Record<string, unknown>;
  const inst = rec.instrument && typeof rec.instrument === "object" ? rec.instrument : rec;
  return inst as Record<string, unknown>;
}

/** True when all explicit symbols in `data` carry instrument metadata identifying them strictly as ETFs / funds. */
function isExplicitPureFundSymbols(data: DataSettings | undefined): boolean {
  if (!data) return false;
  if (data.index || scopeHasList(data)) return false;
  const scope = data.universe === "code" ? data.candidates : data;
  if (!scope || scope.index || scopeHasList(scope)) return false;
  const syms: readonly unknown[] = Array.isArray(scope.symbols) ? scope.symbols : [];
  if (syms.length === 0) return false;
  return syms.every(entry => {
    const inst = extractInstrumentRecord(entry);
    if (!inst) return false;
    const ac = String(inst.assetClass ?? "").trim().toLowerCase();
    return FUND_ASSET_CLASSES.has(ac);
  });
}

/** Return true when the universe can contain equities OR ETFs/funds that have split/dividend adjustments. */
export function isPriceAdjustableUniverse(data: DataSettings | undefined, markets?: readonly string[]): boolean {
  if (Array.isArray(markets) && markets.length > 0) {
    return markets.some(m => EQUITY_MARKETS.has(String(m).toUpperCase()));
  }
  if (!data) return false;
  if (data.index || scopeHasList(data)) return true;
  const scope = data.universe === "code" ? data.candidates : data;
  if (!scope) return false;
  if (scope.index || scopeHasList(scope)) return true;
  const syms: readonly unknown[] = Array.isArray(scope.symbols) ? scope.symbols : [];
  if (syms.length === 0) return false;
  return syms.some(entry => {
    if (typeof entry === "string") {
      const upper = entry.trim().toUpperCase();
      if (!upper) return false;
      const prefix = upper.includes(":") ? upper.split(":", 1)[0] : "";
      if (prefix && EQUITY_MARKETS.has(prefix)) return true;
      if (prefix && (NON_EQUITY_VENUES.has(prefix) || prefix.startsWith("MT5"))) return false;
      if (upper.includes("/") || upper.endsWith("=X") || upper.endsWith("=F") || upper.startsWith("^")) return false;
      return true;
    }
    const inst = extractInstrumentRecord(entry);
    if (!inst) return false;
    const ac = String(inst.assetClass ?? "").toLowerCase();
    const mt = String(inst.marketType ?? "").toLowerCase();
    const venue = String(inst.venueId ?? "").toUpperCase();
    if (NON_EQUITY_ASSET_CLASSES.has(ac) || mt === "swap" || mt === "cfd" || mt === "future" || mt === "option") {
      return false;
    }
    if (NON_EQUITY_VENUES.has(venue) || venue.startsWith("MT5")) return false;
    return true;
  });
}

export interface EquityUniverseOptions {
  hasFundamentalsEligible?: boolean | null;
  capabilities?: unknown;
}

/** Return true only when the universe can contain corporate equities eligible for financial-statement fundamentals
    (excludes pure crypto / FX / CFD universes AND pure ETF / fund universes). */
export function isEquityUniverse(
  data: DataSettings | undefined,
  markets?: readonly string[],
  opts?: EquityUniverseOptions,
): boolean {
  if (typeof opts?.hasFundamentalsEligible === "boolean") {
    return opts.hasFundamentalsEligible;
  }
  if (Array.isArray(opts?.capabilities) && opts.capabilities.length > 0) {
    return opts.capabilities.some(item => {
      if (!item || typeof item !== "object") return false;
      const rec = item as Record<string, unknown>;
      const mkt = String(rec.market ?? "").trim().toUpperCase();
      const ac = String(rec.assetClass ?? "").trim().toLowerCase();
      return EQUITY_MARKETS.has(mkt) && !FUNDAMENTALS_INELIGIBLE_CLASSES.has(ac);
    });
  }
  if (isExplicitPureFundSymbols(data)) {
    return false;
  }
  return isPriceAdjustableUniverse(data, markets);
}

export interface SignalUniverseFlags {
  hasPerp: boolean;
  hasCn: boolean;
  hasStampDutyMarket: boolean;
  hasPriceLimitMarket: boolean;
  hasEquity: boolean;
  isPurePerp: boolean;
  isAutoLongOnlyMarket: boolean;
  isPureCryptoOrFx: boolean;
  isPureFxOrCfd: boolean;
  resolved: boolean;
}

/** Derive market capability flags for Signal setup, formula picker, and results. */
export function signalUniverseFlags(
  data: DataSettings | undefined,
  markets?: readonly string[],
): SignalUniverseFlags {
  const normMarkets = Array.isArray(markets)
    ? [...new Set(markets.map(m => String(m ?? "").trim().toUpperCase()).filter(Boolean))]
    : [];
  if (normMarkets.length > 0) {
    const tradable = normMarkets.filter(m => m !== "INDEX");
    const targetMarkets = tradable.length > 0 ? tradable : normMarkets;
    const hasPerp = normMarkets.includes("CRYPTO_PERP");
    const hasCn = normMarkets.includes("CN");
    const hasHk = normMarkets.includes("HK");
    const hasTw = normMarkets.includes("TW");
    const hasEquity = normMarkets.some(m => EQUITY_MARKETS.has(m));
    const isPurePerp = targetMarkets.every(m => m === "CRYPTO_PERP");
    const isAutoLongOnlyMarket = targetMarkets.every(m => m === "CN" || m === "CRYPTO_SPOT");
    const isPureCryptoOrFx = targetMarkets.every(m => m === "CRYPTO_SPOT" || m === "CRYPTO_PERP" || m === "FX" || m === "MT5_CFD");
    const isPureFxOrCfd = targetMarkets.every(m => m === "FX" || m === "MT5_CFD");
    return {
      hasPerp,
      hasCn,
      hasStampDutyMarket: hasCn || hasHk || hasTw,
      hasPriceLimitMarket: hasCn || hasTw,
      hasEquity,
      isPurePerp,
      isAutoLongOnlyMarket,
      isPureCryptoOrFx,
      isPureFxOrCfd,
      resolved: true,
    };
  }
  const unresolved: SignalUniverseFlags = {
    hasPerp: true,
    hasCn: true,
    hasStampDutyMarket: true,
    hasPriceLimitMarket: true,
    hasEquity: true,
    isPurePerp: false,
    isAutoLongOnlyMarket: false,
    isPureCryptoOrFx: false,
    isPureFxOrCfd: false,
    resolved: false,
  };
  if (!data) return unresolved;
  const scope = data.universe === "code" ? data.candidates : data;
  if (!scope || scopeHasList(scope) || (!scope.symbols?.length && !scope.index)) {
    return unresolved;
  }

  let hasPerp = false;
  let hasNonPerp = false;
  let hasCn = false;
  let hasHk = false;
  let hasTw = false;
  let hasEquity = false;
  let hasNonCryptoOrFx = false;
  let hasNonFxOrCfd = false;
  let hasNonAutoLongOnly = false;
  let count = 0;

  // An index universe in Quant represents equity constituents (e.g. S&P 500, CSI 300, HSI, TAIEX).
  if (scope.index) {
    count += 1;
    hasEquity = true;
    hasNonPerp = true;
    hasNonCryptoOrFx = true;
    hasNonFxOrCfd = true;
    const rawIdx: unknown = typeof scope.index === "object" && scope.index !== null && "instrument" in scope.index && scope.index.instrument
      ? scope.index.instrument
      : scope.index;
    const idxRec = rawIdx && typeof rawIdx === "object" ? (rawIdx as Record<string, unknown>) : null;
    const idxSym = typeof rawIdx === "string"
      ? rawIdx.trim().toUpperCase()
      : String(idxRec?.symbol ?? idxRec?.displaySymbol ?? "").trim().toUpperCase();
    const idxVenue = idxRec
      ? String(idxRec.venueId ?? "").trim().toUpperCase()
      : (idxSym.includes(":") ? idxSym.split(":", 1)[0] : "");
    const idxIsCn = CN_VENUES.has(idxVenue) || idxSym.endsWith(".SH") || idxSym.endsWith(".SS") || idxSym.endsWith(".SZ") || idxSym.endsWith(".BJ");
    if (idxIsCn) hasCn = true;
    else hasNonAutoLongOnly = true;
    if (HK_VENUES.has(idxVenue) || idxSym.endsWith(".HK") || idxSym === "^HSI" || idxSym === "^HSCE" || idxSym === "^HSTECH") hasHk = true;
    if (TW_VENUES.has(idxVenue) || idxSym.endsWith(".TW") || idxSym.endsWith(".TWO") || idxSym === "^TWII") hasTw = true;
  }

  for (const raw of (scope.symbols ?? []) as readonly unknown[]) {
    if (typeof raw === "string") {
      const up = raw.trim().toUpperCase();
      if (!up) continue;
      count += 1;
      const prefix = up.includes(":") ? up.split(":", 1)[0] : "";
      const isPerp = looksLikePerpSymbol(up);
      if (isPerp) hasPerp = true;
      else hasNonPerp = true;
      const isCn = CN_VENUES.has(prefix) || up.endsWith(".SH") || up.endsWith(".SS") || up.endsWith(".SZ") || up.endsWith(".BJ");
      if (isCn) hasCn = true;
      if (HK_VENUES.has(prefix) || up.endsWith(".HK") || up === "^HSI" || up === "^HSCE" || up === "^HSTECH") hasHk = true;
      if (TW_VENUES.has(prefix) || up.endsWith(".TW") || up.endsWith(".TWO") || up === "^TWII") hasTw = true;
      const isFxOrMt5 = prefix === "FX" || prefix.startsWith("MT5") || up.endsWith("=X");
      const isCryptoSpot = !isPerp && !isFxOrMt5 && ((Boolean(prefix) && NON_EQUITY_VENUES.has(prefix)) || up.includes("/"));
      const isCryptoOrFx = isPerp || isFxOrMt5 || isCryptoSpot;
      if (!isCn && !isCryptoSpot) hasNonAutoLongOnly = true;
      if (!isCryptoOrFx) hasNonCryptoOrFx = true;
      if (!isFxOrMt5) hasNonFxOrCfd = true;
      if (!isCryptoOrFx && !up.endsWith("=F") && !up.startsWith("^")) hasEquity = true;
      continue;
    }
    const inst = extractInstrumentRecord(raw);
    if (!inst) continue;
    count += 1;
    const mt = String(inst.marketType ?? "").toLowerCase();
    const ac = String(inst.assetClass ?? "").toLowerCase();
    const venue = String(inst.venueId ?? "").toUpperCase();
    const sym = String(inst.symbol ?? inst.displaySymbol ?? "").toUpperCase();
    const isPerp = mt === "swap" || mt === "perpetual" || mt === "perp" || ac === "crypto_perp" || (!mt && looksLikePerpSymbol(sym));
    if (isPerp) hasPerp = true;
    else hasNonPerp = true;
    const isCn = CN_VENUES.has(venue) || sym.endsWith(".SH") || sym.endsWith(".SS") || sym.endsWith(".SZ") || sym.endsWith(".BJ");
    if (isCn) hasCn = true;
    if (HK_VENUES.has(venue) || sym.endsWith(".HK") || sym === "^HSI" || sym === "^HSCE" || sym === "^HSTECH") hasHk = true;
    if (TW_VENUES.has(venue) || sym.endsWith(".TW") || sym.endsWith(".TWO") || sym === "^TWII") hasTw = true;
    const isFxOrMt5 = ac === "fx" || ac === "forex" || ac === "precious_metal" || ac === "cfd" || venue === "FX" || venue.startsWith("MT5") || sym.endsWith("=X");
    const isCryptoSpot = !isPerp && !isFxOrMt5 && (ac === "crypto" || NON_EQUITY_VENUES.has(venue) || sym.includes("/"));
    const isCryptoOrFx = isPerp || isFxOrMt5 || isCryptoSpot;
    if (!isCn && !isCryptoSpot) hasNonAutoLongOnly = true;
    if (!isCryptoOrFx) hasNonCryptoOrFx = true;
    if (!isFxOrMt5) hasNonFxOrCfd = true;
    const isNonEquity = NON_EQUITY_ASSET_CLASSES.has(ac) || mt === "swap" || mt === "cfd" || mt === "future" || mt === "option" || isCryptoOrFx;
    if (!isNonEquity) hasEquity = true;
  }
  return {
    hasPerp,
    hasCn,
    hasStampDutyMarket: hasCn || hasHk || hasTw,
    hasPriceLimitMarket: hasCn || hasTw,
    hasEquity,
    isPurePerp: hasPerp && !hasNonPerp,
    isAutoLongOnlyMarket: !hasNonAutoLongOnly && count > 0,
    isPureCryptoOrFx: !hasNonCryptoOrFx && count > 0,
    isPureFxOrCfd: !hasNonFxOrCfd && count > 0,
    resolved: count > 0,
  };
}

/** Hide Short borrow when running long-only, pure perp (funding applies), or auto mode on CN/Crypto Spot (long-only). */
export function shouldShowSignalShortBorrow(
  portfolioMode: string | undefined,
  flags: SignalUniverseFlags,
): boolean {
  const mode = portfolioMode || "auto";
  if (mode === "long_only") return false;
  if (flags.isPurePerp) return false;
  if (mode === "auto" && flags.isAutoLongOnlyMarket) return false;
  return true;
}
