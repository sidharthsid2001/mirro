import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { IndexeddbPersistence } from 'y-indexeddb';
import {
  PresenceUserSchema,
  WS_MESSAGE_AWARENESS,
  WS_MESSAGE_SYNC,
  type PresenceUser,
} from '@mirro/shared';

export type ConnectionStatus = 'connecting' | 'connected' | 'reconnecting' | 'offline';

export interface CollaboratorPresence {
  clientId: number;
  user: PresenceUser;
  isLocal: boolean;
}

const REMOTE_WS_ORIGIN = 'remote-ws';

function buildWsUrl(boardId: string): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/api/boards/${encodeURIComponent(boardId)}/ws`;
}

/**
 * Coordinates Y.Doc synchronization over WebSocket, IndexedDB offline persistence,
 * and ephemeral collaborator presence via Yjs Awareness.
 */
export class MirroBoardProvider {
  readonly boardId: string;
  readonly doc: Y.Doc;
  readonly awareness: awarenessProtocol.Awareness;
  readonly indexeddb: IndexeddbPersistence;

  private ws: WebSocket | null = null;
  private status: ConnectionStatus = 'connecting';
  private manualOffline = false;
  private destroyed = false;
  private reconnectTimer: number | null = null;
  private reconnectAttempt = 0;

  private readonly statusListeners = new Set<(status: ConnectionStatus) => void>();
  private readonly syncedListeners = new Set<(synced: boolean) => void>();
  private readonly presenceListeners = new Set<(collaborators: CollaboratorPresence[]) => void>();

  constructor(boardId: string, localUser: PresenceUser) {
    this.boardId = boardId;
    this.doc = new Y.Doc();
    this.awareness = new awarenessProtocol.Awareness(this.doc);
    this.indexeddb = new IndexeddbPersistence(`mirro-board-${boardId}`, this.doc);

    this.awareness.setLocalState({ user: localUser });

    this.indexeddb.on('synced', () => {
      for (const listener of this.syncedListeners) {
        listener(true);
      }
    });

    this.doc.on('update', this.handleLocalDocUpdate);
    this.awareness.on('update', this.handleLocalAwarenessUpdate);
    this.awareness.on('change', this.emitPresence);

    window.addEventListener('online', this.handleBrowserOnline);
    window.addEventListener('offline', this.handleBrowserOffline);

    if (!navigator.onLine) {
      this.setStatus('offline');
    } else {
      this.connect();
    }
  }

  getStatus(): ConnectionStatus {
    return this.status;
  }

  isManualOffline(): boolean {
    return this.manualOffline;
  }

  onStatusChange(listener: (status: ConnectionStatus) => void): () => void {
    this.statusListeners.add(listener);
    listener(this.status);
    return () => this.statusListeners.delete(listener);
  }

  onIndexedDbSynced(listener: (synced: boolean) => void): () => void {
    this.syncedListeners.add(listener);
    if (this.indexeddb.synced) {
      listener(true);
    }
    return () => this.syncedListeners.delete(listener);
  }

  onPresenceChange(listener: (collaborators: CollaboratorPresence[]) => void): () => void {
    this.presenceListeners.add(listener);
    listener(this.getCollaborators());
    return () => this.presenceListeners.delete(listener);
  }

  getCollaborators(): CollaboratorPresence[] {
    const result: CollaboratorPresence[] = [];
    for (const [clientId, state] of this.awareness.getStates().entries()) {
      const candidate = (state as { user?: unknown } | undefined)?.user;
      const parsed = PresenceUserSchema.safeParse(candidate);
      if (!parsed.success) {
        continue;
      }
      result.push({
        clientId,
        user: parsed.data,
        isLocal: clientId === this.doc.clientID,
      });
    }
    return result.sort((a, b) => Number(b.isLocal) - Number(a.isLocal));
  }

  setLocalUser(user: PresenceUser): void {
    this.awareness.setLocalState({ user });
  }

  setManualOffline(offline: boolean): void {
    this.manualOffline = offline;
    if (offline) {
      this.clearReconnectTimer();
      if (this.ws) {
        this.ws.close(1000, 'User went offline');
        this.ws = null;
      }
      this.setStatus('offline');
    } else if (navigator.onLine) {
      this.reconnectAttempt = 0;
      this.connect();
    }
  }

  private setStatus(next: ConnectionStatus): void {
    if (this.status === next) {
      return;
    }
    this.status = next;
    for (const listener of this.statusListeners) {
      listener(next);
    }
  }

  private connect(): void {
    if (this.destroyed || this.manualOffline || !navigator.onLine) {
      return;
    }
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    this.setStatus(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');
    const ws = new WebSocket(buildWsUrl(this.boardId));
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.destroyed || this.ws !== ws) {
        return;
      }
      this.reconnectAttempt = 0;
      this.setStatus('connected');

      // Initiate Yjs sync step 1 and re-announce local presence.
      const syncEncoder = encoding.createEncoder();
      encoding.writeVarUint(syncEncoder, WS_MESSAGE_SYNC);
      syncProtocol.writeSyncStep1(syncEncoder, this.doc);
      ws.send(encoding.toUint8Array(syncEncoder));

      const awarenessEncoder = encoding.createEncoder();
      encoding.writeVarUint(awarenessEncoder, WS_MESSAGE_AWARENESS);
      encoding.writeVarUint8Array(
        awarenessEncoder,
        awarenessProtocol.encodeAwarenessUpdate(this.awareness, [this.doc.clientID]),
      );
      ws.send(encoding.toUint8Array(awarenessEncoder));
    });

    ws.addEventListener('message', (event) => {
      if (!(event.data instanceof ArrayBuffer)) {
        return;
      }
      const data = new Uint8Array(event.data);
      const decoder = decoding.createDecoder(data);
      const messageType = decoding.readVarUint(decoder);

      if (messageType === WS_MESSAGE_SYNC) {
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, WS_MESSAGE_SYNC);
        syncProtocol.readSyncMessage(decoder, encoder, this.doc, REMOTE_WS_ORIGIN);
        if (encoding.length(encoder) > 1 && ws.readyState === WebSocket.OPEN) {
          ws.send(encoding.toUint8Array(encoder));
        }
        return;
      }

      if (messageType === WS_MESSAGE_AWARENESS) {
        const awarenessUpdate = decoding.readVarUint8Array(decoder);
        awarenessProtocol.applyAwarenessUpdate(this.awareness, awarenessUpdate, REMOTE_WS_ORIGIN);
      }
    });

    ws.addEventListener('close', () => {
      if (this.ws === ws) {
        this.ws = null;
      }
      if (this.destroyed || this.manualOffline || !navigator.onLine) {
        this.setStatus('offline');
        return;
      }
      this.scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      // Close handler schedules reconnect.
    });
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    this.setStatus('reconnecting');
    const delayMs = Math.min(1000 * 2 ** this.reconnectAttempt, 10_000);
    this.reconnectAttempt += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private handleLocalDocUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === REMOTE_WS_ORIGIN || origin === this.indexeddb) {
      return;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, WS_MESSAGE_SYNC);
      syncProtocol.writeUpdate(encoder, update);
      this.ws.send(encoding.toUint8Array(encoder));
    }
  };

  private handleLocalAwarenessUpdate = (
    changed: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ): void => {
    if (origin === REMOTE_WS_ORIGIN) {
      return;
    }
    const changedClients = [...changed.added, ...changed.updated, ...changed.removed];
    if (changedClients.length === 0) {
      return;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, WS_MESSAGE_AWARENESS);
      encoding.writeVarUint8Array(
        encoder,
        awarenessProtocol.encodeAwarenessUpdate(this.awareness, changedClients),
      );
      this.ws.send(encoding.toUint8Array(encoder));
    }
  };

  private emitPresence = (): void => {
    const collaborators = this.getCollaborators();
    for (const listener of this.presenceListeners) {
      listener(collaborators);
    }
  };

  private handleBrowserOnline = (): void => {
    if (!this.manualOffline) {
      this.reconnectAttempt = 0;
      this.connect();
    }
  };

  private handleBrowserOffline = (): void => {
    this.clearReconnectTimer();
    if (this.ws) {
      this.ws.close(1000, 'Browser offline');
      this.ws = null;
    }
    this.setStatus('offline');
  };

  destroy(): void {
    this.destroyed = true;
    this.clearReconnectTimer();
    window.removeEventListener('online', this.handleBrowserOnline);
    window.removeEventListener('offline', this.handleBrowserOffline);
    this.doc.off('update', this.handleLocalDocUpdate);
    this.awareness.off('update', this.handleLocalAwarenessUpdate);
    this.awareness.off('change', this.emitPresence);
    if (this.ws) {
      this.ws.close(1000, 'Provider destroyed');
      this.ws = null;
    }
    this.awareness.destroy();
    void this.indexeddb.destroy();
    this.doc.destroy();
  }
}
