import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import {
  AiApplyRequestSchema,
  AiCommitRequestSchema,
  AuthSessionInputSchema,
  BoardIdSchema,
  CreateAiJobInputSchema,
  CreateBoardInputSchema,
  CreateCommentInputSchema,
  CreateShareLinkInputSchema,
  CreateWorkspaceInputSchema,
  RedeemShareLinkInputSchema,
  UpdateCommentInputSchema,
  canPerformBoardAction,
  type BoardAction,
  type BoardRole,
  type CanvasObject,
  type HealthResponse,
} from '@mirro/shared';
import { AiProviderError, resolveAiProvider } from './ai-provider';
import { extractBearerToken, sha256Hex, type AuthenticatedTokenContext } from './auth';
import {
  consumeWsTicket,
  countRecentAiJobs,
  createAiJobRow,
  createBoardInWorkspace,
  createCommentWithMentions,
  createEvaluationSession,
  createShareLink,
  createUserWithSessionToken,
  createWorkspace,
  extractMentionIds,
  getAiJobById,
  getCommentById,
  getWorkspaceMemberRole,
  issueWsTicket,
  listBoardCommentCounts,
  listBoardMembers,
  listBoardsInWorkspace,
  listNotificationsForUser,
  listObjectComments,
  listWorkspacesForUser,
  markAiJobApplied,
  markAllNotificationsRead,
  markNotificationRead,
  redeemShareLink,
  resolveAccessToken,
  resolveBoardRole,
  revokeShareLink,
  softDeleteComment,
  updateAiJobProgress,
  updateCommentBody,
} from './db';
import { MirroBoardDO } from './board-do';

export interface Env {
  ENVIRONMENT?: string;
  ENABLE_EVAL_API?: string;
  ALLOW_ANON_DEV_WS?: string;
  AI_PROVIDER?: string;
  AI_MODEL?: string;
  GEMINI_API_KEY?: string;
  BOARD_DO: DurableObjectNamespace<MirroBoardDO>;
  DB: D1Database;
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
    allowAnonWs: isLocalAnonWsAllowed(env),
    timestamp: new Date().toISOString(),
  };
}

function isLocalAnonWsAllowed(env: Env): boolean {
  if (env.ALLOW_ANON_DEV_WS === 'false') {
    return false;
  }
  const environment = env.ENVIRONMENT ?? 'development';
  return environment === 'development' || environment === 'test';
}

async function authenticateRequest(
  c: Context<{ Bindings: Env }>,
): Promise<AuthenticatedTokenContext | Response> {
  const token = extractBearerToken(c.req.header('Authorization'));
  if (!token) {
    return c.json({ error: 'Unauthorized: missing or invalid bearer token' }, 401);
  }
  const auth = await resolveAccessToken(c.env.DB, token);
  if (!auth) {
    return c.json({ error: 'Unauthorized: invalid, expired, or revoked token' }, 401);
  }
  return auth;
}

async function authorizeBoardAction(
  c: Context<{ Bindings: Env }>,
  boardIdRaw: string,
  action: BoardAction,
): Promise<{ auth: AuthenticatedTokenContext; role: BoardRole; boardId: string } | Response> {
  const parsedBoardId = BoardIdSchema.safeParse(boardIdRaw);
  if (!parsedBoardId.success) {
    return c.json({ error: 'Invalid board ID' }, 400);
  }

  const auth = await authenticateRequest(c);
  if (auth instanceof Response) {
    return auth;
  }

  const access = await resolveBoardRole(c.env.DB, auth, parsedBoardId.data);
  if (access.status !== 200) {
    return c.json(
      { error: access.status === 404 ? 'Board not found' : 'Forbidden' },
      access.status,
    );
  }

  if (!canPerformBoardAction(access.role, action)) {
    return c.json({ error: 'Forbidden: insufficient permissions' }, 403);
  }

  return { auth, role: access.role, boardId: parsedBoardId.data };
}

