import { describe, it, expect, vi, beforeEach } from 'vitest';
import { sign } from 'hono/jwt';
import app from '../../src/index';
import {
  checkStagingExchangeEnvironment,
  validateStagingIsolationEnv,
} from '../../src/infrastructure/monitoring/PipelineTelemetry';
import { ExchangeRoutingResolver } from '../../src/exchanges/routing/ExchangeRoutingResolver';
import { normalizeEnvironment } from '../../src/utils/environment';

function createMockBackendD1() {
  return {
    prepare: (_sql: string) => ({
      bind: (..._args: unknown[]) => ({
        first: async () => null,
        all: async () => ({ results: [] }),
        run: async () => ({ success: true, meta: { changes: 1 } }),
      }),
      first: async () => null,
      all: async () => ({ results: [] }),
      run: async () => ({ success: true, meta: { changes: 1 } }),
    }),
  } as unknown as D1Database;
}

function stagingDemoEnv(): any {
  return {
    DB: createMockBackendD1(),
    JWT_SECRET: 'backend-test-secret-0123456789abcdef',
    ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    RESEND_API_KEY: 're_test_key_placeholder',
    ALLOWED_ORIGINS: 'https://cryptopulse-monitoring.pages.dev',
    ENVIRONMENT: 'demo',
    STAGING_ISOLATION_MODE: 'demo',
  };
}

function productionEnv(): any {
  return {
    DB: createMockBackendD1(),
    JWT_SECRET: 'backend-test-secret-0123456789abcdef',
    ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    RESEND_API_KEY: 're_test_key_placeholder',
    ALLOWED_ORIGINS: 'https://cryptopulse-monitoring.pages.dev',
    ENVIRONMENT: 'production',
  };
}

const userJwt = async (env: any) => {
  return await sign(
    { sub: 'usr_test_123', email: 'u@example.com', exp: Math.floor(Date.now() / 1000) + 3600 },
    env.JWT_SECRET,
    'HS256'
  );
};

