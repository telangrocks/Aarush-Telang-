# Option A — Offline Replay: OLD (live TFs) vs NEW (target primary TF)

- Replay window (UTC): 2026-12-09T06:32:00.000Z .. 2026-12-16T06:32:00.000Z (last 7 days)
- Symbols: BTC/USDT, ETH/USDT, SOL/USDT, XRP/USDT, NEAR/USDT, ZEC/USDT, HYPE/USDT, STRK/USDT (USDT perpetuals, public Bybit 1m klines aggregated offline)
- Fees: 0.11% round trip per trade. Intraday: force close 23:30 IST; entries blocked at/after 23:30 IST.
- Full per-trade data: `replay-results.json` (same folder).

## Per-strategy results (all symbols combined)

| Strategy | Mode | TFs | Signals | Wins | Losses | TP exits | SL exits | Time exits | EOD exits | Win % | Total PnL % (after fees) | Avg hold (min) | Worst trade % |
|---|---|---|---|---|---|---|---|---|---|---|---|---|--|
| ScalperV2 | OLD | 5m/15m/1h/4h | 289 | 103 | 186 | 30 | 42 | 216 | 1 | 35.6 | -47.59 | 13.4 | -4.24 |
| ScalperV2 | NEW | 1m | 0 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0.00 | n/a | n/a |
| MeanReversion | OLD | 5m/15m/1h/4h | 106 | 42 | 64 | 28 | 58 | 16 | 4 | 39.6 | -6.60 | 50.7 | -2.45 |
| MeanReversion | NEW | 5m | 79 | 32 | 47 | 25 | 45 | 7 | 2 | 40.5 | 0.50 | 41.6 | -1.95 |
| VWAP | OLD | 15m/1h/4h | 48 | 22 | 26 | 12 | 18 | 16 | 2 | 45.8 | -5.30 | 73.3 | -2.88 |
| VWAP | NEW | 5m | 98 | 46 | 52 | 41 | 49 | 7 | 1 | 46.9 | -14.13 | 36.2 | -3.02 |
| Breakout | OLD | 5m/15m/1h/4h | 745 | 311 | 434 | 226 | 350 | 124 | 45 | 41.7 | -108.31 | 81.3 | -4.99 |
| Breakout | NEW | 15m | 326 | 130 | 196 | 55 | 115 | 127 | 29 | 39.9 | -67.00 | 126.6 | -5.04 |
| Momentum | OLD | 5m/15m/1h/4h | 571 | 266 | 305 | 196 | 251 | 87 | 37 | 46.6 | -67.30 | 76.6 | -4.54 |
| Momentum | NEW | 5m | 546 | 244 | 302 | 219 | 281 | 22 | 24 | 44.7 | -75.63 | 56.0 | -4.49 |

## Verdicts

- **ScalperV2**: OLD is better (OLD total -47.59% on 289 signals vs NEW total 0.00% on 0 signals; max hold 15m both modes)
- **MeanReversion**: NEW is better (OLD total -6.60% on 106 signals vs NEW total 0.50% on 79 signals; max hold 120m both modes)
- **VWAP**: OLD is better (OLD total -5.30% on 48 signals vs NEW total -14.13% on 98 signals; max hold 120m both modes)
- **Breakout**: NEW is better (OLD total -108.31% on 745 signals vs NEW total -67.00% on 326 signals; max hold 180m both modes)
- **Momentum**: OLD is better (OLD total -67.30% on 571 signals vs NEW total -75.63% on 546 signals; max hold 180m both modes)

## Notes / assumptions

- Strategies are the real production classes (`evaluate()` reused offline); snapshot = last 203 closed candles/TF (live window), signal-generation balance 1000 (PnL % is balance-independent).
- Entry at signal-candle close; SL/TP scanned on 1m candles (both hit in same 1m candle => SL assumed first). SL/TP levels are each strategy's own signal levels.
- Max-hold ceilings applied in BOTH modes (ScalperV2 15m, MeanReversion 2h, VWAP 2h, Breakout 3h, Momentum 3h) — the only OLD/NEW difference is the evaluated timeframe(s).
- One open position per strategy+symbol; raw signals arriving while in position are counted in JSON (`rawSignals`, `ignoredWhileInPosition`), not traded.
- ScalperV2 code only emits entries on 5m/15m (`ScalperV2Strategy.ts:227`); its 1m evaluate is skipped as provably no-signal (stateless strategy). Empirical check on BTC 1m: 1000 steps evaluated, 0 signals.
- Regime/arbitration/budget/safety gates are NOT replayed (offline signal replay only) — live results will differ where those gates filter signals.
- Total PnL % = sum of per-trade net % (no compounding, equal weight per trade).

## Per-symbol detail

### ScalperV2 — verdict: OLD is better

