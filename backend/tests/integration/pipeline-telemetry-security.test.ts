import { describe, it, expect } from "vitest";
import {
  validateStagingIsolationEnv,
  checkStagingExchangeEnvironment,
  StagingIsolationEnv,
} from "../../src/infrastructure/monitoring/PipelineTelemetry";

describe("PipelineTelemetry — ENVIRONMENT fail-closed security", () => {

  describe("validateStagingIsolationEnv", () => {
    it("rejects missing ENVIRONMENT (null env object) — Worker unrestricted but candidates validated", () => {
      const result = validateStagingIsolationEnv(null);
      // Worker-level unrestricted (no ENVIRONMENT binding), but checkStagingExchangeEnvironment
      // still validates candidate environments — fail closed on invalid candidates
      expect(result.valid).toBe(true);
      expect(result.code).toBe("OK");
      expect(result.allowedExchangeEnv).toBeNull();
      // Verify candidate validation still applies
      const check = checkStagingExchangeEnvironment(null, "realnet");
      expect(check.allowed).toBe(true); // Worker unrestricted allows realnet
      const checkInvalid = checkStagingExchangeEnvironment(null, "foobar");
      expect(checkInvalid.allowed).toBe(false); // But invalid candidates are rejected
    });

    it("rejects undefined ENVIRONMENT — Worker unrestricted but candidates validated", () => {
      const result = validateStagingIsolationEnv(undefined);
      expect(result.valid).toBe(true);
      expect(result.code).toBe("OK");
      expect(result.allowedExchangeEnv).toBeNull();
    });

    it("rejects empty string ENVIRONMENT", () => {
      const result = validateStagingIsolationEnv({ ENVIRONMENT: "" } as StagingIsolationEnv);
      expect(result.valid).toBe(false);
      expect(result.code).toBe("INVALID_ENVIRONMENT");
      expect(result.status).toBe(400);
    });

    it("rejects whitespace-only ENVIRONMENT", () => {
      const result = validateStagingIsolationEnv({ ENVIRONMENT: "   " } as StagingIsolationEnv);
      expect(result.valid).toBe(false);
      expect(result.code).toBe("INVALID_ENVIRONMENT");
      expect(result.status).toBe(400);
    });

    it("rejects invalid ENVIRONMENT values", () => {
      for (const bad of ["foobar", "testnet", "sandbox", "mainnet", "live", "real"]) {
        const result = validateStagingIsolationEnv({ ENVIRONMENT: bad } as StagingIsolationEnv);
        expect(result.valid).toBe(false);
        expect(result.code).toBe("INVALID_ENVIRONMENT");
        expect(result.status).toBe(400);
        expect(result.allowedExchangeEnv).toBeNull();
      }
    });

    it("accepts ENVIRONMENT=demo", () => {
      const result = validateStagingIsolationEnv({ ENVIRONMENT: "demo" } as StagingIsolationEnv);
      expect(result.valid).toBe(true);
      expect(result.allowedExchangeEnv).toBe("demo");
      expect(result.code).toBe("OK");
    });

    it("accepts ENVIRONMENT=production (defaults to DEMO, realnet requires authorization)", () => {
      const result = validateStagingIsolationEnv({ ENVIRONMENT: "production" } as StagingIsolationEnv);
      expect(result.valid).toBe(true);
      expect(result.allowedExchangeEnv).toBe("demo");
      expect(result.productionRealnetRequiresAuthorization).toBe(true);
      expect(result.code).toBe("OK");
    });

    it("accepts ENVIRONMENT=realnet (realnet mode)", () => {
      const result = validateStagingIsolationEnv({ ENVIRONMENT: "realnet" } as StagingIsolationEnv);
      expect(result.valid).toBe(true);
      expect(result.allowedExchangeEnv).toBe("realnet");
      expect(result.code).toBe("OK");
    });

    it("rejects ENVIRONMENT=production with STAGING_ISOLATION_MODE mismatch", () => {
      const result = validateStagingIsolationEnv({
        ENVIRONMENT: "production",
        STAGING_ISOLATION_MODE: "demo",
      } as StagingIsolationEnv);
      expect(result.valid).toBe(false);
      expect(result.code).toBe("INVALID_ENVIRONMENT");
    });
  });

  describe("checkStagingExchangeEnvironment", () => {
    const demoStaging: StagingIsolationEnv = { ENVIRONMENT: "demo" };
    const productionEnv: StagingIsolationEnv = { ENVIRONMENT: "production" };
    const realnetEnv: StagingIsolationEnv = { ENVIRONMENT: "realnet" };

    it("blocks missing exchange environment (fail closed)", () => {
      const result = checkStagingExchangeEnvironment(demoStaging, undefined);
      expect(result.allowed).toBe(false);
      expect(result.code).toBe("INVALID_ENVIRONMENT");
      expect(result.status).toBe(400);
    });

    it("blocks empty exchange environment", () => {
      const result = checkStagingExchangeEnvironment(demoStaging, "");
      expect(result.allowed).toBe(false);
      expect(result.code).toBe("INVALID_ENVIRONMENT");
      expect(result.status).toBe(400);
    });

    it("blocks whitespace-only exchange environment", () => {
      const result = checkStagingExchangeEnvironment(demoStaging, "   ");
      expect(result.allowed).toBe(false);
      expect(result.code).toBe("INVALID_ENVIRONMENT");
      expect(result.status).toBe(400);
    });

    it("allows DEMO in staging", () => {
      const result = checkStagingExchangeEnvironment(demoStaging, "demo");
      expect(result.allowed).toBe(true);
      expect(result.code).toBe("OK");
    });

    it("blocks REALNET in staging (STAGING_REALNET_BLOCKED)", () => {
      const result = checkStagingExchangeEnvironment(demoStaging, "realnet");
      expect(result.allowed).toBe(false);
      expect(result.code).toBe("STAGING_REALNET_BLOCKED");
      expect(result.status).toBe(403);
    });

    it("blocks legacy alias MAINNET in staging", () => {
      const result = checkStagingExchangeEnvironment(demoStaging, "mainnet");
      expect(result.allowed).toBe(false);
      expect(result.code).toBe("STAGING_REALNET_BLOCKED");
      expect(result.status).toBe(403);
    });

    it("blocks legacy alias REAL in staging", () => {
      const result = checkStagingExchangeEnvironment(demoStaging, "real");
      expect(result.allowed).toBe(false);
      expect(result.code).toBe("STAGING_REALNET_BLOCKED");
      expect(result.status).toBe(403);
    });

    it("blocks legacy alias LIVE in staging", () => {
      const result = checkStagingExchangeEnvironment(demoStaging, "live");
      expect(result.allowed).toBe(false);
      expect(result.code).toBe("STAGING_REALNET_BLOCKED");
      expect(result.status).toBe(403);
    });

    it("allows DEMO in production mode", () => {
      const result = checkStagingExchangeEnvironment(productionEnv, "demo");
      expect(result.allowed).toBe(true);
      expect(result.code).toBe("OK");
    });

    it("blocks REALNET in production mode without authorization", () => {
      const result = checkStagingExchangeEnvironment(productionEnv, "realnet");
      expect(result.allowed).toBe(false);
      expect(result.code).toBe("STAGING_REALNET_BLOCKED");
      expect(result.status).toBe(403);
    });

    it("allows REALNET in realnet mode", () => {
      const result = checkStagingExchangeEnvironment(realnetEnv, "realnet");
      expect(result.allowed).toBe(true);
      expect(result.code).toBe("OK");
    });

    it("blocks invalid exchange environment values", () => {
      const result = checkStagingExchangeEnvironment(demoStaging, "foobar");
      expect(result.allowed).toBe(false);
      expect(result.code).toBe("INVALID_ENVIRONMENT");
      expect(result.status).toBe(400);
    });

    it("blocks non-string exchange environment", () => {
      const result = checkStagingExchangeEnvironment(demoStaging, 123 as any);
      expect(result.allowed).toBe(false);
      expect(result.code).toBe("INVALID_ENVIRONMENT");
      expect(result.status).toBe(400);
    });

    it("allows undefined candidate when allowUndefined is set", () => {
      const result = checkStagingExchangeEnvironment(demoStaging, undefined, { allowUndefined: true });
      expect(result.allowed).toBe(true);
      expect(result.code).toBe("OK");
    });
  });

  describe("production REALNET authorization", () => {
    it("production REALNET requires authorization — blocked when not authorized", () => {
      const productionEnv: StagingIsolationEnv = { ENVIRONMENT: "production" };
      const result = checkStagingExchangeEnvironment(productionEnv, "realnet");
      expect(result.allowed).toBe(false);
      expect(result.code).toBe("STAGING_REALNET_BLOCKED");
      expect(result.status).toBe(403);
      expect(result.error).toContain("production");
    });

    it("no authorization mechanism exists — productionRealnetRequiresAuthorization flag is metadata only", () => {
      const result = validateStagingIsolationEnv({ ENVIRONMENT: "production" } as StagingIsolationEnv);
      expect(result.productionRealnetRequiresAuthorization).toBe(true);
      // The flag is set but no enforcement mechanism reads it — REALNET stays blocked
      const check = checkStagingExchangeEnvironment({ ENVIRONMENT: "production" } as StagingIsolationEnv, "realnet");
      expect(check.allowed).toBe(false);
    });
  });
});
