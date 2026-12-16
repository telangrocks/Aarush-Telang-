export const VWAP_STRATEGY_MANIFEST = {
  id: 'VWAP',
  name: 'VWAP Strategy',
  description: 'An institutional-style strategy evaluating price relative to Volume Weighted Average Price (VWAP) as fair value.',
  version: '1.0.0',
  classification: 'VWAP',
  riskProfile: 'Medium',
  supportedTimeframes: ['1m', '5m', '15m'],
  entryTimeframes: ['5m'],
  dataTimeframes: ['1m', '5m', '15m'],
  shadowTimeframes: ['5m'],
  minimumCandles: 200,
  author: 'System'
};
