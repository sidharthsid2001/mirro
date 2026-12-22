import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { HealthResponse } from '@mirro/shared';

export interface Env {
  ENVIRONMENT?: string;
  ENABLE_EVAL_API?: string;
}

export const app = new Hono<{ Bindings: Env }>();

app.use(
  '/api/*',
  cors({
    origin: ['http://localhost:5173', 'http://127.0.0.1:5173'],
    allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization'],
  }),
);

function buildHealthPayload(env: Env): HealthResponse {
  return {
    ok: true,
    service: 'mirro-worker',
    environment: env.ENVIRONMENT ?? 'development',
    timestamp: new Date().toISOString(),
  };
}

app.get('/health', (c) => {
  return c.json(buildHealthPayload(c.env));
});

app.get('/api/health', (c) => {
  return c.json(buildHealthPayload(c.env));
});

app.notFound((c) => {
  return c.json({ error: 'Not found' }, 404);
});

app.onError((err, c) => {
  console.error('Unhandled worker error:', err.message);
  return c.json({ error: 'Internal server error' }, 500);
});

export default app;
