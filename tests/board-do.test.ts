import { describe, expect, it } from 'vitest';
import { SELF, env, runInDurableObject } from 'cloudflare:test';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { WS_MESSAGE_SYNC } from '@mirro/shared';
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

function attachSyncClient(ws: WebSocket, doc: Y.Doc): void {
  ws.addEventListener('message', (event: MessageEvent) => {
    if (!(event.data instanceof ArrayBuffer)) return;
    const decoder = decoding.createDecoder(new Uint8Array(event.data));
    const msgType = decoding.readVarUint(decoder);
    if (msgType === WS_MESSAGE_SYNC) {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, WS_MESSAGE_SYNC);
      syncProtocol.readSyncMessage(decoder, encoder, doc, 'remote');
      if (encoding.length(encoder) > 1) {
        ws.send(encoding.toUint8Array(encoder));
      }
    }
  });
}

async function openBoardSocket(boardId: string, doc: Y.Doc): Promise<WebSocket> {
  const response = await SELF.fetch(`https://example.com/api/boards/${boardId}/ws`, {
    headers: { Upgrade: 'websocket' },
  });
  expect(response.status).toBe(101);
  const ws = response.webSocket;
  expect(ws).toBeTruthy();
  attachSyncClient(ws!, doc);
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
});
