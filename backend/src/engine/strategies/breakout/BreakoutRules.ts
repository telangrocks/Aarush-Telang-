export const BREAKOUT_STRATEGY_MANIFEST = {
  id: 'Breakout',
  name: 'Breakout Strategy',
  description: 'Identifies strong momentum bursts crossing key support/resistance levels with volume and ATR expansion confirmation.',
  version: '1.0.0',
  classification: 'Breakout',
  riskProfile: 'Medium-High',
  supportedTimeframes: ['5m', '15m', '1h', '4h'],
  entryTimeframes: ['5m', '15m', '1h', '4h'],
  dataTimeframes: ['5m', '15m', '1h', '4h'],
  shadowTimeframes: ['15m'],
  minimumCandles: 35,
  author: 'System'
};
