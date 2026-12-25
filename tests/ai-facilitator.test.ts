import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { applyD1Migrations, env, SELF, type D1Migration } from 'cloudflare:test';
import * as Y from 'yjs';
import {
  AiJobRecordSchema,
  EvalSessionResponseSchema,
  LOCAL_EDIT_ORIGIN,
  WS_MESSAGE_SYNC,
  applyAiProposalToDoc,
  createCanvasObject,
  getAiApplicationsMap,
  getObjectsMap,
  readCanvasObjects,
  type AiJobRecord,
} from '@mirro/shared';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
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
  BOARD_DO: DurableObjectNamespace;
  TEST_MIGRATIONS: D1Migration[];
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function fromBase64(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function syncDocFromBoardWs(boardId: string, token: string): Promise<Y.Doc> {
  const ticketRes = await SELF.fetch(`https://example.com/api/boards/${boardId}/ws-ticket`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  const { ticket } = (await ticketRes.json()) as { ticket: string };
  const wsRes = await SELF.fetch(
    `https://example.com/api/boards/${boardId}/ws?ticket=${encodeURIComponent(ticket)}`,
    { headers: { Upgrade: 'websocket' } },
  );
  const ws = wsRes.webSocket!;
  ws.accept();
  const doc = new Y.Doc();

  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 250);
    ws.addEventListener('message', (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      const dec = decoding.createDecoder(new Uint8Array(ev.data));
      if (decoding.readVarUint(dec) === WS_MESSAGE_SYNC) {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, WS_MESSAGE_SYNC);
        syncProtocol.readSyncMessage(dec, enc, doc, 'ws-sync');
        if (encoding.length(enc) > 1) {
          ws.send(encoding.toUint8Array(enc));
        }
        clearTimeout(timer);
        setTimeout(resolve, 50);
      }
    });
    const initEnc = encoding.createEncoder();
    encoding.writeVarUint(initEnc, WS_MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(initEnc, doc);
    ws.send(encoding.toUint8Array(initEnc));
  });

  ws.close();
  return doc;
}

function stageJobUpdate(
  liveDoc: Y.Doc,
  job: AiJobRecord,
  fencingToken: number,
  baseY: number,
): string {
  const tempDoc = new Y.Doc();
  try {
    Y.applyUpdate(tempDoc, Y.encodeStateAsUpdate(liveDoc));
    const sv = Y.encodeStateVector(tempDoc);
    applyAiProposalToDoc(
      tempDoc,
      { type: job.type, result: job.resultPayload! } as Parameters<typeof applyAiProposalToDoc>[1],
      LOCAL_EDIT_ORIGIN,
      { jobId: job.id, fencingToken, baseY },
    );
    return toBase64(Y.encodeStateAsUpdate(tempDoc, sv));
  } finally {
    tempDoc.destroy();
  }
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

    // 2. Apply cluster job via fenced prepare -> commit -> confirm and verify duplicate apply returns idempotent 200
    const prep1 = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ai/jobs/${completedCluster.id}/apply`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ phase: 'prepare' }),
      },
    );
    expect(prep1.status).toBe(200);
    const prep1Json = (await prep1.json()) as {
      claimId: string;
      fencingToken: number;
      baseY: number;
    };

    const seedDoc = await syncDocFromBoardWs(s.board_id, s.editor_token);
    const stagedB64 = stageJobUpdate(
      seedDoc,
      completedCluster,
      prep1Json.fencingToken,
      prep1Json.baseY,
    );
    seedDoc.destroy();

    const commit1 = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ai/jobs/${completedCluster.id}/commit`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          claimId: prep1Json.claimId,
          fencingToken: prep1Json.fencingToken,
          updateBase64: stagedB64,
        }),
      },
    );
    expect(commit1.status).toBe(200);

    const confirm1 = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ai/jobs/${completedCluster.id}/apply`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phase: 'confirm',
          claimId: prep1Json.claimId,
          fencingToken: prep1Json.fencingToken,
        }),
      },
    );
    expect(confirm1.status).toBe(200);

    const prepDup = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ai/jobs/${completedCluster.id}/apply`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ phase: 'prepare' }),
      },
    );
    expect(prepDup.status).toBe(200);
    expect(((await prepDup.json()) as { alreadyConfirmed?: boolean }).alreadyConfirmed).toBe(true);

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

