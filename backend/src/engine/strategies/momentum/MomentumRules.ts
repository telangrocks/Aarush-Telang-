export const MOMENTUM_STRATEGY_MANIFEST = {
  id: 'Momentum',
  name: 'Momentum Strategy',
  version: '1.0.0',
  description: 'A trend-following strategy designed to capture momentum in established directional trends using MACD, RSI, and EMAs.',
  author: 'System',
  requiredIndicators: ['EMA', 'RSI', 'MACD', 'ATR', 'Volume'],
  supportedTimeframes: ['5m', '15m', '1h', '4h'],
  entryTimeframes: ['5m', '15m', '1h', '4h'],
  dataTimeframes: ['1m', '5m', '15m', '1h', '4h'],
  shadowTimeframes: ['5m'],
  minimumCandles: 201,
  classification: 'Trend Following',
  riskProfile: 'Medium-High'
};