function getBoardStub(env: Env, boardId: string): DurableObjectStub<MirroBoardDO> {
  const id = env.BOARD_DO.idFromName(boardId);
  return env.BOARD_DO.get(id);
}

app.get('/health', (c) => {
  return c.json(buildHealthPayload(c.env));
});

app.get('/api/health', (c) => {
  return c.json(buildHealthPayload(c.env));
});

// --- Evaluation API Contract (Gated behind ENABLE_EVAL_API === "true") ---

app.post('/api/eval/session', async (c) => {
  if (c.env.ENABLE_EVAL_API !== 'true') {
    return c.json({ error: 'Evaluation API is disabled' }, 403);
  }
  const session = await createEvaluationSession(c.env.DB);
  return c.json(session, 200);
});

app.get('/api/boards/:boardId/objects', async (c) => {
  const authorized = await authorizeBoardAction(c, c.req.param('boardId'), 'read');
  if (authorized instanceof Response) {
    return authorized;
  }
  const stub = getBoardStub(c.env, authorized.boardId);
  return stub.fetch(
    new Request('https://internal.do/internal/objects', {
      method: 'GET',
      headers: { 'x-mirro-internal': '1' },
    }),
  );
});

app.post('/api/boards/:boardId/objects', async (c) => {
  const authorized = await authorizeBoardAction(c, c.req.param('boardId'), 'edit');
  if (authorized instanceof Response) {
    return authorized;
  }
  const rawBody = await c.req.text();
  if (rawBody.length > 64_000) {
    return c.json({ error: 'Payload too large' }, 413);
  }
  const stub = getBoardStub(c.env, authorized.boardId);
  return stub.fetch(
    new Request('https://internal.do/internal/objects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-mirro-internal': '1' },
      body: rawBody,
    }),
  );
});

app.patch('/api/boards/:boardId/objects/:id', async (c) => {
  const authorized = await authorizeBoardAction(c, c.req.param('boardId'), 'edit');
  if (authorized instanceof Response) {
    return authorized;
  }
  const objectId = c.req.param('id');
  if (!objectId || objectId.length > 128) {
    return c.json({ error: 'Invalid object ID' }, 400);
  }
  const rawBody = await c.req.text();
  if (rawBody.length > 64_000) {
    return c.json({ error: 'Payload too large' }, 413);
  }
  const stub = getBoardStub(c.env, authorized.boardId);
  return stub.fetch(
    new Request(`https://internal.do/internal/objects/${encodeURIComponent(objectId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-mirro-internal': '1' },
      body: rawBody,
    }),
  );
});

// --- Version History & Persistence Diagnostics ---

app.get('/api/boards/:boardId/snapshots', async (c) => {
  const authorized = await authorizeBoardAction(c, c.req.param('boardId'), 'read');
  if (authorized instanceof Response) {
    return authorized;
  }
  const stub = getBoardStub(c.env, authorized.boardId);
  return stub.fetch(
    new Request('https://internal.do/internal/snapshots', {
      method: 'GET',
      headers: { 'x-mirro-internal': '1' },
    }),
  );
});

app.post('/api/boards/:boardId/snapshots', async (c) => {
  const authorized = await authorizeBoardAction(c, c.req.param('boardId'), 'edit');
  if (authorized instanceof Response) {
    return authorized;
  }
  const rawBody = await c.req.text();
  if (rawBody.length > 4_000) {
    return c.json({ error: 'Payload too large' }, 413);
  }
  const stub = getBoardStub(c.env, authorized.boardId);
  return stub.fetch(
    new Request('https://internal.do/internal/snapshots', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-mirro-internal': '1',
        'x-mirro-user-name': authorized.auth.displayName,
      },
      body: rawBody,
    }),
  );
});

app.post('/api/boards/:boardId/snapshots/:snapshotId/restore', async (c) => {
  const authorized = await authorizeBoardAction(c, c.req.param('boardId'), 'edit');
  if (authorized instanceof Response) {
    return authorized;
  }
  const snapshotId = c.req.param('snapshotId');
  if (!snapshotId || snapshotId.length > 128) {
    return c.json({ error: 'Invalid snapshot ID' }, 400);
  }
  const stub = getBoardStub(c.env, authorized.boardId);
  return stub.fetch(
    new Request(
      `https://internal.do/internal/snapshots/${encodeURIComponent(snapshotId)}/restore`,
      {
        method: 'POST',
        headers: {
          'x-mirro-internal': '1',
          'x-mirro-user-name': authorized.auth.displayName,
        },
      },
    ),
  );
});