describe('Phase 6: M6 Fenced Apply Recovery, Claims & Integrity', () => {
  it('enforces 403 for Viewer and Commenter on /apply and /commit', async () => {
    const s = await createEvalBoard();
    const createRes = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/ai/jobs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'diagram', prompt: 'Auth check' }),
    });
    const { job } = (await createRes.json()) as { job: { id: string } };
    await pollJob(s.board_id, job.id, s.owner_token);

    for (const tok of [s.viewer_token, s.commenter_token]) {
      const deniedPrep = await SELF.fetch(
        `https://example.com/api/boards/${s.board_id}/ai/jobs/${job.id}/apply`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ phase: 'prepare' }),
        },
      );
      expect(deniedPrep.status).toBe(403);

      const deniedCommit = await SELF.fetch(
        `https://example.com/api/boards/${s.board_id}/ai/jobs/${job.id}/commit`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            claimId: 'c1',
            fencingToken: 1,
            updateBase64: toBase64(new Uint8Array([0, 0])),
          }),
        },
      );
      expect(deniedCommit.status).toBe(403);
    }
  });

  it('serializes claims, supports lease renewal, expires stale claims, and rejects stale fencing tokens', async () => {
    const s = await createEvalBoard();
    const createRes = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/ai/jobs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'diagram', prompt: 'Claim fencing' }),
    });
    const { job: queued } = (await createRes.json()) as { job: { id: string } };
    const job = await pollJob(s.board_id, queued.id, s.owner_token);

    const stub = testEnv.BOARD_DO.get(testEnv.BOARD_DO.idFromName(s.board_id));

    // Client A acquires claim with short 1000ms lease via DO
    const acqA = await stub.fetch(
      new Request(`https://internal.do/internal/ai-claims/${job.id}/acquire`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-mirro-internal': '1' },
        body: JSON.stringify({
          userId: 'user-a',
          jobType: job.type,
          resultPayload: job.resultPayload,
          inputSnapshotHash: job.inputSnapshotHash,
          leaseMs: 1000,
        }),
      }),
    );
    expect(acqA.status).toBe(200);
    const claimA = (await acqA.json()) as { claimId: string; fencingToken: number; baseY: number };

    // Concurrent Client B blocked with 409 In progress
    const concB = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ai/jobs/${job.id}/apply`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ phase: 'prepare' }),
      },
    );
    expect(concB.status).toBe(409);
    expect(((await concB.json()) as { inProgress?: boolean }).inProgress).toBe(true);

    // Client A renews lease
    const renewA = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ai/jobs/${job.id}/apply`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phase: 'renew',
          claimId: claimA.claimId,
          fencingToken: claimA.fencingToken,
        }),
      },
    );
    expect(renewA.status).toBe(200);

    // Force-expire claimA by waiting past 1000ms? Instead acquire with 1000ms? Wait: renew extended to 15s;
    // test expiry cleanly by acquiring a 1000ms claim on a second job or waiting 1.05s before renew.
    const create2 = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/ai/jobs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'diagram', prompt: 'Expiry test' }),
    });
    const { job: q2 } = (await create2.json()) as { job: { id: string } };
    const job2 = await pollJob(s.board_id, q2.id, s.owner_token);

    const acqShort = await stub.fetch(
      new Request(`https://internal.do/internal/ai-claims/${job2.id}/acquire`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-mirro-internal': '1' },
        body: JSON.stringify({
          userId: 'user-a',
          jobType: job2.type,
          resultPayload: job2.resultPayload,
          inputSnapshotHash: job2.inputSnapshotHash,
          leaseMs: 1000,
        }),
      }),
    );
    const shortClaim = (await acqShort.json()) as { claimId: string; fencingToken: number; baseY: number };
    const staleB64 = stageJobUpdate(new Y.Doc(), job2, shortClaim.fencingToken, shortClaim.baseY);

    await new Promise((r) => setTimeout(r, 1050));

    // Client B supersedes expired claim with fencingToken = 2
    const prepB = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ai/jobs/${job2.id}/apply`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ phase: 'prepare' }),
      },
    );
    expect(prepB.status).toBe(200);
    const claimB = (await prepB.json()) as { claimId: string; fencingToken: number };
    expect(claimB.fencingToken).toBe(2);

    // Client A's delayed stale commit (fencingToken = 1) is rejected with 409 Claim expired
    const staleCommit = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ai/jobs/${job2.id}/commit`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          claimId: shortClaim.claimId,
          fencingToken: shortClaim.fencingToken,
          updateBase64: staleB64,
        }),
      },
    );
    expect(staleCommit.status).toBe(409);
    expect(((await staleCommit.json()) as { claimExpired?: boolean }).claimExpired).toBe(true);
  });

  it('handles SQLite failure, post-commit in-memory DO failure, lost commit response retry, and concurrent confirmations', async () => {
    const s = await createEvalBoard();
    await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'sticky', x: 40, y: 40, w: 180, h: 120, text: 'Seed note' }),
    });

    const sumCreate = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/ai/jobs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'summary' }),
    });
    const { job: qSum } = (await sumCreate.json()) as { job: { id: string } };
    const sumJob = await pollJob(s.board_id, qSum.id, s.owner_token);

    const prep = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ai/jobs/${sumJob.id}/apply`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ phase: 'prepare' }),
      },
    );
    const claim = (await prep.json()) as { claimId: string; fencingToken: number; baseY: number };

    const liveDoc = await syncDocFromBoardWs(s.board_id, s.owner_token);
    const stagedB64 = stageJobUpdate(liveDoc, sumJob, claim.fencingToken, claim.baseY);

    const stub = testEnv.BOARD_DO.get(testEnv.BOARD_DO.idFromName(s.board_id));

    // 1. SQLite transaction failure rolls back cleanly without mutating DO objects
    const sqlFail = await stub.fetch(
      new Request(`https://internal.do/internal/ai-commit/${sumJob.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-mirro-internal': '1' },
        body: JSON.stringify({
          claimId: claim.claimId,
          fencingToken: claim.fencingToken,
          updateBase64: stagedB64,
          jobType: sumJob.type,
          resultPayload: sumJob.resultPayload,
          inputSnapshotHash: sumJob.inputSnapshotHash,
          authenticatedUserId: 'owner',
          faultPoint: 'in_sqlite',
        }),
      }),
    );
    expect(sqlFail.status).toBe(500);
    const objsAfterSqlFail = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
      headers: { Authorization: `Bearer ${s.owner_token}` },
    });
    expect(((await objsAfterSqlFail.json()) as { objects: unknown[] }).objects).toHaveLength(1);

    // 2. Post-commit in-memory DO failure still persists to SQLite; next getDoc reconstructs it
    const memFail = await stub.fetch(
      new Request(`https://internal.do/internal/ai-commit/${sumJob.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-mirro-internal': '1' },
        body: JSON.stringify({
          claimId: claim.claimId,
          fencingToken: claim.fencingToken,
          updateBase64: stagedB64,
          jobType: sumJob.type,
          resultPayload: sumJob.resultPayload,
          inputSnapshotHash: sumJob.inputSnapshotHash,
          authenticatedUserId: 'owner',
          faultPoint: 'after_sqlite_before_doc',
        }),
      }),
    );
    expect(memFail.status).toBe(500);

    // Reconstructed DO has all 1 + 3 = 4 objects!
    const objsAfterRec = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
      headers: { Authorization: `Bearer ${s.owner_token}` },
    });
    expect(((await objsAfterRec.json()) as { objects: unknown[] }).objects).toHaveLength(4);

    // 3. Lost HTTP response retry on /commit returns alreadyCommitted + acceptedUpdateBase64
    const retryCommit = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ai/jobs/${sumJob.id}/commit`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          claimId: claim.claimId,
          fencingToken: claim.fencingToken,
          updateBase64: stagedB64,
        }),
      },
    );
    expect(retryCommit.status).toBe(200);
    const retryJson = (await retryCommit.json()) as {
      alreadyCommitted?: boolean;
      acceptedUpdateBase64?: string;
    };
    expect(retryJson.alreadyCommitted).toBe(true);
    expect(retryJson.acceptedUpdateBase64).toBeTruthy();

    // 4. Concurrent confirmations both return 200 idempotently
    const [c1, c2] = await Promise.all([
      SELF.fetch(`https://example.com/api/boards/${s.board_id}/ai/jobs/${sumJob.id}/apply`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phase: 'confirm',
          claimId: claim.claimId,
          fencingToken: claim.fencingToken,
        }),
      }),
      SELF.fetch(`https://example.com/api/boards/${s.board_id}/ai/jobs/${sumJob.id}/apply`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phase: 'confirm',
          claimId: claim.claimId,
          fencingToken: claim.fencingToken,
        }),
      }),
    ]);
    expect(c1.status).toBe(200);
    expect(c2.status).toBe(200);

    // 5. Client applies accepted update with LOCAL_EDIT_ORIGIN -> 1-step Undo preserves marker
    const undoMgr = new Y.UndoManager(getObjectsMap(liveDoc), {
      trackedOrigins: new Set([LOCAL_EDIT_ORIGIN]),
      captureTimeout: 0,
    });
    Y.applyUpdate(liveDoc, fromBase64(retryJson.acceptedUpdateBase64!), LOCAL_EDIT_ORIGIN);
    expect(readCanvasObjects(liveDoc)).toHaveLength(4);
    expect(getAiApplicationsMap(liveDoc).has(sumJob.id)).toBe(true);

    undoMgr.undo();
    expect(readCanvasObjects(liveDoc)).toHaveLength(1);
    expect(getAiApplicationsMap(liveDoc).has(sumJob.id)).toBe(true);
    undoMgr.redo();
    expect(readCanvasObjects(liveDoc)).toHaveLength(4);
    undoMgr.destroy();
    liveDoc.destroy();
  });

  it('rejects tampered updates, forged markers, and protects aiApplications over ordinary WS_MESSAGE_SYNC', async () => {
    const s = await createEvalBoard();
    const n1Res = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'sticky', x: 10, y: 10, w: 180, h: 120, text: 'Note 1' }),
    });
    const n2Res = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'sticky', x: 220, y: 10, w: 180, h: 120, text: 'Note 2' }),
    });
    const { id: n1Id } = (await n1Res.json()) as { id: string };
    const { id: n2Id } = (await n2Res.json()) as { id: string };

    const cRes = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/ai/jobs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'cluster', objectIds: [n1Id, n2Id] }),
    });
    const { job: qCluster } = (await cRes.json()) as { job: { id: string } };
    const clusterJob = await pollJob(s.board_id, qCluster.id, s.owner_token);

    const prep = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ai/jobs/${clusterJob.id}/apply`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ phase: 'prepare' }),
      },
    );
    const claim = (await prep.json()) as { claimId: string; fencingToken: number; baseY: number };

    // Tampered update containing an unexpected extra object
    const liveDoc = await syncDocFromBoardWs(s.board_id, s.owner_token);
    const tempTampered = new Y.Doc();
    Y.applyUpdate(tempTampered, Y.encodeStateAsUpdate(liveDoc));
    const sv = Y.encodeStateVector(tempTampered);
    applyAiProposalToDoc(
      tempTampered,
      { type: 'cluster', result: clusterJob.resultPayload! } as Parameters<typeof applyAiProposalToDoc>[1],
      LOCAL_EDIT_ORIGIN,
      { jobId: clusterJob.id, fencingToken: claim.fencingToken, baseY: claim.baseY },
    );
    createCanvasObject(tempTampered, { id: 'rogue-rect', type: 'rect', text: 'Injected' });
    const tamperedB64 = toBase64(Y.encodeStateAsUpdate(tempTampered, sv));
    tempTampered.destroy();

    const rejectedTamper = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ai/jobs/${clusterJob.id}/commit`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          claimId: claim.claimId,
          fencingToken: claim.fencingToken,
          updateBase64: tamperedB64,
        }),
      },
    );
    expect(rejectedTamper.status).toBe(409);
    expect(((await rejectedTamper.json()) as { integrityError?: boolean }).integrityError).toBe(true);

    // Concurrent edit to Note 1 triggers stale 409; force=true preserves Note 1's new text!
    await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects/${n1Id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Note 1 Concurrent Edit' }),
    });
    const freshDoc = await syncDocFromBoardWs(s.board_id, s.owner_token);
    const cleanB64 = stageJobUpdate(freshDoc, clusterJob, claim.fencingToken, claim.baseY);
    freshDoc.destroy();

    const staleCommit = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ai/jobs/${clusterJob.id}/commit`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          claimId: claim.claimId,
          fencingToken: claim.fencingToken,
          updateBase64: cleanB64,
          force: false,
        }),
      },
    );
    expect(staleCommit.status).toBe(409);
    expect(((await staleCommit.json()) as { stale?: boolean }).stale).toBe(true);

    const forceCommit = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ai/jobs/${clusterJob.id}/commit`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          claimId: claim.claimId,
          fencingToken: claim.fencingToken,
          updateBase64: cleanB64,
          force: true,
        }),
      },
    );
    expect(forceCommit.status).toBe(200);

    const afterForce = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
      headers: { Authorization: `Bearer ${s.owner_token}` },
    });
    const afterForceObjs = ((await afterForce.json()) as { objects: Array<{ id: string; text: string }> }).objects;
    expect(afterForceObjs.find((o) => o.id === n1Id)?.text).toBe('Note 1 Concurrent Edit');

    // Attempt unauthorized aiApplications marker injection over ordinary WS_MESSAGE_SYNC
    const ticketRes = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/ws-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.editor_token}` },
    });
    const { ticket } = (await ticketRes.json()) as { ticket: string };
    const wsRes = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ws?ticket=${encodeURIComponent(ticket)}`,
      { headers: { Upgrade: 'websocket' } },
    );
    expect(wsRes.status).toBe(101);
    const ws = wsRes.webSocket!;
    ws.accept();

    const forgedDoc = new Y.Doc();
    getAiApplicationsMap(forgedDoc).set('forged-job', {
      schemaVersion: 1,
      jobId: 'forged-job',
      proposalType: 'diagram',
      manifestHash: '0'.repeat(64),
      fencingToken: 1,
      createdIds: [],
      repositionedNoteIds: [],
      appliedAt: Date.now(),
    });
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, WS_MESSAGE_SYNC);
    syncProtocol.writeUpdate(enc, Y.encodeStateAsUpdate(forgedDoc));

    const wsErrPromise = new Promise<string>((resolve) => {
      ws.addEventListener('message', (ev) => {
        if (typeof ev.data === 'string' && ev.data.includes('Forbidden')) {
          resolve(ev.data);
        }
      });
    });
    ws.send(encoding.toUint8Array(enc));
    const errMsg = await wsErrPromise;
    expect(errMsg).toContain('Forbidden');
    ws.close();
    forgedDoc.destroy();
    liveDoc.destroy();
  });

  it('excludes only the originating WebSocket connection across same-user tabs and ignores spoofed connection IDs', async () => {
    const s = await createEvalBoard();

    async function connectWs(token: string) {
      const tRes = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/ws-ticket`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const { ticket } = (await tRes.json()) as { ticket: string };
      const wsRes = await SELF.fetch(
        `https://example.com/api/boards/${s.board_id}/ws?ticket=${encodeURIComponent(ticket)}`,
        { headers: { Upgrade: 'websocket' } },
      );
      expect(wsRes.status).toBe(101);
      const ws = wsRes.webSocket!;
      const doc = new Y.Doc();
      const receivedUpdates: Uint8Array[] = [];
      let wsConnectionId = '';

      const greetingPromise = new Promise<string>((resolve) => {
        ws.addEventListener('message', (ev) => {
          if (typeof ev.data === 'string') {
            const parsed = JSON.parse(ev.data) as { type?: string; wsConnectionId?: string };
            if (parsed.type === 'connection' && parsed.wsConnectionId) {
              wsConnectionId = parsed.wsConnectionId;
              resolve(wsConnectionId);
            }
            return;
          }
          if (ev.data instanceof ArrayBuffer) {
            const raw = new Uint8Array(ev.data);
            const dec = decoding.createDecoder(raw);
            if (decoding.readVarUint(dec) === WS_MESSAGE_SYNC) {
              const subType = decoding.readVarUint(dec);
              if (subType === syncProtocol.messageYjsUpdate) {
                receivedUpdates.push(raw);
              }
              const dec2 = decoding.createDecoder(raw);
              decoding.readVarUint(dec2);
              const enc = encoding.createEncoder();
              encoding.writeVarUint(enc, WS_MESSAGE_SYNC);
              syncProtocol.readSyncMessage(dec2, enc, doc, 'ws-sync');
              if (encoding.length(enc) > 1) {
                ws.send(encoding.toUint8Array(enc));
              }
            }
          }
        });
      });

      ws.accept();
      await greetingPromise;
      return { ws, doc, wsConnectionId, receivedUpdates };
    }

    const ownerTabA = await connectWs(s.owner_token);
    const ownerTabB = await connectWs(s.owner_token);
    const editorTab = await connectWs(s.editor_token);
    expect(ownerTabA.wsConnectionId).not.toBe(ownerTabB.wsConnectionId);

    // Job 1: committed by Owner from ownerTabA
    const c1 = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/ai/jobs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'diagram', prompt: 'Multi-tab broadcast' }),
    });
    const { job: q1 } = (await c1.json()) as { job: { id: string } };
    const job1 = await pollJob(s.board_id, q1.id, s.owner_token);

    const prep1 = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ai/jobs/${job1.id}/apply`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ phase: 'prepare' }),
      },
    );
    const claim1 = (await prep1.json()) as { claimId: string; fencingToken: number; baseY: number };
    const staged1 = stageJobUpdate(ownerTabA.doc, job1, claim1.fencingToken, claim1.baseY);

    const commit1 = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ai/jobs/${job1.id}/commit`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          claimId: claim1.claimId,
          fencingToken: claim1.fencingToken,
          updateBase64: staged1,
          originWsConnectionId: ownerTabA.wsConnectionId,
        }),
      },
    );
    expect(commit1.status).toBe(200);
    await new Promise((r) => setTimeout(r, 100));

    // Originating tab excluded; same-user Tab B and Editor tab both received the update
    expect(ownerTabA.receivedUpdates).toHaveLength(0);
    expect(ownerTabB.receivedUpdates.length).toBeGreaterThanOrEqual(1);
    expect(editorTab.receivedUpdates.length).toBeGreaterThanOrEqual(1);
    expect(readCanvasObjects(ownerTabB.doc).length).toBeGreaterThan(0);
    expect(readCanvasObjects(editorTab.doc).length).toBe(readCanvasObjects(ownerTabB.doc).length);

    // Job 2: Owner attempts to spoof Editor's wsConnectionId -> Editor must STILL receive broadcast
    const c2 = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/ai/jobs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'diagram', prompt: 'Spoof test' }),
    });
    const { job: q2 } = (await c2.json()) as { job: { id: string } };
    const job2 = await pollJob(s.board_id, q2.id, s.owner_token);

    const prep2 = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ai/jobs/${job2.id}/apply`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ phase: 'prepare' }),
      },
    );
    const claim2 = (await prep2.json()) as { claimId: string; fencingToken: number; baseY: number };
    const staged2 = stageJobUpdate(ownerTabB.doc, job2, claim2.fencingToken, claim2.baseY);
    const editorCountBefore = editorTab.receivedUpdates.length;

    const commit2 = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ai/jobs/${job2.id}/commit`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          claimId: claim2.claimId,
          fencingToken: claim2.fencingToken,
          updateBase64: staged2,
          originWsConnectionId: editorTab.wsConnectionId,
        }),
      },
    );
    expect(commit2.status).toBe(200);
    await new Promise((r) => setTimeout(r, 100));
    expect(editorTab.receivedUpdates.length).toBeGreaterThan(editorCountBefore);

    ownerTabA.ws.close();
    ownerTabB.ws.close();
    editorTab.ws.close();
    ownerTabA.doc.destroy();
    ownerTabB.doc.destroy();
    editorTab.doc.destroy();
  });

  it('rejects mixed WS_MESSAGE_SYNC updates combining legitimate object edits with unauthorized aiApplications markers', async () => {
    const s = await createEvalBoard();
    const tRes = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/ws-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.editor_token}` },
    });
    const { ticket } = (await tRes.json()) as { ticket: string };
    const wsRes = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ws?ticket=${encodeURIComponent(ticket)}`,
      { headers: { Upgrade: 'websocket' } },
    );
    expect(wsRes.status).toBe(101);
    const ws = wsRes.webSocket!;
    ws.accept();

    const mixedDoc = new Y.Doc();
    mixedDoc.transact(() => {
      createCanvasObject(mixedDoc, {
        id: 'legit-mixed-rect',
        type: 'rect',
        x: 50,
        y: 50,
        w: 160,
        h: 100,
        text: 'Should not persist',
      });
      getAiApplicationsMap(mixedDoc).set('mixed-forged-job', {
        schemaVersion: 1,
        jobId: 'mixed-forged-job',
        proposalType: 'diagram',
        manifestHash: '1'.repeat(64),
        fencingToken: 1,
        createdIds: ['legit-mixed-rect'],
        repositionedNoteIds: [],
        appliedAt: Date.now(),
      });
    }, LOCAL_EDIT_ORIGIN);

    const mixedEnc = encoding.createEncoder();
    encoding.writeVarUint(mixedEnc, WS_MESSAGE_SYNC);
    syncProtocol.writeUpdate(mixedEnc, Y.encodeStateAsUpdate(mixedDoc));

    const errPromise = new Promise<string>((resolve) => {
      ws.addEventListener('message', (ev) => {
        if (typeof ev.data === 'string' && ev.data.includes('Forbidden')) {
          resolve(ev.data);
        }
      });
    });
    ws.send(encoding.toUint8Array(mixedEnc));
    const errText = await errPromise;
    expect(errText).toContain('Forbidden');

    // Neither object nor marker persisted
    const afterMixedRes = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
      headers: { Authorization: `Bearer ${s.editor_token}` },
    });
    const afterMixedObjs = ((await afterMixedRes.json()) as { objects: Array<{ id: string }> }).objects;
    expect(afterMixedObjs).toHaveLength(0);

    // Ordinary canvas-only WS update still succeeds normally
    const cleanDoc = new Y.Doc();
    createCanvasObject(cleanDoc, {
      id: 'legit-clean-rect',
      type: 'rect',
      x: 80,
      y: 80,
      w: 160,
      h: 100,
      text: 'Clean WS edit',
    });
    const cleanEnc = encoding.createEncoder();
    encoding.writeVarUint(cleanEnc, WS_MESSAGE_SYNC);
    syncProtocol.writeUpdate(cleanEnc, Y.encodeStateAsUpdate(cleanDoc));
    ws.send(encoding.toUint8Array(cleanEnc));
    await new Promise((r) => setTimeout(r, 100));

    const afterCleanRes = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
      headers: { Authorization: `Bearer ${s.editor_token}` },
    });
    const afterCleanObjs = ((await afterCleanRes.json()) as { objects: Array<{ id: string }> }).objects;
    expect(afterCleanObjs.map((o) => o.id)).toEqual(['legit-clean-rect']);

    ws.close();
    mixedDoc.destroy();
    cleanDoc.destroy();
  });
});
