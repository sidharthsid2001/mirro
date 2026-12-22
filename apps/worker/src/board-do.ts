import { DurableObject } from 'cloudflare:workers';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import {
  BoardRoleSchema,
  CreateBoardObjectInputSchema,
  UpdateBoardObjectInputSchema,
  WS_MESSAGE_AWARENESS,
  WS_MESSAGE_SYNC,
  canPerformBoardAction,
  createCanvasObject,
  readCanvasObject,
  readCanvasObjects,
  getObjectsMap,
  updateCanvasObject,
  type BoardRole,
} from '@mirro/shared';
import type { Env } from './index';

const CURRENT_SCHEMA_VERSION = 1;
const RESTORE_ORIGIN = 'sqlite-restore';
const API_MUTATION_ORIGIN = 'api-mutation';

interface SocketAttachment {
  sessionId: string;
  awarenessClientId: number | null;
  userId: string;
  role: BoardRole;
}

interface StoredUpdateRow extends Record<string, SqlStorageValue> {
  id: number;
  update_payload: ArrayBuffer;
  created_at: number;
  schema_version: number;
}

function toUint8Array(message: string | ArrayBuffer): Uint8Array | null {
  if (typeof message === 'string') {
    return null;
  }
  return new Uint8Array(message);
}

function toBinaryBytes(payload: unknown): Uint8Array | null {
  if (payload instanceof Uint8Array) {
    return payload;
  }
  if (payload instanceof ArrayBuffer) {
    return new Uint8Array(payload);
  }
  return null;
}

function readAwarenessClientIds(update: Uint8Array): number[] {
  try {
    const decoder = decoding.createDecoder(update);
    const count = decoding.readVarUint(decoder);
    const ids: number[] = [];
    for (let i = 0; i < count; i++) {
      const clientId = decoding.readVarUint(decoder);
      decoding.readVarUint(decoder); // clock
      decoding.readVarString(decoder); // state json
      ids.push(clientId);
    }
    return ids;
  } catch {
    return [];
  }
}

/**
 * Durable Object coordinating real-time Yjs synchronization, SQLite persistence,
 * and server-enforced write permissions for a single board.
 */