app.get('/api/boards/:boardId/diagnostics', async (c) => {
  const authorized = await authorizeBoardAction(c, c.req.param('boardId'), 'read');
  if (authorized instanceof Response) {
    return authorized;
  }
  const stub = getBoardStub(c.env, authorized.boardId);
  return stub.fetch(
    new Request('https://internal.do/internal/diagnostics', {
      method: 'GET',
      headers: { 'x-mirro-internal': '1' },
    }),
  );
});

// --- Comments, Mentions & Notifications (Phase 5) ---

async function boardHasObject(env: Env, boardId: string, objectId: string): Promise<boolean> {
  const stub = getBoardStub(env, boardId);
  const res = await stub.fetch(
    new Request('https://internal.do/internal/objects', {
      method: 'GET',
      headers: { 'x-mirro-internal': '1' },
    }),
  );
  if (!res.ok) {
    return false;
  }
  const data = (await res.json()) as { objects: Array<{ id: string }> };
  return data.objects.some((o) => o.id === objectId);
}

app.get('/api/boards/:boardId/members', async (c) => {
  const authorized = await authorizeBoardAction(c, c.req.param('boardId'), 'read');
  if (authorized instanceof Response) {
    return authorized;
  }
  const members = await listBoardMembers(c.env.DB, authorized.boardId);
  return c.json({ members });
});

app.get('/api/boards/:boardId/comments/summary', async (c) => {
  const authorized = await authorizeBoardAction(c, c.req.param('boardId'), 'read');
  if (authorized instanceof Response) {
    return authorized;
  }
  const counts = await listBoardCommentCounts(c.env.DB, authorized.boardId);
  return c.json({ counts });
});

app.get('/api/boards/:boardId/objects/:objectId/comments', async (c) => {
  const authorized = await authorizeBoardAction(c, c.req.param('boardId'), 'read');
  if (authorized instanceof Response) {
    return authorized;
  }
  const objectId = c.req.param('objectId');
  if (!objectId || objectId.length > 128) {
    return c.json({ error: 'Invalid object ID' }, 400);
  }
  const comments = await listObjectComments(c.env.DB, authorized.boardId, objectId);
  return c.json({ comments });
});

app.post('/api/boards/:boardId/objects/:objectId/comments', async (c) => {
  const authorized = await authorizeBoardAction(c, c.req.param('boardId'), 'comment');
  if (authorized instanceof Response) {
    return authorized;
  }
  const objectId = c.req.param('objectId');
  if (!objectId || objectId.length > 128) {
    return c.json({ error: 'Invalid object ID' }, 400);
  }
  const body: unknown = await c.req.json().catch(() => null);
  const parsed = CreateCommentInputSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid comment payload' }, 400);
  }

  const exists = await boardHasObject(c.env, authorized.boardId, objectId);
  if (!exists) {
    return c.json({ error: 'Board object not found' }, 404);
  }

  const mentionUserIds = extractMentionIds(parsed.data.body, parsed.data.mentionUserIds);
  const created = await createCommentWithMentions(c.env.DB, {
    boardId: authorized.boardId,
    objectId,
    authorId: authorized.auth.userId,
    authorName: authorized.auth.displayName,
    parentId: null,
    body: parsed.data.body,
    mentionUserIds,
  });

  if (!created.ok) {
    return c.json({ error: created.error }, 400);
  }
  return c.json({ comment: created.comment }, 201);
});

