import { beforeAll, describe, expect, it } from 'vitest';
import {
  applyD1Migrations,
  env,
  runInDurableObject,
  SELF,
  type D1Migration,
} from 'cloudflare:test';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import {
  EvalSessionResponseSchema,
  PersistenceDiagnosticsSchema,
  SnapshotMetadataSchema,
  WS_MESSAGE_SYNC,
  createCanvasObject,
  readCanvasObjects,
} from '@mirro/shared';
import type { CompactionFaultPoint, MirroBoardDO } from '../apps/worker/src/board-do';

interface TestEnv {
  DB: D1Database;
  BOARD_DO: DurableObjectNamespace<MirroBoardDO>;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;

function encodeSyncStep1(doc: Y.Doc): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, WS_MESSAGE_SYNC);
  syncProtocol.writeSyncStep1(encoder, doc);
  return encoding.toUint8Array(encoder);
}

function attachSyncClient(ws: WebSocket, doc: Y.Doc): void {
  ws.addEventListener('message', (event: MessageEvent) => {
    if (!(event.data instanceof ArrayBuffer)) return;
    const decoder = decoding.createDecoder(new Uint8Array(event.data));
    if (decoding.readVarUint(decoder) === WS_MESSAGE_SYNC) {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, WS_MESSAGE_SYNC);
      syncProtocol.readSyncMessage(decoder, encoder, doc, 'remote');
      if (encoding.length(encoder) > 1) {
        ws.send(encoding.toUint8Array(encoder));
      }
    }
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 2500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function createEvalBoard() {
  const res = await SELF.fetch('https://example.com/api/eval/session', { method: 'POST' });
  expect(res.status).toBe(200);
  return EvalSessionResponseSchema.parse(await res.json());
}

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

describe('Phase 4: Snapshots, Crash-Safe Compaction & Version History', () => {
  it('reconstructs legacy Phase 1-3 boards with only board_updates and no snapshot table', async () => {
    const s = await createEvalBoard();
    const stub = testEnv.BOARD_DO.get(testEnv.BOARD_DO.idFromName(s.board_id));

    const legacyDoc = new Y.Doc();
    createCanvasObject(legacyDoc, { id: 'leg-1', type: 'sticky', text: 'Legacy Sticky' });
    const legacyUpdate = Y.encodeStateAsUpdate(legacyDoc);

    // Simulate legacy DO state having only board_updates (no board_snapshots table yet)
    await runInDurableObject(stub, (_inst, state) => {
      state.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS board_updates (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          update_payload BLOB NOT NULL,
          created_at INTEGER NOT NULL,
          schema_version INTEGER NOT NULL DEFAULT 1
        )
      `);
      state.storage.sql.exec(
        'INSERT INTO board_updates (update_payload, created_at, schema_version) VALUES (?, ?, 1)',
        legacyUpdate,
        Date.now(),
      );
    });

    await expect(
      runInDurableObject(stub, (_inst, state) => {
        state.abort('Simulate legacy DO wake');
      }),
    ).rejects.toThrow('Simulate legacy DO wake');

    const res = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
      headers: { Authorization: `Bearer ${s.viewer_token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { objects: Array<{ id: string; text: string }> };
    expect(body.objects).toHaveLength(1);
    expect(body.objects[0]).toMatchObject({ id: 'leg-1', text: 'Legacy Sticky' });
  });

  it('creates verified snapshots for all 6 object types and compacts only covered updates', async () => {
    const s = await createEvalBoard();
    const stub = testEnv.BOARD_DO.get(testEnv.BOARD_DO.idFromName(s.board_id));

    const types = ['sticky', 'rect', 'ellipse', 'text', 'connector', 'frame'] as const;
    for (const type of types) {
      const r = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, x: 20, y: 30, w: 180, h: 120, text: `Obj ${type}` }),
      });
      expect(r.status).toBe(201);
    }

    const snap = await runInDurableObject(stub, async (instance) => {
      return instance.createSnapshot({ kind: 'automatic', compact: true });
    });
    expect(snap).not.toBeNull();
    expect(snap!.status).toBe('ready');
    expect(snap!.coveredUpdateId).toBe(6);

    // No-op compaction does not create duplicate snapshots
    const noop = await runInDurableObject(stub, async (instance) => {
      return instance.createSnapshot({ kind: 'automatic', compact: true });
    });
    expect(noop).toBeNull();

    // Add one incremental update AFTER snapshot boundary
    const afterRes = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'sticky', x: 50, y: 50, w: 200, h: 120, text: 'After Snap' }),
    });
    expect(afterRes.status).toBe(201);

    const diagRes = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/diagnostics`, {
      headers: { Authorization: `Bearer ${s.viewer_token}` },
    });
    const diag = PersistenceDiagnosticsSchema.parse(
      ((await diagRes.json()) as { diagnostics: unknown }).diagnostics,
    );
    expect(diag.totalUpdates).toBe(1);
    expect(diag.pendingUpdates).toBe(1);
    expect(diag.readySnapshots).toBe(1);

    // Force DO restart and verify snapshot + incremental update reconstruct all 7 objects
    await expect(
      runInDurableObject(stub, (_inst, state) => {
        state.abort('Restart after compaction');
      }),
    ).rejects.toThrow('Restart after compaction');

    const objectsRes = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
      headers: { Authorization: `Bearer ${s.viewer_token}` },
    });
    const { objects } = (await objectsRes.json()) as { objects: Array<{ text: string }> };
    expect(objects).toHaveLength(7);
    expect(objects.some((o) => o.text === 'After Snap')).toBe(true);
  });

  it('preserves all updates across fault injection at every compaction stage', async () => {
    const faults: CompactionFaultPoint[] = [
      'before_insert',
      'after_pending',
      'during_verify',
      'before_compact',
      'in_compact_tx',
    ];

    for (const faultAt of faults) {
      const s = await createEvalBoard();
      const stub = testEnv.BOARD_DO.get(testEnv.BOARD_DO.idFromName(s.board_id));

      await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'rect',
          x: 10,
          y: 10,
          w: 120,
          h: 80,
          text: `Fault ${faultAt}`,
        }),
      });

      await expect(
        runInDurableObject(stub, async (instance) => {
          return instance.createSnapshot({ kind: 'automatic', compact: true, faultAt });
        }),
      ).rejects.toThrow(`Injected fault: ${faultAt}`);

      // Verify updates were NOT deleted and no pending snapshot is active
      const diag = await runInDurableObject(stub, (instance) => instance.getDiagnostics());
      expect(diag.totalUpdates).toBe(1);
      expect(diag.readySnapshots).toBe(0);

      // Force DO restart and verify board recovers cleanly from preserved updates
      await expect(
        runInDurableObject(stub, (_inst, state) => {
          state.abort('Restart after fault');
        }),
      ).rejects.toThrow('Restart after fault');

      const objectsRes = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
        headers: { Authorization: `Bearer ${s.viewer_token}` },
      });
      const { objects } = (await objectsRes.json()) as { objects: Array<{ text: string }> };
      expect(objects).toHaveLength(1);
      expect(objects[0]!.text).toBe(`Fault ${faultAt}`);
    }
  });

  it('fails loudly if a compacted snapshot is corrupted instead of returning an empty board', async () => {
    const s = await createEvalBoard();
    const stub = testEnv.BOARD_DO.get(testEnv.BOARD_DO.idFromName(s.board_id));

    await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'sticky', x: 0, y: 0, w: 200, h: 120, text: 'Important' }),
    });

    await runInDurableObject(stub, async (instance) => {
      await instance.createSnapshot({ kind: 'automatic', compact: true });
    });

    // Corrupt snapshot checksum, commit, then abort DO
    await runInDurableObject(stub, (_inst, state) => {
      state.storage.sql.exec(`UPDATE board_snapshots SET checksum = 'deadbeef'`);
    });

    await expect(
      runInDurableObject(stub, (_inst, state) => {
        state.abort('Corrupted snap restart');
      }),
    ).rejects.toThrow('Corrupted snap restart');

    const res = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
      headers: { Authorization: `Bearer ${s.viewer_token}` },
    });
    expect(res.status).toBe(500);
  });

  it('supports named version history, permissions, live Yjs restore, and safety checkpoints', async () => {
    const s = await createEvalBoard();

    // 1. Create initial object (v1)
    const obj1Res = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'sticky', x: 10, y: 10, w: 200, h: 120, text: 'Version 1' }),
    });
    const { id: obj1Id } = (await obj1Res.json()) as { id: string };

    // Viewer & Commenter cannot save snapshots
    for (const tok of [s.viewer_token, s.commenter_token]) {
      const denied = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/snapshots`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Denied' }),
      });
      expect(denied.status).toBe(403);
    }

    // Editor saves named version
    const saveRes = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/snapshots`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Initial Brainstorm' }),
    });
    expect(saveRes.status).toBe(201);
    const { snapshot: v1Snap } = (await saveRes.json()) as { snapshot: unknown };
    const parsedV1 = SnapshotMetadataSchema.parse(v1Snap);
    expect(parsedV1.label).toBe('Initial Brainstorm');

    // Empty label rejected
    const emptyLabelRes = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/snapshots`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: '   ' }),
      },
    );
    expect(emptyLabelRes.status).toBe(400);

    // 2. Modify board after saving v1 (add obj2, update obj1)
    await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'rect', x: 300, y: 50, w: 180, h: 120, text: 'Extra Box' }),
    });
    await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects/${obj1Id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Modified Later' }),
    });

    // Connect a live WebSocket client before restoring
    const ticketRes = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/ws-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.viewer_token}` },
    });
    const { ticket } = (await ticketRes.json()) as { ticket: string };
    const wsRes = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ws?ticket=${encodeURIComponent(ticket)}`,
      { headers: { Upgrade: 'websocket' } },
    );
    const ws = wsRes.webSocket!;
    const liveDoc = new Y.Doc();
    attachSyncClient(ws, liveDoc);
    ws.accept();
    ws.send(encodeSyncStep1(liveDoc));
    await waitFor(() => readCanvasObjects(liveDoc).length === 2);

    // Viewer cannot restore
    const viewerRestore = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/snapshots/${parsedV1.id}/restore`,
      { method: 'POST', headers: { Authorization: `Bearer ${s.viewer_token}` } },
    );
    expect(viewerRestore.status).toBe(403);

    // Owner restores v1 -> live WebSocket client receives restored state!
    const restoreRes = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/snapshots/${parsedV1.id}/restore`,
      { method: 'POST', headers: { Authorization: `Bearer ${s.owner_token}` } },
    );
    expect(restoreRes.status).toBe(200);

    await waitFor(() => readCanvasObjects(liveDoc).length === 1);
    expect(readCanvasObjects(liveDoc)[0]!.text).toBe('Version 1');
    ws.close();

    // Verify safety checkpoint was created in history
    const listSnaps = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/snapshots`, {
      headers: { Authorization: `Bearer ${s.viewer_token}` },
    });
    const { snapshots } = (await listSnaps.json()) as {
      snapshots: Array<{ label: string | null; kind: string }>;
    };
    expect(snapshots.some((sn) => sn.label?.startsWith('Before restore:'))).toBe(true);
    expect(snapshots.some((sn) => sn.label === 'Initial Brainstorm')).toBe(true);
  });

  it('snapshots, compacts, and reconstructs a 2,000-object board in DO SQLite under 2 seconds', async () => {
    const s = await createEvalBoard();
    const stub = testEnv.BOARD_DO.get(testEnv.BOARD_DO.idFromName(s.board_id));

    // Seed 2,000 objects via a single Yjs update over WebSocket
    const seedDoc = new Y.Doc();
    const types = ['sticky', 'rect', 'ellipse', 'text', 'frame'] as const;
    seedDoc.transact(() => {
      for (let i = 0; i < 2000; i++) {
        createCanvasObject(seedDoc, {
          id: `do-perf-${i}`,
          type: types[i % types.length]!,
          x: (i % 50) * 240,
          y: Math.floor(i / 50) * 180,
          text: `Item ${i}`,
        });
      }
    });

    const ticketRes = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/ws-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.owner_token}` },
    });
    const { ticket } = (await ticketRes.json()) as { ticket: string };
    const wsRes = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ws?ticket=${encodeURIComponent(ticket)}`,
      { headers: { Upgrade: 'websocket' } },
    );
    const ws = wsRes.webSocket!;
    ws.accept();
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, WS_MESSAGE_SYNC);
    syncProtocol.writeUpdate(enc, Y.encodeStateAsUpdate(seedDoc));
    ws.send(encoding.toUint8Array(enc));
    await waitFor(() => false, 60).catch(() => undefined);
    ws.close();

    const snapStart = performance.now();
    const snapMeta = await runInDurableObject(stub, async (instance) => {
      const created = await instance.createSnapshot({ kind: 'automatic', compact: true });
      if (created) return created;
      // Auto-compaction already triggered by byte threshold; return latest ready snapshot.
      return instance.listSnapshotsMetadata()[0] ?? null;
    });
    const snapMs = performance.now() - snapStart;
    expect(snapMeta).not.toBeNull();

    // Force DO eviction and time reconstruction + GET /objects
    await expect(
      runInDurableObject(stub, (_inst, state) => {
        state.abort('Benchmark DO restart');
      }),
    ).rejects.toThrow('Benchmark DO restart');

    const loadStart = performance.now();
    const res = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
      headers: { Authorization: `Bearer ${s.viewer_token}` },
    });
    const loadMs = performance.now() - loadStart;
    expect(res.status).toBe(200);
    const body = (await res.json()) as { objects: unknown[] };
    expect(body.objects).toHaveLength(2000);
    expect(loadMs).toBeLessThan(2000);

    console.info(
      `[DO 2,000-object Benchmark] snapshot+compact=${snapMs.toFixed(1)}ms, size=${snapMeta!.byteLength}B, DO-restart+GET=${loadMs.toFixed(1)}ms`,
    );
  });
});