describe('Demo/Realnet Staging Isolation — Unit Tests', () => {
  describe('validateStagingIsolationEnv', () => {
    it('staging demo config is valid', () => {
      const result = validateStagingIsolationEnv({ ENVIRONMENT: 'demo', STAGING_ISOLATION_MODE: 'demo' });
      expect(result.isStaging).toBe(true);
      expect(result.valid).toBe(true);
      expect(result.allowedExchangeEnv).toBe('demo');
    });

    it('production config is production isolation mode (demo only)', () => {
      const result = validateStagingIsolationEnv({ ENVIRONMENT: 'production' });
      expect(result.isStaging).toBe(true);
      expect(result.valid).toBe(true);
      expect(result.allowedExchangeEnv).toBe('demo');
      expect(result.productionRealnetRequiresAuthorization).toBe(true);
    });

    it('staging realnet config is valid (explicit testnet-style support)', () => {
      const result = validateStagingIsolationEnv({ ENVIRONMENT: 'realnet', STAGING_ISOLATION_MODE: 'realnet' });
      expect(result.isStaging).toBe(true);
      expect(result.valid).toBe(true);
      expect(result.allowedExchangeEnv).toBe('realnet');
    });

    it('staging with invalid isolation mode fails closed', () => {
      const result = validateStagingIsolationEnv({ ENVIRONMENT: 'demo', STAGING_ISOLATION_MODE: 'realnet' });
      expect(result.valid).toBe(false);
      expect(result.isStaging).toBe(true);
    });
  });

  describe('checkStagingExchangeEnvironment', () => {
    const demoStaging = { ENVIRONMENT: 'demo', STAGING_ISOLATION_MODE: 'demo' };

    it('staging + demo → allowed', () => {
      const result = checkStagingExchangeEnvironment(demoStaging, 'demo');
      expect(result.allowed).toBe(true);
      expect(result.code).toBe('OK');
    });

    it('staging + realnet → rejected', () => {
      const result = checkStagingExchangeEnvironment(demoStaging, 'realnet');
      expect(result.allowed).toBe(false);
      expect(result.code).toBe('STAGING_REALNET_BLOCKED');
      expect(result.status).toBe(403);
    });

    it('staging + mainnet → rejected', () => {
      const result = checkStagingExchangeEnvironment(demoStaging, 'mainnet');
      expect(result.allowed).toBe(false);
      expect(result.code).toBe('STAGING_REALNET_BLOCKED');
    });

    it('staging + missing → rejected', () => {
      const result = checkStagingExchangeEnvironment(demoStaging, undefined);
      expect(result.allowed).toBe(false);
      expect(result.code).toBe('INVALID_ENVIRONMENT');
    });

    it('staging + empty string → rejected', () => {
      const result = checkStagingExchangeEnvironment(demoStaging, '');
      expect(result.allowed).toBe(false);
      expect(result.code).toBe('INVALID_ENVIRONMENT');
    });

    it('staging + invalid → rejected', () => {
      const result = checkStagingExchangeEnvironment(demoStaging, 'garbage');
      expect(result.allowed).toBe(false);
      expect(result.code).toBe('INVALID_ENVIRONMENT');
    });

    it('production + demo → allowed', () => {
      const result = checkStagingExchangeEnvironment({ ENVIRONMENT: 'production' }, 'demo');
      expect(result.allowed).toBe(true);
    });

    it('production + realnet → blocked (no explicit REALNET authorization)', () => {
      const result = checkStagingExchangeEnvironment({ ENVIRONMENT: 'production' }, 'realnet');
      expect(result.allowed).toBe(false);
      expect(result.code).toBe('STAGING_REALNET_BLOCKED');
      expect(result.status).toBe(403);
    });

    it('no env → not staging, allowed (pre-existing behavior)', () => {
      const result = checkStagingExchangeEnvironment(undefined, 'realnet');
      expect(result.allowed).toBe(true);
    });
  });

  describe('ExchangeRoutingResolver', () => {
    it('demo REST → api-demo.bybit.com', () => {
      const url = ExchangeRoutingResolver.getRestUrl({ exchange: 'bybit', environment: 'demo' });
      expect(url).toBe('https://api-demo.bybit.com');
    });

    it('realnet REST → api.bybit.com', () => {
      const url = ExchangeRoutingResolver.getRestUrl({ exchange: 'bybit', environment: 'realnet' });
      expect(url).toBe('https://api.bybit.com');
    });

    it('demo WebSocket → stream-demo.bybit.com', () => {
      const url = ExchangeRoutingResolver.getBybitWebSocketUrl('demo', 'linear');
      expect(url).toBe('wss://stream-demo.bybit.com/v5/public/linear');
    });

    it('realnet WebSocket → stream.bybit.com', () => {
      const url = ExchangeRoutingResolver.getBybitWebSocketUrl('realnet', 'linear');
      expect(url).toBe('wss://stream.bybit.com/v5/public/linear');
    });

    it('no testnet environment supported', () => {
      const normalized = normalizeEnvironment('testnet');
      expect(normalized).toBeNull();
    });
  });
});