app.post('/api/boards/:boardId/comments/:commentId/replies', async (c) => {
  const authorized = await authorizeBoardAction(c, c.req.param('boardId'), 'comment');
  if (authorized instanceof Response) {
    return authorized;
  }
  const commentId = c.req.param('commentId');
  const parent = await getCommentById(c.env.DB, authorized.boardId, commentId);
  if (!parent) {
    return c.json({ error: 'Parent comment not found' }, 404);
  }

  const body: unknown = await c.req.json().catch(() => null);
  const parsed = CreateCommentInputSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid reply payload' }, 400);
  }

  const mentionUserIds = extractMentionIds(parsed.data.body, parsed.data.mentionUserIds);
  const created = await createCommentWithMentions(c.env.DB, {
    boardId: authorized.boardId,
    objectId: parent.object_id,
    authorId: authorized.auth.userId,
    authorName: authorized.auth.displayName,
    parentId: parent.id,
    body: parsed.data.body,
    mentionUserIds,
  });

  if (!created.ok) {
    return c.json({ error: created.error }, 400);
  }
  return c.json({ comment: created.comment }, 201);
});

app.patch('/api/boards/:boardId/comments/:commentId', async (c) => {
  const authorized = await authorizeBoardAction(c, c.req.param('boardId'), 'comment');
  if (authorized instanceof Response) {
    return authorized;
  }
  const comment = await getCommentById(c.env.DB, authorized.boardId, c.req.param('commentId'));
  if (!comment) {
    return c.json({ error: 'Comment not found' }, 404);
  }
  if (comment.author_id !== authorized.auth.userId && authorized.role !== 'owner') {
    return c.json(
      { error: 'Forbidden: only the author or board owner may edit this comment' },
      403,
    );
  }
  const body: unknown = await c.req.json().catch(() => null);
  const parsed = UpdateCommentInputSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid comment update payload' }, 400);
  }
  await updateCommentBody(c.env.DB, authorized.boardId, comment.id, parsed.data.body);
  return c.json({ ok: true });
});

app.delete('/api/boards/:boardId/comments/:commentId', async (c) => {
  const authorized = await authorizeBoardAction(c, c.req.param('boardId'), 'comment');
  if (authorized instanceof Response) {
    return authorized;
  }
  const comment = await getCommentById(c.env.DB, authorized.boardId, c.req.param('commentId'));
  if (!comment) {
    return c.json({ error: 'Comment not found' }, 404);
  }
  if (comment.author_id !== authorized.auth.userId && authorized.role !== 'owner') {
    return c.json(
      { error: 'Forbidden: only the author or board owner may delete this comment' },
      403,
    );
  }
  await softDeleteComment(c.env.DB, authorized.boardId, comment.id);
  return c.json({ ok: true });
});

app.get('/api/notifications', async (c) => {
  const auth = await authenticateRequest(c);
  if (auth instanceof Response) {
    return auth;
  }
  const data = await listNotificationsForUser(c.env.DB, auth.userId);
  return c.json(data);
});

app.post('/api/notifications/:notificationId/read', async (c) => {
  const auth = await authenticateRequest(c);
  if (auth instanceof Response) {
    return auth;
  }
  const ok = await markNotificationRead(c.env.DB, auth.userId, c.req.param('notificationId'));
  if (!ok) {
    return c.json({ error: 'Notification not found' }, 404);
  }
  return c.json({ ok: true });
});

app.post('/api/notifications/read-all', async (c) => {
  const auth = await authenticateRequest(c);
  if (auth instanceof Response) {
    return auth;
  }
  await markAllNotificationsRead(c.env.DB, auth.userId);
  return c.json({ ok: true });
});

// --- AI Facilitator Jobs (Phase 6) ---

async function fetchBoardObjects(env: Env, boardId: string): Promise<CanvasObject[]> {
  const stub = getBoardStub(env, boardId);
  const res = await stub.fetch(
    new Request('https://internal.do/internal/objects', {
      method: 'GET',
      headers: { 'x-mirro-internal': '1' },
    }),
  );
  if (!res.ok) {
    throw new Error('Failed to load board objects');
  }
  const data = (await res.json()) as { objects: CanvasObject[] };
  return data.objects;
}

