import { describe, it, expect } from "vitest";
import {
  claimExit,
  isMinHoldSatisfied,
  isMaxHoldExceeded,
  buildExitIntentId,
  buildClientOrderId,
  EXIT_PRIORITY,
  DEFAULT_HOLDING_POLICY,
} from "../PositionHoldingManager";

describe("PositionHoldingManager", () => {
  it("allows first claim", () => {
    const pos: any = { status: "OPEN", exitPriority: null, exitReason: null, openedAt: 0 };
    const r = claimExit(pos, "TIME_HOLD", 1000);
    expect(r.claimed).toBe(true);
    expect(r.escalated).toBe(false);
  });

  it("escalates higher priority", () => {
    const pos: any = { status: "EXIT_REQUESTED", exitPriority: 6, exitReason: "TIME_HOLD", openedAt: 0 };
    const r = claimExit(pos, "EMERGENCY", 1000);
    expect(r.claimed).toBe(true);
    expect(r.escalated).toBe(true);
  });

  it("blocks lower priority", () => {
    const pos: any = { status: "EXIT_REQUESTED", exitPriority: 2, exitReason: "STOP_LOSS", openedAt: 0 };
    const r = claimExit(pos, "TIME_HOLD", 1000);
    expect(r.claimed).toBe(false);
  });

  it("blocks already closed", () => {
    const pos: any = { status: "CLOSED", exitPriority: null, exitReason: null, openedAt: 0 };
    const r = claimExit(pos, "EMERGENCY", 1000);
    expect(r.claimed).toBe(false);
  });

  it("minHold satisfied", () => {
    const pos: any = { openedAt: 0 };
    expect(isMinHoldSatisfied(pos, { minHoldMs: 1000, maxHoldMs: null, sessionAware: false, exitOnSignalReversal: false }, 2000)).toBe(true);
    expect(isMinHoldSatisfied(pos, { minHoldMs: 1000, maxHoldMs: null, sessionAware: false, exitOnSignalReversal: false }, 500)).toBe(false);
  });

  it("maxHold exceeded", () => {
    const pos: any = { openedAt: 0 };
    expect(isMaxHoldExceeded(pos, { minHoldMs: null, maxHoldMs: 1000, sessionAware: false, exitOnSignalReversal: false }, 2000)).toBe(true);
  });

  it("builds stable ids", () => {
    expect(buildExitIntentId("p1", "TIME_HOLD")).toBe("exit-p1-TIME_HOLD");
    expect(buildClientOrderId("p1", "exit-p1-TIME_HOLD")).toBe("EXIT-p1-exit-p1-TIME_HOLD");
  });

  it("default policy disabled", () => {
    expect(DEFAULT_HOLDING_POLICY.minHoldMs).toBeNull();
    expect(DEFAULT_HOLDING_POLICY.maxHoldMs).toBeNull();
  });
});
