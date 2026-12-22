import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { BoardIdSchema, type HealthResponse } from '@mirro/shared';
import { MirroBoardDO } from './board-do';

export interface Env {
  ENVIRONMENT?: string;
  ENABLE_EVAL_API?: string;
  BOARD_DO: DurableObjectNamespace<MirroBoardDO>;
}

export { MirroBoardDO };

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

function isLocalAnonWsAllowed(env: Env): boolean {
  const environment = env.ENVIRONMENT ?? 'development';
  return environment === 'development' || environment === 'test';
}

app.get('/health', (c) => {
  return c.json(buildHealthPayload(c.env));
});

app.get('/api/health', (c) => {
  return c.json(buildHealthPayload(c.env));
});

app.get('/api/boards/:boardId/ws', async (c) => {
  if (!isLocalAnonWsAllowed(c.env)) {
    return c.json({ error: 'Anonymous realtime route is disabled in this environment' }, 403);
  }

  const parsedBoardId = BoardIdSchema.safeParse(c.req.param('boardId'));
  if (!parsedBoardId.success) {
    return c.json({ error: 'Invalid board ID' }, 400);
  }

  if (c.req.header('Upgrade') !== 'websocket') {
    return c.json({ error: 'Expected WebSocket upgrade' }, 426);
  }

  const id = c.env.BOARD_DO.idFromName(parsedBoardId.data);
  const stub = c.env.BOARD_DO.get(id);
  return stub.fetch(c.req.raw);
});

app.notFound((c) => {
  return c.json({ error: 'Not found' }, 404);
});

app.onError((err, c) => {
  console.error('Unhandled worker error:', err.message);
  return c.json({ error: 'Internal server error' }, 500);
});

export default app;
