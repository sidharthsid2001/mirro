import { describe, expect, it } from 'vitest';
import { HealthResponseSchema } from '@mirro/shared';
import { app } from '../apps/worker/src/index';

describe('@mirro/worker health endpoints', () => {
  it('returns healthy status from GET /health', async () => {
    const response = await app.request('/health', undefined, {
      ENVIRONMENT: 'test',
      ENABLE_EVAL_API: 'false',
    });

    expect(response.status).toBe(200);
    const body = HealthResponseSchema.parse(await response.json());
    expect(body.ok).toBe(true);
    expect(body.service).toBe('mirro-worker');
    expect(body.environment).toBe('test');
  });

  it('returns healthy status from GET /api/health', async () => {
    const response = await app.request('/api/health', undefined, {
      ENVIRONMENT: 'development',
      ENABLE_EVAL_API: 'false',
    });

    expect(response.status).toBe(200);
    const body = HealthResponseSchema.parse(await response.json());
    expect(body.ok).toBe(true);
    expect(body.allowAnonWs).toBe(true);
  });

  it('reports allowAnonWs=false in production or when ALLOW_ANON_DEV_WS=false', async () => {
    const prodRes = await app.request('/api/health', undefined, {
      ENVIRONMENT: 'production',
      ENABLE_EVAL_API: 'false',
    });
    const prodBody = HealthResponseSchema.parse(await prodRes.json());
    expect(prodBody.allowAnonWs).toBe(false);

    const disabledRes = await app.request('/api/health', undefined, {
      ENVIRONMENT: 'development',
      ALLOW_ANON_DEV_WS: 'false',
      ENABLE_EVAL_API: 'false',
    });
    const disabledBody = HealthResponseSchema.parse(await disabledRes.json());
    expect(disabledBody.allowAnonWs).toBe(false);
  });

  it('returns 404 JSON for unknown routes', async () => {
    const response = await app.request('/api/does-not-exist');
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe('Not found');
  });
});