app.post('/api/boards/:boardId/ai/jobs', async (c) => {
  const authorized = await authorizeBoardAction(c, c.req.param('boardId'), 'edit');
  if (authorized instanceof Response) {
    return authorized;
  }

  const recentCount = await countRecentAiJobs(c.env.DB, authorized.boardId, Date.now() - 60_000);
  if (recentCount >= 10) {
    return c.json({ error: 'Rate limit exceeded: too many AI requests' }, 429);
  }

  const rawBody = await c.req.text();
  if (rawBody.length > 16_000) {
    return c.json({ error: 'Payload too large' }, 413);
  }
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(rawBody);
  } catch {
    return c.json({ error: 'Invalid JSON' }, 400);
  }

  const parsed = CreateAiJobInputSchema.safeParse(parsedBody);
  if (!parsed.success) {
    return c.json({ error: 'Invalid AI job payload', details: parsed.error.flatten() }, 400);
  }

  const objects = await fetchBoardObjects(c.env, authorized.boardId);
  const snapshotHash = await sha256Hex(
    JSON.stringify(objects.map((o) => ({ id: o.id, text: o.text, updatedAt: o.updatedAt }))),
  );

  let clusterNotes: Array<{ id: string; text: string }> = [];
  if (parsed.data.type === 'cluster') {
    const selectedSet = new Set(parsed.data.objectIds);
    clusterNotes = objects
      .filter((o) => selectedSet.has(o.id) && o.type === 'sticky')
      .map((o) => ({ id: o.id, text: o.text }));
    if (clusterNotes.length < 2) {
      return c.json(
        { error: 'At least 2 existing sticky notes on the board are required for clustering' },
        400,
      );
    }
  }

  let provider;
  try {
    provider = resolveAiProvider(c.env);
  } catch (err) {
    const code = err instanceof AiProviderError ? err.code : 'AI_CONFIGURATION_ERROR';
    const message = err instanceof Error ? err.message : 'AI provider configuration error';
    return c.json({ error: message, code }, 503);
  }
  const jobId = crypto.randomUUID();
  const job = await createAiJobRow(c.env.DB, {
    id: jobId,
    boardId: authorized.boardId,
    requestedBy: authorized.auth.userId,
    type: parsed.data.type,
    providerMode: provider.mode,
    modelName: provider.modelName,
    inputSnapshotHash: snapshotHash,
  });

  const execute = async () => {
    try {
      await updateAiJobProgress(c.env.DB, jobId, 'processing', 45);
      let result: unknown;
      if (parsed.data.type === 'cluster') {
        result = await provider.generateCluster(clusterNotes);
      } else if (parsed.data.type === 'diagram') {
        result = await provider.generateDiagram(parsed.data.prompt);
      } else {
        result = await provider.generateSummary(objects);
      }
      await updateAiJobProgress(c.env.DB, jobId, 'completed', 100, { resultPayload: result });
    } catch (err) {
      const code = err instanceof AiProviderError ? err.code : 'AI_EXECUTION_FAILED';
      const msg = err instanceof Error ? err.message : 'AI job failed';
      await updateAiJobProgress(c.env.DB, jobId, 'failed', 100, {
        errorCode: code,
        errorMessage: msg,
      });
    }
  };

  try {
    c.executionCtx.waitUntil(execute());
  } catch {
    await execute();
  }

  return c.json({ job }, 202);
});

app.get('/api/boards/:boardId/ai/jobs/:jobId', async (c) => {
  const authorized = await authorizeBoardAction(c, c.req.param('boardId'), 'read');
  if (authorized instanceof Response) {
    return authorized;
  }
  const job = await getAiJobById(c.env.DB, authorized.boardId, c.req.param('jobId'));
  if (!job) {
    return c.json({ error: 'AI job not found' }, 404);
  }
  return c.json({ job });
});

