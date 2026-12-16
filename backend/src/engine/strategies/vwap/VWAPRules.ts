export const VWAP_STRATEGY_MANIFEST = {
  id: 'VWAP',
  name: 'VWAP Strategy',
  description: 'An institutional-style strategy evaluating price relative to Volume Weighted Average Price (VWAP) as fair value.',
  version: '1.0.0',
  classification: 'VWAP',
  riskProfile: 'Medium',
  supportedTimeframes: ['15m', '1h', '4h'],
  entryTimeframes: ['15m', '1h', '4h'],
  dataTimeframes: ['1m', '5m', '15m', '1h', '4h'],
  shadowTimeframes: ['5m'],
  author: 'System'
};