describe('Demo/Realnet Staging Isolation — Handler Integration Tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('handleValidateExchange', () => {
    it('staging + demo → allowed (passes middleware guard)', async () => {
      const token = await userJwt(stagingDemoEnv());
      const res = await app.fetch(
        new Request('https://staging.local/api/exchange/validate', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            exchangeName: 'bybit',
            environment: 'demo',
            apiKey: 'testKey',
            apiSecret: 'testSecret',
          }),
        }),
        stagingDemoEnv()
      );
      // Should NOT be rejected by staging guard (may fail later on credential validation, but not 403)
      expect(res.status).not.toBe(403);
      const body = (await res.json()) as any;
      expect(body.code).not.toBe('STAGING_REALNET_BLOCKED');
    }, 30000);

    it('staging + realnet → rejected before provider creation', async () => {
      const token = await userJwt(stagingDemoEnv());
      const res = await app.fetch(
        new Request('https://staging.local/api/exchange/validate', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            exchangeName: 'bybit',
            environment: 'realnet',
            apiKey: 'testKey',
            apiSecret: 'testSecret',
          }),
        }),
        stagingDemoEnv()
      );
      expect(res.status).toBe(403);
      const body = (await res.json()) as any;
      expect(body.code).toBe('STAGING_REALNET_BLOCKED');
    });

    it('staging + missing environment → rejected', async () => {
      const token = await userJwt(stagingDemoEnv());
      const res = await app.fetch(
        new Request('https://staging.local/api/exchange/validate', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            exchangeName: 'bybit',
            apiKey: 'testKey',
            apiSecret: 'testSecret',
          }),
        }),
        stagingDemoEnv()
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as any;
      expect(body.code).toBe('INVALID_ENVIRONMENT');
    });

    it('staging + mainnet → rejected', async () => {
      const token = await userJwt(stagingDemoEnv());
      const res = await app.fetch(
        new Request('https://staging.local/api/exchange/validate', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            exchangeName: 'bybit',
            environment: 'mainnet',
            apiKey: 'testKey',
            apiSecret: 'testSecret',
          }),
        }),
        stagingDemoEnv()
      );
      expect(res.status).toBe(403);
      const body = (await res.json()) as any;
      expect(body.code).toBe('STAGING_REALNET_BLOCKED');
    });

    it('production + demo → allowed', async () => {
      const token = await userJwt(productionEnv());
      const res = await app.fetch(
        new Request('https://api.local/api/exchange/validate', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            exchangeName: 'bybit',
            environment: 'demo',
            apiKey: 'testKey',
            apiSecret: 'testSecret',
          }),
        }),
        productionEnv()
      );
      expect(res.status).not.toBe(403);
    }, 30000);

    it('production + realnet → rejected before provider creation', async () => {
      const token = await userJwt(productionEnv());
      const res = await app.fetch(
        new Request('https://api.local/api/exchange/validate', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            exchangeName: 'bybit',
            environment: 'realnet',
            apiKey: 'testKey',
            apiSecret: 'testSecret',
          }),
        }),
        productionEnv()
      );
      expect(res.status).toBe(403);
      const body = (await res.json()) as any;
      expect(body.code).toBe('STAGING_REALNET_BLOCKED');
    }, 30000);
  });

  describe('handleConnectExchange', () => {
    it('staging + demo → allowed (passes middleware guard)', async () => {
      const token = await userJwt(stagingDemoEnv());
      const res = await app.fetch(
        new Request('https://staging.local/api/exchange/connect', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            exchangeName: 'bybit',
            environment: 'demo',
            apiKey: 'testKey',
            apiSecret: 'testSecret',
          }),
        }),
        stagingDemoEnv()
      );
      expect(res.status).not.toBe(403);
    }, 30000);

    it('staging + realnet → rejected before provider creation', async () => {
      const token = await userJwt(stagingDemoEnv());
      const res = await app.fetch(
        new Request('https://staging.local/api/exchange/connect', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            exchangeName: 'bybit',
            environment: 'realnet',
            apiKey: 'testKey',
            apiSecret: 'testSecret',
          }),
        }),
        stagingDemoEnv()
      );
      expect(res.status).toBe(403);
      const body = (await res.json()) as any;
      expect(body.code).toBe('STAGING_REALNET_BLOCKED');
    });

    it('staging + missing environment → rejected', async () => {
      const token = await userJwt(stagingDemoEnv());
      const res = await app.fetch(
        new Request('https://staging.local/api/exchange/connect', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            exchangeName: 'bybit',
            apiKey: 'testKey',
            apiSecret: 'testSecret',
          }),
        }),
        stagingDemoEnv()
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as any;
      expect(body.code).toBe('INVALID_ENVIRONMENT');
    });

    it('production + demo → allowed', async () => {
      const token = await userJwt(productionEnv());
      const res = await app.fetch(
        new Request('https://api.local/api/exchange/connect', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            exchangeName: 'bybit',
            environment: 'demo',
            apiKey: 'testKey',
            apiSecret: 'testSecret',
          }),
        }),
        productionEnv()
      );
      expect(res.status).not.toBe(403);
    }, 30000);
  });

  describe('No environment fallback', () => {
    it('staging does not fall back from realnet to demo', () => {
      const result = checkStagingExchangeEnvironment(stagingDemoEnv(), 'realnet');
      expect(result.allowed).toBe(false);
    });

    it('staging does not fall back from missing to demo', () => {
      const result = checkStagingExchangeEnvironment(stagingDemoEnv(), undefined);
      expect(result.allowed).toBe(false);
    });

    it('staging does not fall back from invalid to demo', () => {
      const result = checkStagingExchangeEnvironment(stagingDemoEnv(), 'garbage');
      expect(result.allowed).toBe(false);
    });
  });
});
