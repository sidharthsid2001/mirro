import { DurableObject } from 'cloudflare:workers';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { WS_MESSAGE_AWARENESS, WS_MESSAGE_SYNC } from '@mirro/shared';
import type { Env } from './index';

interface SocketAttachment {
  sessionId: string;
  awarenessClientId: number | null;
}

function toUint8Array(message: string | ArrayBuffer): Uint8Array | null {
  if (typeof message === 'string') {
    return null;
  }
  return new Uint8Array(message);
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
 * Durable Object coordinating real-time Yjs synchronization for a single board.
 * Uses Cloudflare's WebSocket Hibernation API so idle boards do not remain pinned in memory.
 */
export class MirroBoardDO extends DurableObject<Env> {
  private doc: Y.Doc | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }

  protected getDoc(): Y.Doc {
    if (!this.doc) {
      const doc = new Y.Doc();
      doc.on('update', (update: Uint8Array, origin: unknown) => {
        this.handleDocUpdate(update, origin);
      });
      this.doc = doc;
    }
    return this.doc;
  }

  protected handleDocUpdate(update: Uint8Array, origin: unknown): void {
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

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected Upgrade: websocket', { status: 426 });
    }

    const doc = this.getDoc();
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    const attachment: SocketAttachment = {
      sessionId: crypto.randomUUID(),
      awarenessClientId: null,
    };

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(attachment);

    // Send initial SyncStep1 so the connecting client sends its state vector / missing updates.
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

    const doc = this.getDoc();
    const decoder = decoding.createDecoder(data);
    const messageType = decoding.readVarUint(decoder);

    if (messageType === WS_MESSAGE_SYNC) {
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
      if (firstClientId !== undefined) {
        const attachment = (ws.deserializeAttachment() as SocketAttachment | null) ?? {
          sessionId: crypto.randomUUID(),
          awarenessClientId: null,
        };
        if (attachment.awarenessClientId !== firstClientId) {
          attachment.awarenessClientId = firstClientId;
          ws.serializeAttachment(attachment);
        }
      }

      // Broadcast awareness frame to all other connected clients.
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
