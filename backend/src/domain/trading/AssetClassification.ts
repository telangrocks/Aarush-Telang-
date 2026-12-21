/**
 * Canonical Asset Classification & Filtering Engine
 *
 * Single authoritative source of truth for asset classification across CryptoPulse:
 * - Stablecoin filtering
 * - Leveraged / inverse token filtering
 * - Commodity instrument filtering (ISO 4217 precious metals & energy linear contracts)
 * - TradFi equity & ETF filtering (Tokenized US stocks, leveraged & traditional ETFs)
 *
 * Preserves dynamic discovery: No whitelist of native crypto tokens is used.
 * Native crypto tokens (BTC, ETH, SOL, NEAR, ZEC, etc.) remain eligible.
 */

export const STABLECOINS: ReadonlySet<string> = new Set([
  'USDT', 'USDC', 'BUSD', 'TUSD', 'FDUSD', 'DAI', 'USDP',
  'USDE', 'PYUSD', 'FRAX', 'USDD', 'GUSD', 'USDJ', 'EURT',
  'USDY', 'LUSD', 'CRVUSD',
]);

export const LEVERAGED_TOKEN_REGEX = /.*(2L|3L|4L|5L|10L|2S|3S|4S|5S|10S|UP|DOWN|BULL|BEAR)(USDT|USDC|DAI)?$/i;

/**
 * Commodity base assets explicitly excluded from Linear Perpetual universe.
 * Note: Bybit V5 Linear instruments classify commodities under category="linear"
 * and contractType="LinearPerpetual" alongside crypto. Therefore, commodity exclusion
 * is enforced by base asset identification.
 */
export const COMMODITY_BASE_ASSETS: ReadonlySet<string> = new Set([
  'XAU',   // Gold
  'XAG',   // Silver
  'XPT',   // Platinum
  'XPD',   // Palladium
  'USOIL', // WTI Crude Oil
  'BRENT', // Brent Crude Oil
  'BZ',    // Brent Crude Oil (Bybit linear ticker)
  'CL',    // WTI Crude Oil (Bybit linear ticker)
]);

/**
 * Exchange-reported non-crypto instrument types (e.g. Bybit V5 /v5/market/instruments-info
 * `symbolType` values: "stock", "ETF", "commodity", "forex").
 */
export const NON_CRYPTO_SYMBOL_TYPES: ReadonlySet<string> = new Set([
  'stock',
  'equity',
  'etf',
  'commodity',
  'forex',
  'fx',
  'index',
  'tradfi',
]);

/**
 * Suffixes explicitly used by exchanges for tokenized stock / TradFi contracts
 * (e.g. AMDSTOCKUSDT, ARTYSTOCKUSDT).
 */
const TRADFI_SYMBOL_SUFFIX_REGEX = /(STOCK|ETF)(USDT|USDC|USD)?$/i;

/**
 * TradFi equity and ETF base assets explicitly excluded from Linear Perpetual universe.
 * Serves as a defense-in-depth fallback when raw exchange instrument metadata (`symbolType`,
 * `marketRegion`, `underlyingTicker`) is not available to the caller.
 */
export const TRADFI_EQUITY_AND_ETF_BASE_ASSETS: ReadonlySet<string> = new Set([
  // High-cap & volatile tokenized equities
  'NVDA', 'TSLA', 'AAPL', 'MSFT', 'AMZN', 'GOOGL', 'GOOG', 'META',
  'COIN', 'MSTR', 'AMD', 'NFLX', 'PLTR', 'INTC', 'BABA', 'DIS',
  'MU', 'AVGO', 'ORCL', 'ARM', 'TSM', 'SMCI', 'SNDK', 'SKHYNIX',
  'HOOD', 'CRCL', 'UBER', 'SPOT', 'ABNB', 'CRWD', 'PANW', 'SHOP',
  'PYPL', 'JPM', 'GS', 'LLY', 'XOM', 'BA', 'WMT', 'COST', 'AMC', 'GME',
  'AAL', 'AMAT', 'QCOM', 'TXN', 'ASML', 'MRVL', 'ADBE', 'CRM', 'NOW',
  // Leveraged & traditional ETFs / Index perpetuals
  'SOXL', 'SOXS', 'QQQ', 'SPY', 'IWM', 'TQQQ', 'SQQQ', 'ARKK',
  'BITO', 'CONL', 'GLD', 'SLV', 'AMDL', 'DRAM', 'EWJ', 'EIDO',
  // Forex linear contracts
  'EURUSD', 'GBPUSD', 'USDJPY', 'USDBRL',
]);