app.post('/api/boards/:boardId/ai/jobs/:jobId/apply', async (c) => {
  const authorized = await authorizeBoardAction(c, c.req.param('boardId'), 'edit');
  if (authorized instanceof Response) {
    return authorized;
  }
  const job = await getAiJobById(c.env.DB, authorized.boardId, c.req.param('jobId'));
  if (!job) {
    return c.json({ error: 'AI job not found' }, 404);
  }
  if (job.status !== 'completed' || !job.resultPayload) {
    return c.json({ error: 'AI job is not completed' }, 409);
  }

  const rawBody: unknown = await c.req.json().catch(() => ({}));
  const parsed = AiApplyRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: 'Invalid apply request payload' }, 400);
  }

  const stub = getBoardStub(c.env, authorized.boardId);
  const { phase, force, claimId, fencingToken } = parsed.data;

  if (phase === 'prepare') {
    const doRes = await stub.fetch(
      new Request(`https://internal.do/internal/ai-claims/${encodeURIComponent(job.id)}/acquire`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-mirro-internal': '1' },
        body: JSON.stringify({
          userId: authorized.auth.userId,
          jobType: job.type,
          resultPayload: job.resultPayload,
          inputSnapshotHash: job.inputSnapshotHash,
          force: force === true,
        }),
      }),
    );
    const doData = (await doRes.json()) as Record<string, unknown>;
    if (!doRes.ok) {
      return c.json(doData, doRes.status as 400 | 409 | 500);
    }

    if (doData.status === 'already_applied') {
      if (job.appliedAt === null) {
        await markAiJobApplied(c.env.DB, authorized.boardId, job.id);
        return c.json({
          ok: true,
          alreadyApplied: true,
          jobId: job.id,
          claimId: doData.claimId,
          fencingToken: doData.fencingToken,
          acceptedUpdateBase64: doData.acceptedUpdateBase64,
        });
      }
      return c.json({
        ok: true,
        alreadyConfirmed: true,
        jobId: job.id,
        claimId: doData.claimId,
        fencingToken: doData.fencingToken,
        acceptedUpdateBase64: doData.acceptedUpdateBase64,
      });
    }

    return c.json({
      ok: true,
      phase: 'prepared',
      jobId: job.id,
      claimId: doData.claimId,
      fencingToken: doData.fencingToken,
      baseY: doData.baseY,
      expiresAt: doData.expiresAt,
    });
  }

  if (!claimId || typeof fencingToken !== 'number') {
    return c.json({ error: 'claimId and fencingToken are required' }, 400);
  }

  if (phase === 'renew') {
    const doRes = await stub.fetch(
      new Request(`https://internal.do/internal/ai-claims/${encodeURIComponent(job.id)}/renew`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-mirro-internal': '1' },
        body: JSON.stringify({ claimId, fencingToken }),
      }),
    );
    const doData = (await doRes.json()) as Record<string, unknown>;
    return c.json(doData, doRes.status as 200 | 400 | 409 | 500);
  }

  // phase === 'confirm'
  const doRes = await stub.fetch(
    new Request(`https://internal.do/internal/ai-claims/${encodeURIComponent(job.id)}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-mirro-internal': '1' },
      body: JSON.stringify({
        claimId,
        fencingToken,
        jobType: job.type,
        resultPayload: job.resultPayload,
      }),
    }),
  );
  const doData = (await doRes.json()) as Record<string, unknown>;
  if (!doRes.ok) {
    return c.json(doData, doRes.status as 400 | 409 | 500);
  }

  const marked = await markAiJobApplied(c.env.DB, authorized.boardId, job.id);
  if (!marked) {
    const refreshed = await getAiJobById(c.env.DB, authorized.boardId, job.id);
    if (refreshed && refreshed.appliedAt !== null) {
      return c.json({ ok: true, jobId: job.id, alreadyConfirmed: true });
    }
    return c.json({ error: 'Unable to confirm AI job in database' }, 409);
  }

  return c.json({ ok: true, jobId: job.id });
});

app.post('/api/boards/:boardId/ai/jobs/:jobId/commit', async (c) => {
  const authorized = await authorizeBoardAction(c, c.req.param('boardId'), 'edit');
  if (authorized instanceof Response) {
    return authorized;
  }
  const job = await getAiJobById(c.env.DB, authorized.boardId, c.req.param('jobId'));
  if (!job) {
    return c.json({ error: 'AI job not found' }, 404);
  }
  if (job.status !== 'completed' || !job.resultPayload) {
    return c.json({ error: 'AI job is not completed' }, 409);
  }

  const rawBody: unknown = await c.req.json().catch(() => null);
  const parsed = AiCommitRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: 'Invalid commit payload' }, 400);
  }

  const stub = getBoardStub(c.env, authorized.boardId);
  const doRes = await stub.fetch(
    new Request(`https://internal.do/internal/ai-commit/${encodeURIComponent(job.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-mirro-internal': '1' },
      body: JSON.stringify({
        claimId: parsed.data.claimId,
        fencingToken: parsed.data.fencingToken,
        updateBase64: parsed.data.updateBase64,
        jobType: job.type,
        resultPayload: job.resultPayload,
        inputSnapshotHash: job.inputSnapshotHash,
        force: parsed.data.force === true,
        authenticatedUserId: authorized.auth.userId,
        originWsConnectionId: parsed.data.originWsConnectionId,
      }),
    }),
  );
  const doData = (await doRes.json()) as Record<string, unknown>;
  return c.json(doData, doRes.status as 200 | 400 | 409 | 500);
});

