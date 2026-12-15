export type RiskMode = 'ATR' | 'PERCENTAGE';

export interface RiskParameters {
  accountRiskPercent?: number; // Optional legacy parameter (inert in Model A)
  maxExposureLimit: number; // Maximum order size in base currency/percentage of portfolio
  riskMode?: RiskMode; // Defaults to 'ATR' when omitted for strict backward compatibility
  atrStopLossMultiplier: number; // e.g. 1.5 (ATR mode)
  atrTakeProfitMultiplier: number; // e.g. 2.0 (Authoritative Model A ATR mode: TP Distance = ATR * atrTakeProfitMultiplier)
  stopLossPercent?: number; // e.g. 1.5 (PERCENTAGE mode: 0.5 to 5.0)
  takeProfitPercent?: number; // e.g. 3.0 (PERCENTAGE mode: 1.0 to 15.0)
  /** Opt-in Phase 1C maximum dollar risk per trade in USDT. Strictly NULL/undefined (OFF) by default. */
  maxRiskPerTradeUsdt?: number | null;
  /** Configurable estimated round-trip fee rate fallback used ONLY if exchange fee-rate query is unavailable. */
  estimatedFallbackRoundTripFeeRate?: number;
  /** Configurable estimated stop-market slippage buffer rate for pre-trade risk sizing. */
  estimatedSlippageBufferRate?: number;
  riskRewardRatio?: number; // @deprecated Legacy migration fallback only; does not participate in Model A calculations
}


