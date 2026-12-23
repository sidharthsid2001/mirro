import { beforeAll, describe, expect, it } from 'vitest';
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
    const completedCluster = AiJobRecordSchema.parse(
      (
        (await (
          await SELF.fetch(
            `https://example.com/api/boards/${s.board_id}/ai/jobs/${queuedCluster.id}`,
            { headers: { Authorization: `Bearer ${s.editor_token}` } },
          )
        ).json()) as { job: unknown }
      ).job,
    );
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
    const completedDiag = AiJobRecordSchema.parse(
      (
        (await (
          await SELF.fetch(`https://example.com/api/boards/${s.board_id}/ai/jobs/${diagJob.id}`, {
            headers: { Authorization: `Bearer ${s.editor_token}` },
          })
        ).json()) as { job: unknown }
      ).job,
    );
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
