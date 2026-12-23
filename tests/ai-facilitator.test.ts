import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { applyD1Migrations, env, SELF, type D1Migration } from 'cloudflare:test';
import * as Y from 'yjs';
import {
  AiJobRecordSchema,
  EvalSessionResponseSchema,
  LOCAL_EDIT_ORIGIN,
  applyAiProposalToDoc,
  createCanvasObject,
  getObjectsMap,
  readCanvasObjects,
} from '@mirro/shared';
import {
  AiProviderError,
  DEFAULT_GEMINI_MODEL,
  GeminiAiProvider,
  StubAiProvider,
  extractInteractionsJson,
  resolveAiProvider,
  validateClusterOutput,
  validateDiagramOutput,
  validateSummaryOutput,
} from '../apps/worker/src/ai-provider';

interface TestEnv {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;

async function createEvalBoard() {
  const res = await SELF.fetch('https://example.com/api/eval/session', { method: 'POST' });
  expect(res.status).toBe(200);
  return EvalSessionResponseSchema.parse(await res.json());
}

async function pollJob(boardId: string, jobId: string, token: string) {
  for (let i = 0; i < 20; i += 1) {
    const res = await SELF.fetch(`https://example.com/api/boards/${boardId}/ai/jobs/${jobId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const parsed = AiJobRecordSchema.parse(((await res.json()) as { job: unknown }).job);
    if (parsed.status === 'completed' || parsed.status === 'failed') {
      return parsed;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out polling AI job ${jobId}`);
}

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

describe('Phase 6: AI Facilitator Workflows, Validation & Undo', () => {
  it('validates and sanitizes structured AI outputs strictly', () => {
    expect(() =>
      validateClusterOutput({ schemaVersion: 1, clusters: [] }, new Set(['a'])),
    ).toThrow();
    expect(() =>
      validateClusterOutput(
        { schemaVersion: 1, clusters: [{ title: 'T', noteIds: ['unknown'] }] },
        new Set(['a']),
      ),
    ).toThrow();

    // Diagram edge referencing missing node is rejected
    expect(() =>
      validateDiagramOutput({
        schemaVersion: 1,
        nodes: [{ key: 'a', type: 'rect', label: 'A', col: 0, row: 0 }],
        edges: [{ from: 'a', to: 'missing' }],
      }),
    ).toThrow();

    // Summary strips unsupported owners not present in board content
    const summary = validateSummaryOutput(
      {
        schemaVersion: 1,
        summary: 'Discussed API.',
        themes: ['API'],
        decisions: [],
        actionItems: [
          { text: 'Ship API', owner: 'Alice' },
          { text: 'Review DB', owner: 'InventedPerson' },
        ],
      },
      'Alice will Ship API. Review DB.',
    );
    expect(summary.actionItems[0]!.owner).toBe('Alice');
    expect(summary.actionItems[1]!.owner).toBeNull();
  });

  it('enforces AI job permissions, input validation, and rate limits', async () => {
    const s = await createEvalBoard();

    // Viewer & commenter cannot start AI jobs
    for (const tok of [s.viewer_token, s.commenter_token]) {
      const denied = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/ai/jobs`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'diagram', prompt: 'URL shortener' }),
      });
      expect(denied.status).toBe(403);
    }

    // Invalid cluster (< 2 existing stickies) rejected
    const badCluster = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/ai/jobs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'cluster', objectIds: ['fake-1', 'fake-2'] }),
    });
    expect(badCluster.status).toBe(400);

    // Rate limit (10 per 60s -> 11th returns 429)
    for (let i = 0; i < 10; i++) {
      const res = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/ai/jobs`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'diagram', prompt: `Flow ${i}` }),
      });
      expect(res.status).toBe(202);
    }
    const rateLimited = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/ai/jobs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'diagram', prompt: 'One too many' }),
    });
    expect(rateLimited.status).toBe(429);
  });

  it('runs all 3 AI workflows, detects stale/duplicate applies, and supports Y.UndoManager undo/redo', async () => {
    const s = await createEvalBoard();

    // Seed two sticky notes on the board
    const n1Res = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'sticky', x: 20, y: 20, w: 200, h: 120, text: 'Fix login bug' }),
    });
    const n2Res = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'sticky', x: 240, y: 20, w: 200, h: 120, text: 'Add auth API' }),
    });
    const { id: n1Id } = (await n1Res.json()) as { id: string };
    const { id: n2Id } = (await n2Res.json()) as { id: string };

    // 1. Cluster job
    const clusterCreate = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/ai/jobs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'cluster', objectIds: [n1Id, n2Id] }),
    });
    expect(clusterCreate.status).toBe(202);
    const { job: queuedCluster } = (await clusterCreate.json()) as { job: { id: string } };

    // Poll until completed
    const completedCluster = await pollJob(s.board_id, queuedCluster.id, s.editor_token);
    expect(completedCluster.status).toBe('completed');
    expect(completedCluster.providerMode).toBe('stub');

    // 2. Apply cluster job and verify duplicate apply is rejected
    const apply1 = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ai/jobs/${completedCluster.id}/apply`,
      { method: 'POST', headers: { Authorization: `Bearer ${s.editor_token}` } },
    );
    expect(apply1.status).toBe(200);

    const applyDup = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ai/jobs/${completedCluster.id}/apply`,
      { method: 'POST', headers: { Authorization: `Bearer ${s.editor_token}` } },
    );
    expect(applyDup.status).toBe(409);

    // 3. Diagram & Summary jobs + stale detection
    const diagCreate = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/ai/jobs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'diagram', prompt: 'URL shortener architecture' }),
    });
    const { job: diagJob } = (await diagCreate.json()) as { job: { id: string } };
    const completedDiag = await pollJob(s.board_id, diagJob.id, s.editor_token);
    expect(completedDiag.status).toBe('completed');

    // Mutate board after preview -> apply detects stale board (409 { stale: true })
    await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'text', x: 10, y: 300, w: 200, h: 40, text: 'Concurrent edit' }),
    });
    const staleApply = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ai/jobs/${diagJob.id}/apply`,
      { method: 'POST', headers: { Authorization: `Bearer ${s.editor_token}` } },
    );
    expect(staleApply.status).toBe(409);

    // 4. Verify applyAiProposalToDoc syncs to peer Y.Doc and is undoable/redoable as one unit
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const undoA = new Y.UndoManager(getObjectsMap(docA), {
      trackedOrigins: new Set([LOCAL_EDIT_ORIGIN]),
      captureTimeout: 0,
    });

    createCanvasObject(docA, { id: 'seed-1', type: 'sticky', text: 'Existing' }, 'other');
    expect(readCanvasObjects(docA)).toHaveLength(1);

    if (completedDiag.resultPayload && completedDiag.type === 'diagram') {
      applyAiProposalToDoc(
        docA,
        { type: 'diagram', result: completedDiag.resultPayload },
        LOCAL_EDIT_ORIGIN,
      );
    }

    expect(readCanvasObjects(docA).length).toBeGreaterThan(1);
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote-ws');
    expect(readCanvasObjects(docB).length).toBe(readCanvasObjects(docA).length);

    // Single undo reverts entire AI diagram!
    undoA.undo();
    expect(readCanvasObjects(docA)).toHaveLength(1);
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), 'remote-ws');
    expect(readCanvasObjects(docB)).toHaveLength(1);

    undoA.redo();
    expect(readCanvasObjects(docA).length).toBeGreaterThan(1);
    undoA.destroy();
  });
});

describe('Phase 6: Gemini Interactions API Migration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('defaults to stub mode and fails explicitly when AI_PROVIDER=gemini lacks GEMINI_API_KEY', () => {
    const defaultProvider = resolveAiProvider({});
    expect(defaultProvider).toBeInstanceOf(StubAiProvider);
    expect(defaultProvider.mode).toBe('stub');

    expect(() => resolveAiProvider({ AI_PROVIDER: 'gemini' })).toThrowError(AiProviderError);
    try {
      resolveAiProvider({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: '   ' });
    } catch (err) {
      expect(err).toBeInstanceOf(AiProviderError);
      expect((err as AiProviderError).code).toBe('AI_CONFIGURATION_ERROR');
    }

    const configured = resolveAiProvider({
      AI_PROVIDER: 'gemini',
      GEMINI_API_KEY: 'test-key-not-real',
      AI_MODEL: 'gemini-3.5-flash-lite',
    });
    expect(configured).toBeInstanceOf(GeminiAiProvider);
    expect(configured.mode).toBe('gemini');
    expect(configured.modelName).toBe(DEFAULT_GEMINI_MODEL);
    expect(DEFAULT_GEMINI_MODEL).toBe('gemini-3.5-flash-lite');

    const customModel = resolveAiProvider({
      AI_PROVIDER: 'gemini',
      GEMINI_API_KEY: 'test-key-not-real',
      AI_MODEL: 'gemini-3.5-flash',
    });
    expect(customModel.modelName).toBe('gemini-3.5-flash');
  });

  it('calls /v1beta/interactions with response_format and extracts JSON from steps and outputs', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      expect(String(input)).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
      const headers = new Headers(init?.headers);
      expect(headers.get('x-goog-api-key')).toBe('mock-secret-key');
      const body = JSON.parse(String(init?.body)) as {
        model: string;
        input: string;
        response_format: { type: string; mime_type: string; schema: unknown };
      };
      expect(body.model).toBe('gemini-3.5-flash-lite');
      expect(body.response_format.type).toBe('text');
      expect(body.response_format.mime_type).toBe('application/json');
      expect(body.response_format.schema).toBeTruthy();

      if (body.input.includes('thematic clusters')) {
        return new Response(
          JSON.stringify({
            id: 'int_1',
            status: 'completed',
            steps: [
              { type: 'thought', signature: 'sig' },
              {
                type: 'model_output',
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      schemaVersion: 1,
                      clusters: [{ title: 'Auth', noteIds: ['n1', 'n2'] }],
                    }),
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (body.input.includes('architecture or flow diagram')) {
        return new Response(
          JSON.stringify({
            id: 'int_2',
            status: 'completed',
            steps: [
              {
                step_type: 'model_output',
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      schemaVersion: 1,
                      nodes: [
                        { key: 'a', type: 'ellipse', label: 'Client', col: 0, row: 0 },
                        { key: 'b', type: 'rect', label: 'API', col: 1, row: 0 },
                      ],
                      edges: [{ from: 'a', to: 'b', label: 'HTTPS' }],
                    }),
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response(
        JSON.stringify({
          id: 'int_3',
          status: 'completed',
          outputs: [
            {
              type: 'text',
              text: JSON.stringify({
                schemaVersion: 1,
                summary: 'Board covers login.',
                themes: ['Auth'],
                decisions: ['Use bearer tokens'],
                actionItems: [{ text: 'Ship login', owner: 'Alice' }],
              }),
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const provider = new GeminiAiProvider('mock-secret-key', 'gemini-3.5-flash-lite');

    const clusters = await provider.generateCluster([
      { id: 'n1', text: 'Login flow' },
      { id: 'n2', text: 'Token check' },
    ]);
    expect(clusters.clusters).toEqual([{ title: 'Auth', noteIds: ['n1', 'n2'] }]);

    const diagram = await provider.generateDiagram('Client to API');
    expect(diagram.nodes).toHaveLength(2);
    expect(diagram.edges).toHaveLength(1);

    const summary = await provider.generateSummary([
      {
        id: 'o1',
        type: 'sticky',
        x: 0,
        y: 0,
        w: 200,
        h: 120,
        text: 'Alice: Ship login',
        rotation: 0,
        zIndex: 1,
        createdBy: 'u1',
        updatedAt: '2026-01-01T00:00:00.000Z',
        color: '#fef08a',
        fontSize: 16,
      },
    ]);
    expect(summary.summary).toBe('Board covers login.');
    expect(summary.actionItems[0]!.owner).toBe('Alice');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('rejects malformed, non-JSON, and failed Interactions API responses', async () => {
    expect(() => extractInteractionsJson({ status: 'failed' })).toThrowError(AiProviderError);
    expect(() => extractInteractionsJson({ steps: [] })).toThrowError(AiProviderError);
    expect(() =>
      extractInteractionsJson({
        steps: [{ type: 'model_output', content: [{ type: 'text', text: '{bad json' }] }],
      }),
    ).toThrowError(AiProviderError);

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            status: 'completed',
            steps: [
              {
                type: 'model_output',
                content: [{ type: 'text', text: JSON.stringify({ unexpected: true }) }],
              },
            ],
          }),
          { status: 200 },
        ),
      ),
    );
    const provider = new GeminiAiProvider('mock-secret-key');
    await expect(provider.generateDiagram('Test')).rejects.toMatchObject({
      code: 'INVALID_AI_OUTPUT',
    });
  });

  it('maps HTTP 400, 401, 403, 429, and 5xx responses to explicit AiProviderError codes', async () => {
    const cases: Array<[number, string]> = [
      [400, 'INVALID_AI_REQUEST'],
      [401, 'INVALID_AI_CREDENTIALS'],
      [403, 'INVALID_AI_CREDENTIALS'],
      [429, 'RATE_LIMITED'],
      [503, 'PROVIDER_UNAVAILABLE'],
    ];

    const provider = new GeminiAiProvider('mock-secret-key');
    for (const [status, expectedCode] of cases) {
      vi.stubGlobal(
        'fetch',
        vi.fn<typeof fetch>().mockResolvedValue(new Response('error', { status })),
      );
      await expect(provider.generateDiagram('Test')).rejects.toMatchObject({
        code: expectedCode,
      });
    }
  });
});
