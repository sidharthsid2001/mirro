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
import { EvalSessionResponseSchema, WS_MESSAGE_SYNC, readCanvasObjects } from '@mirro/shared';
import { app } from '../apps/worker/src/index';
import { sha256Hex } from '../apps/worker/src/auth';

interface TestEnv {
  DB: D1Database;
  BOARD_DO: DurableObjectNamespace;
  TEST_MIGRATIONS: D1Migration[];
  ENABLE_EVAL_API: string;
}

const testEnv = env as unknown as TestEnv;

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

function attachSyncClient(ws: WebSocket, doc: Y.Doc, messages: string[] = []): void {
  ws.addEventListener('message', (event: MessageEvent) => {
    if (typeof event.data === 'string') {
      messages.push(event.data);
      return;
    }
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

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

describe('Phase 3: Auth, Permissions, D1, Eval API & WebSocket Security', () => {
  it('gates POST /api/eval/session behind ENABLE_EVAL_API', async () => {
    const disabledRes = await app.request(
      '/api/eval/session',
      { method: 'POST' },
      { ...testEnv, ENABLE_EVAL_API: 'false' },
    );
    expect(disabledRes.status).toBe(403);

    const enabledRes = await SELF.fetch('https://example.com/api/eval/session', { method: 'POST' });
    expect(enabledRes.status).toBe(200);
    const body = EvalSessionResponseSchema.parse(await enabledRes.json());

    const uniqueTokens = new Set([
      body.owner_token,
      body.editor_token,
      body.commenter_token,
      body.viewer_token,
    ]);
    expect(uniqueTokens.size).toBe(4);

    // Verify D1 stores token hashes, never plaintext tokens
    const stored = await testEnv.DB.prepare(
      'SELECT token_hash FROM access_tokens WHERE board_id = ?',
    )
      .bind(body.board_id)
      .all<{ token_hash: string }>();
    expect(stored.results).toHaveLength(4);
    const ownerHash = await sha256Hex(body.owner_token);
    expect(stored.results.some((r) => r.token_hash === ownerHash)).toBe(true);
    expect(stored.results.some((r) => r.token_hash === body.owner_token)).toBe(false);
  });

  it('rejects missing, invalid, expired, revoked, and cross-board tokens', async () => {
    const s1 = EvalSessionResponseSchema.parse(
      await (await SELF.fetch('https://example.com/api/eval/session', { method: 'POST' })).json(),
    );
    const s2 = EvalSessionResponseSchema.parse(
      await (await SELF.fetch('https://example.com/api/eval/session', { method: 'POST' })).json(),
    );

    // Missing
    expect((await SELF.fetch(`https://example.com/api/boards/${s1.board_id}/objects`)).status).toBe(
      401,
    );
    // Invalid
    expect(
      (
        await SELF.fetch(`https://example.com/api/boards/${s1.board_id}/objects`, {
          headers: { Authorization: 'Bearer invalid_token_123456' },
        })
      ).status,
    ).toBe(401);
    // Cross-board
    expect(
      (
        await SELF.fetch(`https://example.com/api/boards/${s2.board_id}/objects`, {
          headers: { Authorization: `Bearer ${s1.owner_token}` },
        })
      ).status,
    ).toBe(403);

    // Revoked token
    const ownerHash = await sha256Hex(s1.owner_token);
    await testEnv.DB.prepare('UPDATE access_tokens SET revoked_at = ? WHERE token_hash = ?')
      .bind(Date.now(), ownerHash)
      .run();
    expect(
      (
        await SELF.fetch(`https://example.com/api/boards/${s1.board_id}/objects`, {
          headers: { Authorization: `Bearer ${s1.owner_token}` },
        })
      ).status,
    ).toBe(401);

    // Expired token
    const editorHash = await sha256Hex(s1.editor_token);
    await testEnv.DB.prepare('UPDATE access_tokens SET expires_at = ? WHERE token_hash = ?')
      .bind(Date.now() - 1000, editorHash)
      .run();
    expect(
      (
        await SELF.fetch(`https://example.com/api/boards/${s1.board_id}/objects`, {
          headers: { Authorization: `Bearer ${s1.editor_token}` },
        })
      ).status,
    ).toBe(401);
  });

  it('enforces owner/editor/commenter/viewer permission matrix on REST endpoints', async () => {
    const s = EvalSessionResponseSchema.parse(
      await (await SELF.fetch('https://example.com/api/eval/session', { method: 'POST' })).json(),
    );

    const payload = JSON.stringify({ type: 'sticky', x: 10, y: 20, w: 200, h: 120, text: 'Hello' });

    // Viewer & Commenter can read
    for (const tok of [s.viewer_token, s.commenter_token]) {
      const readRes = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
        headers: { Authorization: `Bearer ${tok}` },
      });
      expect(readRes.status).toBe(200);

      // Cannot create
      const createRes = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
        body: payload,
      });
      expect(createRes.status).toBe(403);
    }

    // Editor can create & update
    const createdRes = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
      body: payload,
    });
    expect(createdRes.status).toBe(201);
    const { id } = (await createdRes.json()) as { id: string };

    // Viewer cannot patch
    const viewerPatch = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/objects/${id}`,
      {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${s.viewer_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Hacked' }),
      },
    );
    expect(viewerPatch.status).toBe(403);

    // Owner can patch
    const ownerPatch = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/objects/${id}`,
      {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Updated by Owner' }),
      },
    );
    expect(ownerPatch.status).toBe(200);

    // Missing object returns 404
    const missingPatch = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/objects/does-not-exist`,
      {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Nope' }),
      },
    );
    expect(missingPatch.status).toBe(404);
  });

  it('supports workspaces, boards, and revocable share links', async () => {
    const authRes = await SELF.fetch('https://example.com/api/auth/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'Alice' }),
    });
    expect(authRes.status).toBe(201);
    const { token } = (await authRes.json()) as { token: string };

    const wsRes = await SELF.fetch('https://example.com/api/workspaces', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Design Team' }),
    });
    expect(wsRes.status).toBe(201);
    const { workspace } = (await wsRes.json()) as { workspace: { id: string } };

    const boardRes = await SELF.fetch(`https://example.com/api/workspaces/${workspace.id}/boards`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Architecture' }),
    });
    expect(boardRes.status).toBe(201);
    const { board } = (await boardRes.json()) as { board: { id: string } };

    const shareRes = await SELF.fetch(`https://example.com/api/boards/${board.id}/shares`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'editor', expiresInSeconds: 3600 }),
    });
    expect(shareRes.status).toBe(201);
    const { share } = (await shareRes.json()) as { share: { id: string; token: string } };

    const redeemRes = await SELF.fetch('https://example.com/api/shares/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: share.token }),
    });
    expect(redeemRes.status).toBe(200);
    const redeemed = (await redeemRes.json()) as { board_id: string; role: string; token: string };
    expect(redeemed.board_id).toBe(board.id);
    expect(redeemed.role).toBe('editor');

    // Revoke share link and confirm further redemption fails
    const revokeRes = await SELF.fetch(
      `https://example.com/api/boards/${board.id}/shares/${share.id}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    expect(revokeRes.status).toBe(200);

    const redeemAfterRevoke = await SELF.fetch('https://example.com/api/shares/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: share.token }),
    });
    expect(redeemAfterRevoke.status).toBe(401);
  });

  it('shares the exact same Yjs document between REST Evaluation API, WebSocket clients, and DO recovery', async () => {
    const s = EvalSessionResponseSchema.parse(
      await (await SELF.fetch('https://example.com/api/eval/session', { method: 'POST' })).json(),
    );

    // 1. Issue one-time WebSocket ticket for editor
    const ticketRes = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/ws-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.editor_token}` },
    });
    expect(ticketRes.status).toBe(200);
    const { ticket } = (await ticketRes.json()) as { ticket: string };

    // 2. Connect browser-style Yjs client
    const wsRes = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ws?ticket=${encodeURIComponent(ticket)}`,
      { headers: { Upgrade: 'websocket' } },
    );
    expect(wsRes.status).toBe(101);
    const ws = wsRes.webSocket!;
    const browserDoc = new Y.Doc();
    attachSyncClient(ws, browserDoc);
    ws.accept();
    ws.send(encodeSyncStep1(browserDoc));

    // Reusing the one-time ticket must fail
    const reusedRes = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ws?ticket=${encodeURIComponent(ticket)}`,
      { headers: { Upgrade: 'websocket' } },
    );
    expect(reusedRes.status).toBe(401);

    // 3. Create an object via Evaluation REST API (including connector conversion)
    const createRes = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.owner_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'rect', x: 50, y: 60, w: 180, h: 120, text: 'From REST' }),
    });
    expect(createRes.status).toBe(201);
    const { id } = (await createRes.json()) as { id: string };

    // 4. Verify browser Yjs client receives the update
    await waitFor(() => readCanvasObjects(browserDoc).some((o) => o.id === id));
    expect(readCanvasObjects(browserDoc).find((o) => o.id === id)?.text).toBe('From REST');

    // 5. Modify the object from the browser Yjs client
    const objMap = browserDoc.getMap<Y.Map<unknown>>('objects').get(id)!;
    browserDoc.transact(() => {
      const yText = objMap.get('text') as Y.Text;
      yText.delete(0, yText.length);
      yText.insert(0, 'Edited in Browser');
    });
    ws.send(encodeDocUpdate(browserDoc));
    await new Promise((r) => setTimeout(r, 50));

    // 6. Verify REST GET returns the browser-edited object
    const listRes = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
      headers: { Authorization: `Bearer ${s.viewer_token}` },
    });
    const listBody = (await listRes.json()) as { objects: Array<{ id: string; text: string }> };
    expect(listBody.objects.find((o) => o.id === id)?.text).toBe('Edited in Browser');
    ws.close();

    // 7. Force DO reinitialization & verify REST GET still agrees
    const doId = testEnv.BOARD_DO.idFromName(s.board_id);
    const stub = testEnv.BOARD_DO.get(doId);
    await expect(
      runInDurableObject(stub, (_inst, state) => {
        state.abort('Forced DO restart');
      }),
    ).rejects.toThrow('Forced DO restart');

    const listAfterRestart = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/objects`,
      { headers: { Authorization: `Bearer ${s.viewer_token}` } },
    );
    const afterBody = (await listAfterRestart.json()) as {
      objects: Array<{ id: string; text: string }>;
    };
    expect(afterBody.objects.find((o) => o.id === id)?.text).toBe('Edited in Browser');
  });

  it('blocks viewer and commenter WebSocket Yjs mutations on the server', async () => {
    const s = EvalSessionResponseSchema.parse(
      await (await SELF.fetch('https://example.com/api/eval/session', { method: 'POST' })).json(),
    );

    const ticketRes = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/ws-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.viewer_token}` },
    });
    const { ticket } = (await ticketRes.json()) as { ticket: string };

    const wsRes = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/ws?ticket=${encodeURIComponent(ticket)}`,
      { headers: { Upgrade: 'websocket' } },
    );
    expect(wsRes.status).toBe(101);
    const ws = wsRes.webSocket!;
    const viewerDoc = new Y.Doc();
    const textMessages: string[] = [];
    attachSyncClient(ws, viewerDoc, textMessages);
    ws.accept();

    // Viewer attempts to inject a raw Yjs update over WebSocket
    const maliciousMap = new Y.Map<unknown>();
    maliciousMap.set('id', 'hack-1');
    maliciousMap.set('type', 'sticky');
    maliciousMap.set('x', 0);
    maliciousMap.set('y', 0);
    maliciousMap.set('w', 100);
    maliciousMap.set('h', 100);
    maliciousMap.set('text', new Y.Text('Unauthorized'));
    maliciousMap.set('updatedAt', Date.now());
    viewerDoc.getMap('objects').set('hack-1', maliciousMap);

    ws.send(encodeDocUpdate(viewerDoc));
    await waitFor(() => textMessages.some((m) => m.includes('Forbidden')));
    ws.close();

    // Verify server board remains empty
    const listRes = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
      headers: { Authorization: `Bearer ${s.owner_token}` },
    });
    const body = (await listRes.json()) as { objects: unknown[] };
    expect(body.objects).toHaveLength(0);
  });
});
