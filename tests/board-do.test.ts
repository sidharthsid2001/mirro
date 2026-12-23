import { beforeAll, describe, expect, it } from 'vitest';
import {
  SELF,
  applyD1Migrations,
  env,
  runInDurableObject,
  type D1Migration,
} from 'cloudflare:test';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { WS_MESSAGE_AWARENESS, WS_MESSAGE_SYNC } from '@mirro/shared';
import type { MirroBoardDO } from '../apps/worker/src/board-do';

function encodeDocUpdate(doc: Y.Doc): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, WS_MESSAGE_SYNC);
  syncProtocol.writeUpdate(encoder, Y.encodeStateAsUpdate(doc));
  return encoding.toUint8Array(encoder);
}

function encodeSyncStep1(doc: Y.Doc): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, WS_MESSAGE_SYNC);
  syncProtocol.writeSyncStep1(encoder, doc);
  return encoding.toUint8Array(encoder);
}

function encodeAwarenessFrame(
  awareness: awarenessProtocol.Awareness,
  clientIds: number[],
): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, WS_MESSAGE_AWARENESS);
  encoding.writeVarUint8Array(
    encoder,
    awarenessProtocol.encodeAwarenessUpdate(awareness, clientIds),
  );
  return encoding.toUint8Array(encoder);
}

function attachSyncClient(
  ws: WebSocket,
  doc: Y.Doc,
  awareness?: awarenessProtocol.Awareness,
): void {
  ws.addEventListener('message', (event: MessageEvent) => {
    if (!(event.data instanceof ArrayBuffer)) return;
    const decoder = decoding.createDecoder(new Uint8Array(event.data));
    const msgType = decoding.readVarUint(decoder);
    if (msgType === WS_MESSAGE_SYNC) {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, WS_MESSAGE_SYNC);
      syncProtocol.readSyncMessage(decoder, encoder, doc, 'remote');
      if (encoding.length(encoder) > 1 && ws.readyState === WebSocket.OPEN) {
        ws.send(encoding.toUint8Array(encoder));
      }
      return;
    }
    if (msgType === WS_MESSAGE_AWARENESS && awareness) {
      const update = decoding.readVarUint8Array(decoder);
      awarenessProtocol.applyAwarenessUpdate(awareness, update, 'remote');
    }
  });
}