// --- Auth, Workspaces, Boards & Share Links ---

app.post('/api/auth/session', async (c) => {
  const body: unknown = await c.req.json().catch(() => null);
  const parsed = AuthSessionInputSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid session request' }, 400);
  }
  const result = await createUserWithSessionToken(
    c.env.DB,
    parsed.data.displayName,
    parsed.data.email,
  );
  return c.json({ user_id: result.userId, token: result.token }, 201);
});

app.get('/api/workspaces', async (c) => {
  const auth = await authenticateRequest(c);
  if (auth instanceof Response) {
    return auth;
  }
  const workspaces = await listWorkspacesForUser(c.env.DB, auth.userId);
  return c.json({ workspaces });
});

app.post('/api/workspaces', async (c) => {
  const auth = await authenticateRequest(c);
  if (auth instanceof Response) {
    return auth;
  }
  if (auth.boardId !== null) {
    return c.json({ error: 'Forbidden: board-scoped token cannot create workspaces' }, 403);
  }
  const body: unknown = await c.req.json().catch(() => null);
  const parsed = CreateWorkspaceInputSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid workspace payload' }, 400);
  }
  const workspace = await createWorkspace(c.env.DB, auth.userId, parsed.data.name);
  return c.json({ workspace }, 201);
});

app.get('/api/workspaces/:workspaceId/boards', async (c) => {
  const auth = await authenticateRequest(c);
  if (auth instanceof Response) {
    return auth;
  }
  const workspaceId = c.req.param('workspaceId');
  const memberRole = await getWorkspaceMemberRole(c.env.DB, workspaceId, auth.userId);
  if (!memberRole) {
    return c.json({ error: 'Forbidden' }, 403);
  }
  const boards = await listBoardsInWorkspace(c.env.DB, workspaceId);
  return c.json({ boards });
});

app.post('/api/workspaces/:workspaceId/boards', async (c) => {
  const auth = await authenticateRequest(c);
  if (auth instanceof Response) {
    return auth;
  }
  const workspaceId = c.req.param('workspaceId');
  const memberRole = await getWorkspaceMemberRole(c.env.DB, workspaceId, auth.userId);
  if (!memberRole || !canPerformBoardAction(memberRole, 'edit')) {
    return c.json({ error: 'Forbidden' }, 403);
  }
  const body: unknown = await c.req.json().catch(() => null);
  const parsed = CreateBoardInputSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid board payload' }, 400);
  }
  const board = await createBoardInWorkspace(c.env.DB, workspaceId, auth.userId, parsed.data.title);
  return c.json({ board }, 201);
});