| Symbol | OLD signals | OLD PnL % | OLD win % | NEW signals | NEW PnL % | NEW win % |
|---|---|---|---|---|---|---|
| BTC/USDT | 38 | -3.97 | 44.7 | 0 | 0.00 | n/a |
| ETH/USDT | 22 | -1.59 | 45.5 | 0 | 0.00 | n/a |
| SOL/USDT | 32 | -6.97 | 18.8 | 0 | 0.00 | n/a |
| XRP/USDT | 19 | -0.09 | 47.4 | 0 | 0.00 | n/a |
| NEAR/USDT | 50 | -6.67 | 34.0 | 0 | 0.00 | n/a |
| ZEC/USDT | 38 | -6.02 | 31.6 | 0 | 0.00 | n/a |
| HYPE/USDT | 37 | -5.85 | 37.8 | 0 | 0.00 | n/a |
| STRK/USDT | 53 | -16.43 | 34.0 | 0 | 0.00 | n/a |

### MeanReversion — verdict: NEW is better

| Symbol | OLD signals | OLD PnL % | OLD win % | NEW signals | NEW PnL % | NEW win % |
|---|---|---|---|---|---|---|
| BTC/USDT | 17 | -5.49 | 17.6 | 12 | -2.70 | 25.0 |
| ETH/USDT | 11 | -0.77 | 45.5 | 8 | -0.29 | 37.5 |
| SOL/USDT | 10 | 1.52 | 60.0 | 7 | 3.21 | 71.4 |
| XRP/USDT | 12 | -0.17 | 41.7 | 9 | -1.33 | 33.3 |
| NEAR/USDT | 13 | -3.52 | 30.8 | 9 | -0.21 | 33.3 |
| ZEC/USDT | 15 | 0.98 | 46.7 | 11 | -0.81 | 45.5 |
| HYPE/USDT | 17 | 3.77 | 52.9 | 13 | 3.09 | 53.8 |
| STRK/USDT | 11 | -2.91 | 27.3 | 10 | -0.46 | 30.0 |

### VWAP — verdict: OLD is better

| Symbol | OLD signals | OLD PnL % | OLD win % | NEW signals | NEW PnL % | NEW win % |
|---|---|---|---|---|---|---|
| BTC/USDT | 3 | -0.57 | 66.7 | 8 | -0.72 | 50.0 |
| ETH/USDT | 6 | 0.94 | 66.7 | 11 | 1.17 | 72.7 |
| SOL/USDT | 6 | -3.06 | 33.3 | 11 | -2.23 | 27.3 |
| XRP/USDT | 6 | 0.47 | 33.3 | 12 | -0.78 | 41.7 |
| NEAR/USDT | 6 | -6.18 | 0.0 | 18 | -0.69 | 44.4 |
| ZEC/USDT | 10 | 1.35 | 50.0 | 12 | -0.87 | 50.0 |
| HYPE/USDT | 6 | 1.87 | 66.7 | 12 | 1.47 | 58.3 |
| STRK/USDT | 5 | -0.12 | 60.0 | 14 | -11.47 | 35.7 |

### Breakout — verdict: NEW is better

| Symbol | OLD signals | OLD PnL % | OLD win % | NEW signals | NEW PnL % | NEW win % |
|---|---|---|---|---|---|---|
| BTC/USDT | 88 | -1.49 | 50.0 | 41 | -0.70 | 48.8 |
| ETH/USDT | 100 | -14.70 | 40.0 | 42 | -8.41 | 33.3 |
| SOL/USDT | 88 | -18.68 | 35.2 | 42 | -13.37 | 38.1 |
| XRP/USDT | 97 | -14.75 | 40.2 | 44 | -8.61 | 40.9 |
| NEAR/USDT | 96 | -13.51 | 37.5 | 41 | -10.00 | 36.6 |
| ZEC/USDT | 87 | -7.64 | 43.7 | 37 | -4.42 | 43.2 |
| HYPE/USDT | 96 | -3.60 | 46.9 | 38 | -3.11 | 36.8 |
| STRK/USDT | 93 | -33.93 | 40.9 | 41 | -18.39 | 41.5 |

### Momentum — verdict: OLD is better

| Symbol | OLD signals | OLD PnL % | OLD win % | NEW signals | NEW PnL % | NEW win % |
|---|---|---|---|---|---|---|
| BTC/USDT | 70 | 3.25 | 62.9 | 66 | 3.04 | 62.1 |
| ETH/USDT | 72 | -8.93 | 50.0 | 65 | -4.20 | 50.8 |
| SOL/USDT | 72 | -9.52 | 40.3 | 71 | -13.86 | 36.6 |
| XRP/USDT | 68 | -11.05 | 44.1 | 63 | -7.10 | 44.4 |
| NEAR/USDT | 81 | -10.27 | 40.7 | 78 | -18.89 | 35.9 |
| ZEC/USDT | 70 | -4.69 | 45.7 | 69 | -9.75 | 42.0 |
| HYPE/USDT | 70 | -12.55 | 41.4 | 64 | -8.26 | 45.3 |
| STRK/USDT | 68 | -13.55 | 48.5 | 70 | -16.61 | 42.9 |

Generated 2026-12-16T06:32:57.624Z by replay-old-new.ts (offline, public klines only, no keys, no deployment).