export class MirroBoardDO extends DurableObject<Env> {
  private doc: Y.Doc | null = null;
  private schemaReady = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }

  private ensureSchema(): void {
    if (this.schemaReady) {
      return;
    }
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS board_updates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        update_payload BLOB NOT NULL,
        created_at INTEGER NOT NULL,
        schema_version INTEGER NOT NULL DEFAULT 1
      )
    `);
    this.schemaReady = true;
  }

  protected getDoc(): Y.Doc {
    if (this.doc) {
      return this.doc;
    }

    this.ensureSchema();
    const doc = new Y.Doc();
    const rows = this.ctx.storage.sql
      .exec<StoredUpdateRow>(
        'SELECT id, update_payload, created_at, schema_version FROM board_updates ORDER BY id ASC',
      )
      .toArray();

    doc.transact(() => {
      for (const row of rows) {
        if (row.schema_version !== CURRENT_SCHEMA_VERSION) {
          console.warn(
            `Skipping board update ${row.id} with unsupported schema_version=${row.schema_version}`,
          );
          continue;
        }
        const bytes = toBinaryBytes(row.update_payload);
        if (!bytes || bytes.byteLength === 0) {
          console.warn(`Skipping board update ${row.id} with empty or invalid payload`);
          continue;
        }
        try {
          Y.applyUpdate(doc, bytes, RESTORE_ORIGIN);
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Unknown error';
          console.warn(`Skipping corrupted board update ${row.id}: ${message}`);
        }
      }
    }, RESTORE_ORIGIN);

    doc.on('update', (update: Uint8Array, origin: unknown) => {
      this.handleDocUpdate(update, origin);
    });

    this.doc = doc;
    return doc;
  }

  protected handleDocUpdate(update: Uint8Array, origin: unknown): void {
    if (origin === RESTORE_ORIGIN) {
      return;
    }

    this.ensureSchema();
    this.ctx.storage.sql.exec(
      'INSERT INTO board_updates (update_payload, created_at, schema_version) VALUES (?, ?, ?)',
      update,
      Date.now(),
      CURRENT_SCHEMA_VERSION,
    );

    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, WS_MESSAGE_SYNC);
    syncProtocol.writeUpdate(encoder, update);
    const payload = encoding.toUint8Array(encoder);

    for (const client of this.ctx.getWebSockets()) {
      if (client === origin) {
        continue;
      }
      try {
        client.send(payload);
      } catch {
        // Closed or broken sockets are cleaned up via webSocketClose/webSocketError.
      }
    }
  }

  getPersistenceStats(): { updateCount: number } {
    this.ensureSchema();
    const row = this.ctx.storage.sql
      .exec<{ count: number }>('SELECT COUNT(*) AS count FROM board_updates')
      .one();
    return { updateCount: Number(row.count) };
  }

  private async handleInternalRequest(request: Request): Promise<Response> {
    if (request.headers.get('x-mirro-internal') !== '1') {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    const url = new URL(request.url);
    const doc = this.getDoc();

    if (request.method === 'GET' && url.pathname === '/internal/objects') {
      return Response.json({ objects: readCanvasObjects(doc) });
    }

    if (request.method === 'POST' && url.pathname === '/internal/objects') {
      const body: unknown = await request.json().catch(() => null);
      const parsed = CreateBoardObjectInputSchema.safeParse(body);
      if (!parsed.success) {
        return Response.json(
          { error: 'Invalid object payload', details: parsed.error.flatten() },
          { status: 400 },
        );
      }
      const created = createCanvasObject(doc, parsed.data, API_MUTATION_ORIGIN);
      return Response.json({ id: created.id }, { status: 201 });
    }

    if (request.method === 'PATCH' && url.pathname.startsWith('/internal/objects/')) {
      const objectId = decodeURIComponent(url.pathname.slice('/internal/objects/'.length));
      if (!objectId) {
        return Response.json({ error: 'Missing object ID' }, { status: 400 });
      }
      const body: unknown = await request.json().catch(() => null);
      const parsed = UpdateBoardObjectInputSchema.safeParse(body);
      if (!parsed.success) {
        return Response.json(
          { error: 'Invalid object update payload', details: parsed.error.flatten() },
          { status: 400 },
        );
      }
      const updated = updateCanvasObject(doc, objectId, parsed.data, API_MUTATION_ORIGIN);
      if (!updated) {
        return Response.json({ error: 'Object not found' }, { status: 404 });
      }
      const objMap = getObjectsMap(doc).get(objectId);
      const object = objMap ? readCanvasObject(objMap) : null;
      return Response.json({ object });
    }

    return Response.json({ error: 'Not found' }, { status: 404 });
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/internal/')) {
      return this.handleInternalRequest(request);
    }

    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected Upgrade: websocket', { status: 426 });
    }

    const parsedRole = BoardRoleSchema.safeParse(request.headers.get('x-mirro-role') ?? 'viewer');
    const role: BoardRole = parsedRole.success ? parsedRole.data : 'viewer';
    const userId = request.headers.get('x-mirro-user-id') ?? 'anonymous';

    const doc = this.getDoc();
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    const attachment: SocketAttachment = {
      sessionId: crypto.randomUUID(),
      awarenessClientId: null,
      userId,
      role,
    };

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(attachment);

    // Send initial SyncStep1 so the connecting client exchanges state vectors and missing updates.
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, WS_MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(encoder, doc);
    server.send(encoding.toUint8Array(encoder));

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const data = toUint8Array(message);
    if (!data || data.byteLength === 0) {
      return;
    }

    const attachment = (ws.deserializeAttachment() as SocketAttachment | null) ?? {
      sessionId: crypto.randomUUID(),
      awarenessClientId: null,
      userId: 'anonymous',
      role: 'viewer' as BoardRole,
    };

    const doc = this.getDoc();
    try {
      const decoder = decoding.createDecoder(data);
      const messageType = decoding.readVarUint(decoder);

      if (messageType === WS_MESSAGE_SYNC) {
        // Peek at the sync sub-message type before applying to doc so read-only roles cannot mutate state.
        const peekDecoder = decoding.createDecoder(data);
        decoding.readVarUint(peekDecoder); // messageType
        const syncSubType = decoding.readVarUint(peekDecoder);

        const isWriteSync =
          syncSubType === syncProtocol.messageYjsSyncStep2 ||
          syncSubType === syncProtocol.messageYjsUpdate;

        if (isWriteSync && !canPerformBoardAction(attachment.role, 'edit')) {
          ws.send(JSON.stringify({ error: 'Forbidden: read-only role cannot mutate board' }));
          return;
        }

        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, WS_MESSAGE_SYNC);
        syncProtocol.readSyncMessage(decoder, encoder, doc, ws);
        if (encoding.length(encoder) > 1) {
          ws.send(encoding.toUint8Array(encoder));
        }
        return;
      }

      if (messageType === WS_MESSAGE_AWARENESS) {
        const awarenessUpdate = decoding.readVarUint8Array(decoder);
        const clientIds = readAwarenessClientIds(awarenessUpdate);
        const firstClientId = clientIds[0];
        if (firstClientId !== undefined && attachment.awarenessClientId !== firstClientId) {
          attachment.awarenessClientId = firstClientId;
          ws.serializeAttachment(attachment);
        }

        for (const client of this.ctx.getWebSockets()) {
          if (client === ws) {
            continue;
          }
          try {
            client.send(data);
          } catch {
            // Ignore send failures on closing sockets.
          }
        }
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'Malformed message';
      console.warn(`Ignoring malformed WebSocket message: ${reason}`);
    }
  }

  override async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    this.broadcastAwarenessRemoval(ws);
    try {
      ws.close(code, reason);
    } catch {
      // Socket may already be closed.
    }
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    this.broadcastAwarenessRemoval(ws);
    try {
      ws.close(1011, 'WebSocket error');
    } catch {
      // Socket may already be closed.
    }
  }

  private broadcastAwarenessRemoval(ws: WebSocket): void {
    const attachment = ws.deserializeAttachment() as SocketAttachment | null;
    if (!attachment || attachment.awarenessClientId === null) {
      return;
    }

    const tempAwareness = new awarenessProtocol.Awareness(new Y.Doc());
    tempAwareness.setLocalState(null);
    const removalEncoder = encoding.createEncoder();
    encoding.writeVarUint(removalEncoder, WS_MESSAGE_AWARENESS);
    encoding.writeVarUint8Array(
      removalEncoder,
      awarenessProtocol.encodeAwarenessUpdate(tempAwareness, [attachment.awarenessClientId]),
    );
    const payload = encoding.toUint8Array(removalEncoder);

    for (const client of this.ctx.getWebSockets()) {
      if (client === ws) {
        continue;
      }
      try {
        client.send(payload);
      } catch {
        // Ignore closed sockets.
      }
    }
    tempAwareness.destroy();
  }
}