app.post('/api/boards/:boardId/shares', async (c) => {
  const authorized = await authorizeBoardAction(c, c.req.param('boardId'), 'manage');
  if (authorized instanceof Response) {
    return authorized;
  }
  const body: unknown = await c.req.json().catch(() => null);
  const parsed = CreateShareLinkInputSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid share link payload' }, 400);
  }
  const share = await createShareLink(
    c.env.DB,
    authorized.boardId,
    authorized.auth.userId,
    parsed.data.role,
    parsed.data.expiresInSeconds,
  );
  return c.json({ share }, 201);
});

app.delete('/api/boards/:boardId/shares/:shareId', async (c) => {
  const authorized = await authorizeBoardAction(c, c.req.param('boardId'), 'manage');
  if (authorized instanceof Response) {
    return authorized;
  }
  const revoked = await revokeShareLink(c.env.DB, authorized.boardId, c.req.param('shareId'));
  if (!revoked) {
    return c.json({ error: 'Share link not found' }, 404);
  }
  return c.json({ ok: true });
});

app.post('/api/shares/redeem', async (c) => {
  const body: unknown = await c.req.json().catch(() => null);
  const parsed = RedeemShareLinkInputSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid share token payload' }, 400);
  }
  const redeemed = await redeemShareLink(c.env.DB, parsed.data.token);
  if (!redeemed) {
    return c.json({ error: 'Unauthorized: invalid, expired, or revoked share link' }, 401);
  }
  return c.json({
    board_id: redeemed.boardId,
    role: redeemed.role,
    token: redeemed.accessToken,
  });
});

// --- WebSocket Ticket & Realtime Upgrade ---

app.post('/api/boards/:boardId/ws-ticket', async (c) => {
  const authorized = await authorizeBoardAction(c, c.req.param('boardId'), 'read');
  if (authorized instanceof Response) {
    return authorized;
  }
  const issued = await issueWsTicket(c.env.DB, {
    boardId: authorized.boardId,
    userId: authorized.auth.userId,
    displayName: authorized.auth.displayName,
    role: authorized.role,
  });
  return c.json({
    ticket: issued.ticket,
    role: authorized.role,
    displayName: authorized.auth.displayName,
    expiresAt: issued.expiresAt,
  });
});

app.get('/api/boards/:boardId/ws', async (c) => {
  const parsedBoardId = BoardIdSchema.safeParse(c.req.param('boardId'));
  if (!parsedBoardId.success) {
    return c.json({ error: 'Invalid board ID' }, 400);
  }

  if (c.req.header('Upgrade') !== 'websocket') {
    return c.json({ error: 'Expected WebSocket upgrade' }, 426);
  }

  const rawTicket = c.req.query('ticket');
  let role: BoardRole = 'editor';
  let userId = 'local-dev';

  if (rawTicket) {
    const consumed = await consumeWsTicket(c.env.DB, rawTicket, parsedBoardId.data);
    if (!consumed) {
      return c.json({ error: 'Unauthorized: invalid, expired, or used WebSocket ticket' }, 401);
    }
    role = consumed.role;
    userId = consumed.userId;
  } else if (!isLocalAnonWsAllowed(c.env)) {
    return c.json({ error: 'Unauthorized: WebSocket ticket required' }, 401);
  }

  const stub = getBoardStub(c.env, parsedBoardId.data);
  const headers = new Headers(c.req.raw.headers);
  headers.set('x-mirro-role', role);
  headers.set('x-mirro-user-id', userId);

  return stub.fetch(new Request(c.req.raw, { headers }));
});

app.notFound((c) => {
  return c.json({ error: 'Not found' }, 404);
});

app.onError((err, c) => {
  console.error('Unhandled worker error:', err.message);
  return c.json({ error: 'Internal server error' }, 500);
});

export default app;