async function openBoardSocket(
  boardId: string,
  doc: Y.Doc,
  awareness?: awarenessProtocol.Awareness,
  ticket?: string,
): Promise<WebSocket> {
  const query = ticket ? `?ticket=${encodeURIComponent(ticket)}` : '';
  const response = await SELF.fetch(`https://example.com/api/boards/${boardId}/ws${query}`, {
    headers: { Upgrade: 'websocket' },
  });
  expect(response.status).toBe(101);
  const ws = response.webSocket;
  expect(ws).toBeTruthy();
  attachSyncClient(ws!, doc, awareness);
  ws!.accept();
  ws!.send(encodeSyncStep1(doc));
  return ws!;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

interface TestEnv {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

describe('MirroBoardDO WebSocket & SQLite recovery', () => {
  it('rejects invalid board IDs and missing WebSocket upgrade headers', async () => {
    const badId = await SELF.fetch('https://example.com/api/boards/bad$id/ws', {
      headers: { Upgrade: 'websocket' },
    });
    expect(badId.status).toBe(400);

    const noUpgrade = await SELF.fetch('https://example.com/api/boards/demo-board/ws');
    expect(noUpgrade.status).toBe(426);
  });

  it('synchronizes updates between two WebSocket clients and persists to SQLite', async () => {
    const boardId = `sync-board-${crypto.randomUUID()}`;
    const docA = new Y.Doc();
    const docB = new Y.Doc();

    const wsA = await openBoardSocket(boardId, docA);
    const wsB = await openBoardSocket(boardId, docB);

    docA.getMap('notes').set('note-1', { id: 'note-1', text: 'Synced via DO' });
    wsA.send(encodeDocUpdate(docA));

    await waitFor(() => docB.getMap('notes').has('note-1'));

    expect(docB.getMap('notes').get('note-1')).toEqual({
      id: 'note-1',
      text: 'Synced via DO',
    });

    const id = env.BOARD_DO.idFromName(boardId);
    const stub = env.BOARD_DO.get(id);
    const stats = await runInDurableObject(stub, (instance: MirroBoardDO) => {
      return instance.getPersistenceStats();
    });
    expect(stats.updateCount).toBeGreaterThanOrEqual(1);

    wsA.close();
    wsB.close();
  });

  it('isolates different boards and reconstructs state after DO reinitialization', async () => {
    const boardA = `isolated-a-${crypto.randomUUID()}`;
    const boardB = `isolated-b-${crypto.randomUUID()}`;

    const docA = new Y.Doc();
    const wsA = await openBoardSocket(boardA, docA);
    docA.getMap('notes').set('only-a', { id: 'only-a', text: 'Board A Note' });
    wsA.send(encodeDocUpdate(docA));

    const idA = env.BOARD_DO.idFromName(boardA);
    const stubA = env.BOARD_DO.get(idA);
    await waitFor(async () => false).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 50));
    wsA.close();

    // Verify Board B does not contain Board A's note
    const docB = new Y.Doc();
    const wsB = await openBoardSocket(boardB, docB);
    await new Promise((r) => setTimeout(r, 50));
    expect(docB.getMap('notes').has('only-a')).toBe(false);
    wsB.close();

    // Insert corrupted & unsupported records, then abort DO to force full reinitialization
    await expect(
      runInDurableObject(stubA, (_instance, state) => {
        state.storage.sql.exec(
          'INSERT INTO board_updates (update_payload, created_at, schema_version) VALUES (?, ?, ?)',
          new Uint8Array([255, 0, 1, 2]),
          Date.now(),
          1,
        );
        state.storage.sql.exec(
          'INSERT INTO board_updates (update_payload, created_at, schema_version) VALUES (?, ?, ?)',
          new Uint8Array([1, 2, 3]),
          Date.now(),
          99,
        );
        state.abort('Simulated DO eviction');
      }),
    ).rejects.toThrow('Simulated DO eviction');

    // Reconnect a fresh client to Board A after DO reinitialization
    const docA2 = new Y.Doc();
    const wsA2 = await openBoardSocket(boardA, docA2);
    await waitFor(() => docA2.getMap('notes').has('only-a'));

    expect(docA2.getMap('notes').get('only-a')).toEqual({
      id: 'only-a',
      text: 'Board A Note',
    });
    wsA2.close();
  });

  it('removes disconnected awareness state immediately and rejects stale re-application', async () => {
    const boardId = `awareness-cleanup-${crypto.randomUUID()}`;
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const awA = new awarenessProtocol.Awareness(docA);
    const awB = new awarenessProtocol.Awareness(docB);

    const wsA = await openBoardSocket(boardId, docA, awA);
    const wsB = await openBoardSocket(boardId, docB, awB);

    awA.setLocalState({ user: { name: 'Alice', color: '#2563eb', cursor: { x: 10, y: 20 } } });
    // Advance clock > 1 via cursor move
    awA.setLocalState({ user: { name: 'Alice', color: '#2563eb', cursor: { x: 40, y: 60 } } });
    const olderUpdate = awarenessProtocol.encodeAwarenessUpdate(awA, [docA.clientID]);
    wsA.send(encodeAwarenessFrame(awA, [docA.clientID]));

    await waitFor(() => awB.getStates().has(docA.clientID));
    expect(
      (awB.getStates().get(docA.clientID) as { user: { cursor: { x: number } } }).user.cursor.x,
    ).toBe(40);

    // Disconnect Client A and verify Client B removes it immediately
    wsA.close(1000, 'Done');
    await waitFor(() => !awB.getStates().has(docA.clientID));

    // Applying an older update must not resurrect the disconnected client
    awarenessProtocol.applyAwarenessUpdate(awB, olderUpdate, 'remote');
    expect(awB.getStates().has(docA.clientID)).toBe(false);

    wsB.close();
    awA.destroy();
    awB.destroy();
  });

  it('restores presence when the same client reconnects with a fresh ticket', async () => {
    const evalRes = await SELF.fetch('https://example.com/api/eval/session', { method: 'POST' });
    expect(evalRes.status).toBe(200);
    const evalSession = (await evalRes.json()) as {
      board_id: string;
      owner_token: string;
      editor_token: string;
    };
    const boardId = evalSession.board_id;

    const getTicket = async (token: string) => {
      const r = await SELF.fetch(`https://example.com/api/boards/${boardId}/ws-ticket`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(r.status).toBe(200);
      const data = (await r.json()) as { ticket: string };
      expect(data.ticket).toBeTruthy();
      return data.ticket;
    };

    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const awA = new awarenessProtocol.Awareness(docA);
    const awB = new awarenessProtocol.Awareness(docB);

    const wsA1 = await openBoardSocket(
      boardId,
      docA,
      awA,
      await getTicket(evalSession.owner_token),
    );
    const wsB = await openBoardSocket(
      boardId,
      docB,
      awB,
      await getTicket(evalSession.editor_token),
    );

    awA.setLocalState({ user: { name: 'Owner', color: '#16a34a', cursor: { x: 1, y: 2 } } });
    wsA1.send(encodeAwarenessFrame(awA, [docA.clientID]));
    await waitFor(() => awB.getStates().has(docA.clientID));

    wsA1.close(1000, 'Reconnect test');
    await waitFor(() => !awB.getStates().has(docA.clientID));

    // Reconnect same Y.Doc / Awareness with fresh ticket & bumped local state clock
    const wsA2 = await openBoardSocket(
      boardId,
      docA,
      awA,
      await getTicket(evalSession.owner_token),
    );
    awA.setLocalState({ user: { name: 'Owner', color: '#16a34a', cursor: { x: 5, y: 6 } } });
    wsA2.send(encodeAwarenessFrame(awA, [docA.clientID]));

    await waitFor(() => awB.getStates().has(docA.clientID));
    expect(
      (awB.getStates().get(docA.clientID) as { user: { cursor: { x: number } } }).user.cursor.x,
    ).toBe(5);

    wsA2.close();
    wsB.close();
    awA.destroy();
    awB.destroy();
  });

  it('handles multiple simultaneous disconnects with client isolation and preserves Yjs doc objects', async () => {
    const boardId = `awareness-multi-${crypto.randomUUID()}`;
    const clients = await Promise.all(
      Array.from({ length: 5 }, async (_, idx) => {
        const doc = new Y.Doc();
        const aw = new awarenessProtocol.Awareness(doc);
        const ws = await openBoardSocket(boardId, doc, aw);
        aw.setLocalState({
          user: { name: `User-${idx}`, color: '#000', cursor: { x: idx, y: idx } },
        });
        ws.send(encodeAwarenessFrame(aw, [doc.clientID]));
        return { doc, aw, ws };
      }),
    );

    // Seed a Yjs note so we verify doc state is untouched by disconnects
    clients[0]!.doc.getMap('notes').set('keep-1', { id: 'keep-1', text: 'Preserved' });
    clients[0]!.ws.send(encodeDocUpdate(clients[0]!.doc));

    await waitFor(() =>
      clients.every((c) => clients.every((other) => c.aw.getStates().has(other.doc.clientID))),
    );

    // Disconnect clients 3 and 4 simultaneously; clients 0, 1, 2 must remain intact
    clients[3]!.ws.close(1000, 'Drop 3');
    clients[4]!.ws.close(1000, 'Drop 4');

    await waitFor(() => {
      const s0 = clients[0]!.aw.getStates();
      return (
        !s0.has(clients[3]!.doc.clientID) &&
        !s0.has(clients[4]!.doc.clientID) &&
        s0.has(clients[0]!.doc.clientID) &&
        s0.has(clients[1]!.doc.clientID) &&
        s0.has(clients[2]!.doc.clientID)
      );
    });

    // Unbound socket disconnect must not remove active clients or mutate doc
    const unboundDoc = new Y.Doc();
    const unboundWs = await openBoardSocket(boardId, unboundDoc);
    unboundWs.close(1000, 'No awareness sent');
    await new Promise((r) => setTimeout(r, 30));
    expect(clients[0]!.aw.getStates().has(clients[1]!.doc.clientID)).toBe(true);
    expect(clients[0]!.doc.getMap('notes').get('keep-1')).toEqual({
      id: 'keep-1',
      text: 'Preserved',
    });

    for (const c of clients.slice(0, 3)) {
      c.ws.close();
    }
    for (const c of clients) {
      c.aw.destroy();
    }
    unboundDoc.destroy();
  });
});