export interface AssetInstrumentMetadata {
  symbolType?: string | null;
  marketRegion?: string | null;
  underlyingTicker?: string | null;
  info?: {
    symbolType?: string | null;
    marketRegion?: string | null;
    underlyingTicker?: string | null;
  } | null;
}

/**
 * Inspects exchange instrument metadata (e.g. Bybit V5 /v5/market/instruments-info)
 * to deterministically identify non-crypto TradFi contracts (stocks, ETFs, commodities, forex)
 * even for newly listed tickers not yet present in static fallback sets.
 */
export function isNonCryptoInstrumentMetadata(meta?: AssetInstrumentMetadata | null): boolean {
  if (!meta || typeof meta !== 'object') return false;

  const rawSymbolType = String(meta.symbolType ?? meta.info?.symbolType ?? '').trim().toLowerCase();
  if (rawSymbolType && NON_CRYPTO_SYMBOL_TYPES.has(rawSymbolType)) {
    return true;
  }

  const rawMarketRegion = String(meta.marketRegion ?? meta.info?.marketRegion ?? '').trim();
  if (rawMarketRegion.length > 0) {
    return true;
  }

  const rawUnderlyingTicker = String(meta.underlyingTicker ?? meta.info?.underlyingTicker ?? '').trim();
  if (rawUnderlyingTicker.length > 0) {
    return true;
  }

  return false;
}

const KNOWN_QUOTES = ['USDT', 'USDC', 'BUSD', 'USD', 'BTC', 'ETH', 'EUR', 'INR'] as const;

/**
 * Extracts canonical base asset from symbol string formatted as:
 * - "BTC/USDT" -> "BTC"
 * - "BTC-USDT" -> "BTC"
 * - "BTC_USDT" -> "BTC"
 * - "BTCUSDT"  -> "BTC"
 * - "NVDAUSDT" -> "NVDA"
 * - "SOXLUSDT" -> "SOXL"
 * - "XAUUSDT"  -> "XAU"
 */
export function extractBaseAsset(symbol: string): string {
  if (!symbol) return '';
  const clean = symbol.trim().toUpperCase();
  if (clean.includes('/')) return clean.split('/')[0];
  if (clean.includes('-')) return clean.split('-')[0];
  if (clean.includes('_')) return clean.split('_')[0];
  for (const q of KNOWN_QUOTES) {
    if (clean.endsWith(q) && clean.length > q.length) {
      return clean.slice(0, clean.length - q.length);
    }
  }
  return clean;
}

/**
 * Canonical exclusion predicate.
 * Returns true if an asset must be excluded from scanning, candidate pools, and execution.
 */
export function isExcludedAsset(symbolStr: string, instrumentMeta?: AssetInstrumentMetadata | null): boolean {
  if (!symbolStr) return true;

  // 0. Authoritative exchange instrument metadata (catches all 330+ Bybit stock/ETF/commodity/forex perps dynamically)
  if (isNonCryptoInstrumentMetadata(instrumentMeta)) {
    return true;
  }

  const clean = String(symbolStr).trim().toUpperCase();
  const base = extractBaseAsset(clean);

  // 1. Stablecoins
  if (STABLECOINS.has(clean) || STABLECOINS.has(base)) {
    return true;
  }

  // 2. Commodities (Gold, Silver, Platinum, Palladium, Oil)
  if (COMMODITY_BASE_ASSETS.has(base) || COMMODITY_BASE_ASSETS.has(clean)) {
    return true;
  }

  // 3. TradFi Equities, ETFs & Forex (Tokenized stocks, leveraged & traditional ETFs)
  if (
    TRADFI_EQUITY_AND_ETF_BASE_ASSETS.has(base) ||
    TRADFI_EQUITY_AND_ETF_BASE_ASSETS.has(clean) ||
    TRADFI_SYMBOL_SUFFIX_REGEX.test(clean) ||
    TRADFI_SYMBOL_SUFFIX_REGEX.test(base)
  ) {
    return true;
  }

  // 4. Leveraged / Inverse Tokens
  if (LEVERAGED_TOKEN_REGEX.test(clean) || LEVERAGED_TOKEN_REGEX.test(base)) {
    return true;
  }

  return false;
}
