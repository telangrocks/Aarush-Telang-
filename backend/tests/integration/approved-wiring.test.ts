import { BackendDiagnosticSink } from '../../src/telemetry/BackendDiagnosticSink';
import { expect, it, vi, afterEach } from 'vitest';
import { MonitoringService } from '../../src/infrastructure/monitoring/MonitoringService';
import { StrategyOrchestrator } from '../../src/engine/orchestrator/StrategyOrchestrator';
import * as pipeline from '../../src/infrastructure/monitoring/PipelineTelemetry';

afterEach(() => {
  vi.restoreAllMocks();
  MonitoringService.getInstance().resetForTesting();
});

it('uses separate incident buckets and upserts if a cached unresolved row disappears', async () => {
  const mon = MonitoringService.getInstance();
  const calls: string[] = [];
  let changed = 1;
  const db = { prepare(sql: string) {
    return { bind: (...args: unknown[]) => ({ run: async () => {
      const op = sql.trim().split(/\s+/)[0];
      calls.push(op + ':' + args[op === 'UPDATE' ? 2 : 3]);
      return { success: true, meta: { changes: changed } };
    } }) };
  } } as unknown as D1Database;
  const clock = vi.spyOn(Date, 'now');
  const record = async (time: number) => {
    clock.mockReturnValue(time);
    await mon.recordEvent({ component: 'TradingBot', severity: 'WARNING', source: 'BOT',
      eventType: 'FINAL_DISPATCH_GATE', errorCode: 'HTF_CONFLICT', message: 'gate', evidence: { symbol: 'BTC' } }, { db });
  };
  await record(1799900);
  await record(1800100);
  await record(1801000);
  changed = 0;
  await record(1802000);
  expect(calls).toEqual(['INSERT:1', 'INSERT:2', 'UPDATE:2', 'UPDATE:2', 'INSERT:2']);
});

it.each([
  [['initial', 'Rejected: invalid risk class'], 'Rejected: invalid risk class | initial'],
  [['oldest', 'second', '', 'third', 'fourth'], 'fourth | third | second'],
  [[], 'NO_SIGNAL_CRITERIA_MET'],
  [['token=abcdefghijk'], 'token=[REDACTED]'],
])('surfaces sanitized existing reasons without changing the result %j', (reasoning, expected) => {
  const spy = vi.spyOn(pipeline, 'emitStageSpan').mockReturnValue(null);
  const result = { strategyId: 'Momentum', hasSignal: false, confidenceScore: 0, metadata: { reasoning } };
  const actual = (new StrategyOrchestrator() as any).evaluateWithTelemetry(
    { evaluate: () => result }, 'Momentum', '5m', 'BTC', { marketSnapshot: { candles: {} } });
  expect(actual.result).toBe(result);
  const summary = spy.mock.calls.find(([span]) => span.eventType === 'STRATEGY_EVALUATED')?.[0].outputSummary;
  expect(summary?.reason).toBe(expected);
  expect(summary).toMatchObject({
    gateName: 'StrategyOrchestrator', reasonCode: 'NO_SIGNAL_CRITERIA_MET',
    strategyId: 'Momentum', symbol: 'BTC', timeframe: '5m',
  });
});

it('keeps arbitration evidence while redacting credentials before buffering or recording', () => {
  const record = vi.spyOn(MonitoringService.getInstance(), 'recordEvent').mockResolvedValue(undefined);
  const sink = new BackendDiagnosticSink();
  sink.emit({
    userId: 'test', symbol: 'BTC/USDT', strategyId: 'Momentum', category: 'SAFETY',
    eventName: 'FINAL_DISPATCH_GATE', component: 'TradingBot', severity: 'WARN',
    payload: { gate: 'HTF_CONFLICT', gateName: 'DirectionalMtfArbitrator', timeframe: '15m',
      reason: 'Opposing direction token=abcdefghijk', password: 'never-forward-this' },
  });
  const event = record.mock.calls[0][0] as any;
  expect(event.errorCode).toBe('HTF_CONFLICT');
  expect(event.evidence).toMatchObject({
    gateName: 'DirectionalMtfArbitrator', reasonCode: 'HTF_CONFLICT', strategyId: 'Momentum',
    symbol: 'BTC/USDT', timeframe: '15m', reason: 'Opposing direction token=[REDACTED]',
  });
  expect(event.evidence).not.toHaveProperty('password');
});
