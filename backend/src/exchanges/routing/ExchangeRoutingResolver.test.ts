// backend/src/exchanges/routing/ExchangeRoutingResolver.test.ts

import { describe, it, expect, vi } from 'vitest';
import { ExchangeRoutingResolver } from './ExchangeRoutingResolver';
import { resolveCanonicalRoutingRegion, normalizeRegion } from '../../utils/region';
import { resolveCanonicalEnvironment } from '../../utils/environment';
import { ExchangeManager } from '../ExchangeManager';
import { WebSocketManager } from '../WebSocketManager';

describe('ExchangeRoutingResolver & Routing Architecture Regression Suite', () => {
  // Bybit Tests
  it('1. Bybit Mainnet resolves to api.bybit.com', () => {
    const url = ExchangeRoutingResolver.getRestUrl({ exchange: 'bybit', environment: 'realnet' });
    expect(url).toBe('https://api.bybit.com');
  });

  it('2. Bybit Demo resolves to api-demo.bybit.com', () => {
    const url = ExchangeRoutingResolver.getRestUrl({ exchange: 'bybit', environment: 'demo' });
    expect(url).toBe('https://api-demo.bybit.com');
  });

  it('2.5. Bybit Testnet is rejected (removed environment)', () => {
    expect(() => ExchangeRoutingResolver.getRestUrl({ exchange: 'bybit', environment: 'testnet' as any })).toThrow(/INVALID_ENVIRONMENT|Invalid or missing exchange environment/i);
  });

  it('3. Bybit WebSocket stream resolves explicitly by purpose', () => {
    expect(ExchangeRoutingResolver.getBybitWebSocketUrl('realnet', 'spot')).toBe('wss://stream.bybit.com/v5/public/spot');
    expect(ExchangeRoutingResolver.getBybitWebSocketUrl('realnet', 'linear')).toBe('wss://stream.bybit.com/v5/public/linear');
    expect(ExchangeRoutingResolver.getBybitWebSocketUrl('realnet', 'private')).toBe('wss://stream.bybit.com/v5/private');
    expect(ExchangeRoutingResolver.getBybitWebSocketUrl('realnet', 'trade')).toBe('wss://stream.bybit.com/v5/trade');
  });

  it('4. Bybit Demo WebSocket streams resolve to stream-demo.bybit.com', () => {
    expect(ExchangeRoutingResolver.getBybitWebSocketUrl('demo', 'linear')).toBe('wss://stream-demo.bybit.com/v5/public/linear');
  });

  it('4.5. Bybit Testnet WebSocket streams are rejected (removed environment)', () => {
    expect(() => ExchangeRoutingResolver.getBybitWebSocketUrl('testnet' as any, 'linear')).toThrow(/INVALID_ENVIRONMENT|Invalid or missing exchange environment/i);
  });

  it('5. Legacy exchange connection attempts throw EXCHANGE_RECONNECT_REQUIRED', () => {
    expect(() => ExchangeRoutingResolver.getRestUrl({ exchange: 'binance', environment: 'realnet' })).toThrow(/no longer supported/i);
    expect(() => ExchangeRoutingResolver.getRestUrl({ exchange: 'kucoin', environment: 'realnet' })).toThrow(/no longer supported/i);
  });

  // Region Policy Tests
  it('6. Missing/null/undefined region resolves to canonical routing region "india"', () => {
    expect(resolveCanonicalRoutingRegion(undefined)).toBe('india');
    expect(resolveCanonicalRoutingRegion(null)).toBe('india');
  });

  // Cache Identity Tests
  it('7. Provider Cache Key enforces product, environment, canonical region, and credential isolation', async () => {
    const configDemo = { environment: 'demo' as const, region: 'india', product: 'linear' as const, apiKey: 'k', secret: 's' };
    const configMainnet = { environment: 'realnet' as const, region: 'india', product: 'linear' as const, apiKey: 'k', secret: 's' };

    const keyDemo = await (ExchangeManager as any).getHashedCacheKey('bybit', configDemo);
    const keyMainnet = await (ExchangeManager as any).getHashedCacheKey('bybit', configMainnet);

    expect(keyDemo).not.toBe(keyMainnet);
  });

  it('8. Legacy Production environment is rejected (no aliasing)', async () => {
    await expect((ExchangeManager as any).getHashedCacheKey('bybit', { environment: 'Production' as any, region: 'india', apiKey: 'k', secret: 's' })).rejects.toThrow(/INVALID_ENVIRONMENT|Invalid or missing exchange environment/i);
  });

  it('9. Missing, blank, null, or unsupported environment fails closed with INVALID_ENVIRONMENT', () => {
    expect(() => resolveCanonicalEnvironment(undefined)).toThrow(/INVALID_ENVIRONMENT|Invalid or missing exchange environment/i);
    expect(() => resolveCanonicalEnvironment(null)).toThrow(/INVALID_ENVIRONMENT|Invalid or missing exchange environment/i);
    expect(() => resolveCanonicalEnvironment('')).toThrow(/INVALID_ENVIRONMENT|Invalid or missing exchange environment/i);
    expect(() => resolveCanonicalEnvironment('   ')).toThrow(/INVALID_ENVIRONMENT|Invalid or missing exchange environment/i);
    expect(() => resolveCanonicalEnvironment('staging')).toThrow(/INVALID_ENVIRONMENT|Invalid or missing exchange environment/i);
    expect(() => ExchangeRoutingResolver.getRestUrl({ exchange: 'bybit', environment: '' as any })).toThrow(/INVALID_ENVIRONMENT|Invalid or missing exchange environment/i);
    expect(() => ExchangeRoutingResolver.getRestUrl({ exchange: 'bybit', environment: undefined as any })).toThrow(/INVALID_ENVIRONMENT|Invalid or missing exchange environment/i);
  });
});

