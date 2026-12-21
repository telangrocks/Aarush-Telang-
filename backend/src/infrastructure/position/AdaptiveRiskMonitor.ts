import type { RiskDecision } from '../../engine/regime/RiskProtectionDecisions';
import { AdaptiveProtectionRepository, type RiskGenerationState } from './AdaptiveProtectionRepository';
import { AdaptiveProtectionCoordinator } from './AdaptiveProtectionCoordinator';

export const RISK_MONITOR_OPPORTUNITY_MS = 15_000;
export const RISK_MONITOR_P95_TARGET_MS = 30_000;
export const RISK_MONITOR_P99_TARGET_MS = 60_000;

export function nextRiskOpportunity(now: number): number {
  return (Math.floor(now / RISK_MONITOR_OPPORTUNITY_MS) + 1) * RISK_MONITOR_OPPORTUNITY_MS;
}
export interface AdaptiveEvaluationPort {
  /** Return null when market evidence, ownership or policy is unavailable. */
  evaluate(state: RiskGenerationState): Promise<RiskDecision | null>;
}
export interface MonitorLimits {
  readonly pageSize: number;
  readonly maxPagesPerRun: number;
  readonly concurrency?: number;
}
/**
 * Bounded due-work runner. The owning alarm must schedule the next opportunity
 * without overriding recovery work. No scheduler or trading route is enabled here.
 */
export class AdaptiveRiskMonitor {
  private running = false;
  private readonly latencies: number[] = [];
  constructor(private readonly repository: AdaptiveProtectionRepository,
    private readonly coordinator: AdaptiveProtectionCoordinator,
    private readonly evaluation: AdaptiveEvaluationPort,
    private readonly limits: MonitorLimits, private readonly clock: () => number) {
    if (![limits.pageSize, limits.maxPagesPerRun, limits.concurrency ?? 1]
      .every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('Invalid monitor limits');
  }
  /** Due time to completed evaluation, including queueing and exchange reads. */
  timing(): { samples: number; p95Ms: number | null; p99Ms: number | null; withinTargets: boolean | null } {
    if (!this.latencies.length) return { samples: 0, p95Ms: null, p99Ms: null, withinTargets: null };
    const sorted = [...this.latencies].sort((a, b) => a - b);
    const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1];
    const p95Ms = percentile(0.95), p99Ms = percentile(0.99);
    return { samples: sorted.length, p95Ms, p99Ms,
      withinTargets: p95Ms <= RISK_MONITOR_P95_TARGET_MS && p99Ms <= RISK_MONITOR_P99_TARGET_MS };
  }
  private async process(state: RiskGenerationState, halted: boolean): Promise<boolean> {
    try {
      await this.coordinator.reconcile(state.identity.key);
      if (halted) return true;
      const fresh = await this.repository.get(state.identity.key);
      if (!fresh || fresh.status !== 'MONITORING' || fresh.pending) return true;
      const decision = await this.evaluation.evaluate(fresh);
      if (!decision || decision.policyVersion !== fresh.identity.policyVersion) return true;
      await this.coordinator.propose(fresh.identity.key, {
        generation: fresh.identity.generation, expectedVersion: fresh.version,
        policyVersion: decision.policyVersion, stopLoss: decision.stopLoss, takeProfit: decision.takeProfit,
      });
      return true;
    } catch { return false; }
    finally {
      this.latencies.push(Math.max(0, this.clock() - state.dueAt));
      if (this.latencies.length > 2048) this.latencies.shift();
    }
  }
  async run(halted: boolean): Promise<{ processed: number; errors: number; continuation: boolean; busy: boolean }> {
    if (this.running) return { processed: 0, errors: 0, continuation: false, busy: true };
    this.running = true;
    let processed = 0, errors = 0, cursor: string | undefined;
    try {
      cursor = await this.repository.getScanCursor();
      for (let page = 0; page < this.limits.maxPagesPerRun; page++) {
        const batch = await this.repository.scanDue(this.clock(), cursor, this.limits.pageSize);
        let index = 0;
        const worker = async () => {
          while (index < batch.due.length) {
            const state = batch.due[index++];
            processed++;
            if (!await this.process(state, halted)) errors++;
          }
        };
        await Promise.all(Array.from({ length: Math.min(this.limits.concurrency ?? 1, batch.due.length) }, worker));
        cursor = batch.nextCursor;
        await this.repository.setScanCursor(cursor);
        if (!cursor) return { processed, errors, continuation: false, busy: false };
      }
      return { processed, errors, continuation: Boolean(cursor), busy: false };
    } finally { this.running = false; }
  }
}
