export const MEAN_REVERSION_STRATEGY_MANIFEST = {
  id: 'MeanReversion',
  name: 'Mean Reversion Strategy',
  description: 'Identifies conditions where price is significantly separated from its mean with exhausted momentum, taking counter-trend positions back toward the baseline.',
  version: '1.0.0',
  classification: 'Mean Reversion',
  riskProfile: 'Medium',
  supportedTimeframes: ['5m', '15m', '1h', '4h'],
  entryTimeframes: ['5m', '15m', '1h', '4h'],
  dataTimeframes: ['1m', '5m', '15m', '1h', '4h'],
  shadowTimeframes: ['5m'],
  minimumCandles: 51,
  author: 'System'
};
