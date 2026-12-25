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
  type BoardRole,
  type Point,
  type PresenceUser,
} from '@mirro/shared';
import {
  LOCAL_EDIT_ORIGIN,
  getLegacyNotesMap,
  getObjectsMap,
  migrateLegacyNotesToObjects,
} from './board-store';

export type ConnectionStatus =
  'unauthenticated' | 'connecting' | 'connected' | 'reconnecting' | 'offline' | 'auth_error';

export interface CollaboratorPresence {
  clientId: number;
  user: PresenceUser;
  isLocal: boolean;
}

export interface UndoState {
  canUndo: boolean;
  canRedo: boolean;
}

const REMOTE_WS_ORIGIN = 'remote-ws';

function buildWsUrl(boardId: string, ticket?: string): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const base = `${protocol}//${window.location.host}/api/boards/${encodeURIComponent(boardId)}/ws`;
  return ticket ? `${base}?ticket=${encodeURIComponent(ticket)}` : base;
}

/**
 * Coordinates Y.Doc synchronization over WebSocket, IndexedDB offline persistence,
 * per-user Y.UndoManager history, and ephemeral collaborator presence/cursors via Awareness.
 */
export class MirroBoardProvider {
  readonly boardId: string;
  readonly doc: Y.Doc;
  readonly awareness: awarenessProtocol.Awareness;
  readonly indexeddb: IndexeddbPersistence;
  readonly undoManager: Y.UndoManager;

  private ws: WebSocket | null = null;
  private wsConnectionId: string | null = null;
  private status: ConnectionStatus = 'unauthenticated';
  private role: BoardRole | null = null;
  private authError: string | null = null;
  private readonly authToken: string | null;
  private readonly allowAnonWs: boolean;
  private manualOffline = false;
  private destroyed = false;
  private reconnectTimer: number | null = null;
  private reconnectAttempt = 0;
  private localUser: PresenceUser;
  private cursorRafId: number | null = null;
  private pendingCursor: Point | null | undefined = undefined;

  private readonly statusListeners = new Set<(status: ConnectionStatus) => void>();
  private readonly roleListeners = new Set<(role: BoardRole | null) => void>();
  private readonly authErrorListeners = new Set<(error: string | null) => void>();
  private readonly syncedListeners = new Set<(synced: boolean) => void>();
  private readonly presenceListeners = new Set<(collaborators: CollaboratorPresence[]) => void>();
  private readonly undoListeners = new Set<(state: UndoState) => void>();

  constructor(
    boardId: string,
    localUser: PresenceUser,
    authToken?: string | null,
    options?: { allowAnonWs?: boolean },
  ) {
    this.boardId = boardId;
    this.authToken = authToken?.trim() || null;
    this.allowAnonWs = options?.allowAnonWs === true;
    this.localUser = { ...localUser, cursor: null, selectedIds: [] };
    this.doc = new Y.Doc();
    this.awareness = new awarenessProtocol.Awareness(this.doc);
    this.indexeddb = new IndexeddbPersistence(`mirro-board-${boardId}`, this.doc);
    this.undoManager = new Y.UndoManager(getObjectsMap(this.doc), {
      trackedOrigins: new Set([LOCAL_EDIT_ORIGIN]),
      captureTimeout: 450,
    });

    this.awareness.setLocalState({ user: this.localUser });

    this.indexeddb.on('synced', () => {
      migrateLegacyNotesToObjects(this.doc);
      for (const listener of this.syncedListeners) {
        listener(true);
      }
    });

    getLegacyNotesMap(this.doc).observe(this.handleLegacyNotesChange);
    this.doc.on('update', this.handleLocalDocUpdate);
    this.awareness.on('update', this.handleLocalAwarenessUpdate);
    this.awareness.on('change', this.emitPresence);
    this.undoManager.on('stack-item-added', this.emitUndoState);
    this.undoManager.on('stack-item-popped', this.emitUndoState);
    this.undoManager.on('stack-cleared', this.emitUndoState);

    window.addEventListener('online', this.handleBrowserOnline);
    window.addEventListener('offline', this.handleBrowserOffline);

    if (!this.authToken && !this.allowAnonWs) {
      this.setStatus('unauthenticated');
    } else if (!navigator.onLine) {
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

  getWsConnectionId(): string | null {
    return this.wsConnectionId;
  }

  applyAcceptedAiUpdate(updateBytes: Uint8Array): void {
    this.stopCapturing();
    Y.applyUpdate(this.doc, updateBytes, LOCAL_EDIT_ORIGIN);
    this.stopCapturing();
  }

  onStatusChange(listener: (status: ConnectionStatus) => void): () => void {
    this.statusListeners.add(listener);
    listener(this.status);
    return () => this.statusListeners.delete(listener);
  }

  onRoleChange(listener: (role: BoardRole | null) => void): () => void {
    this.roleListeners.add(listener);
    listener(this.role);
    return () => this.roleListeners.delete(listener);
  }

  onAuthErrorChange(listener: (error: string | null) => void): () => void {
    this.authErrorListeners.add(listener);
    listener(this.authError);
    return () => this.authErrorListeners.delete(listener);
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

  onUndoStateChange(listener: (state: UndoState) => void): () => void {
    this.undoListeners.add(listener);
    listener(this.getUndoState());
    return () => this.undoListeners.delete(listener);
  }

  getUndoState(): UndoState {
    return {
      canUndo: this.undoManager.canUndo(),
      canRedo: this.undoManager.canRedo(),
    };
  }

  undo(): void {
    this.undoManager.undo();
  }

  redo(): void {
    this.undoManager.redo();
  }

  stopCapturing(): void {
    this.undoManager.stopCapturing();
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

  setLocalUser(user: Pick<PresenceUser, 'name' | 'color'>): void {
    this.localUser = { ...this.localUser, name: user.name, color: user.color };
    this.awareness.setLocalState({ user: this.localUser });
  }

  setLocalSelection(selectedIds: string[]): void {
    this.localUser = { ...this.localUser, selectedIds: selectedIds.slice(0, 100) };
    this.awareness.setLocalState({ user: this.localUser });
  }

  /**
   * Throttles cursor updates to animation frames so high-frequency pointer moves
   * do not flood the WebSocket.
   */
  setLocalCursor(cursor: Point | null): void {
    this.pendingCursor = cursor;
    if (this.cursorRafId !== null) {
      return;
    }
    this.cursorRafId = window.requestAnimationFrame(() => {
      this.cursorRafId = null;
      if (this.destroyed || this.pendingCursor === undefined) {
        return;
      }
      this.localUser = { ...this.localUser, cursor: this.pendingCursor };
      this.pendingCursor = undefined;
      this.awareness.setLocalState({ user: this.localUser });
    });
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

  private setAuthError(next: string | null): void {
    if (this.authError === next) {
      return;
    }
    this.authError = next;
    for (const listener of this.authErrorListeners) {
      listener(next);
    }
  }

  private setRole(next: BoardRole | null): void {
    if (this.role === next) {
      return;
    }
    this.role = next;
    for (const listener of this.roleListeners) {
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

    if (this.authToken) {
      this.setAuthError(null);
      this.setStatus(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');
      void this.connectWithTicket();
      return;
    }

    if (!this.allowAnonWs) {
      this.setRole(null);
      this.setStatus('unauthenticated');
      return;
    }

    this.setAuthError(null);
    this.setRole('editor');
    this.setStatus(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');
    this.openWebSocket(buildWsUrl(this.boardId));
  }

  private async connectWithTicket(): Promise<void> {
    if (!this.authToken || this.destroyed || this.manualOffline || !navigator.onLine) {
      return;
    }
    try {
      const response = await fetch(`/api/boards/${encodeURIComponent(this.boardId)}/ws-ticket`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.authToken}` },
      });
      if (response.status === 401 || response.status === 403) {
        this.setRole(null);
        this.setAuthError(
          response.status === 401
            ? 'Session expired or invalid. Please start a new session or enter a valid token.'
            : 'Access denied for this board.',
        );
        this.setStatus('auth_error');
        return;
      }
      if (!response.ok) {
        this.scheduleReconnect();
        return;
      }
      const data = (await response.json()) as { ticket: string; role: BoardRole };
      if (this.destroyed || this.manualOffline) {
        return;
      }
      this.setAuthError(null);
      this.setRole(data.role);
      this.openWebSocket(buildWsUrl(this.boardId, data.ticket));
    } catch {
      if (!this.destroyed && !this.manualOffline) {
        this.scheduleReconnect();
      }
    }
  }

  private openWebSocket(wsUrl: string): void {
    if (this.destroyed || this.manualOffline || !navigator.onLine) {
      return;
    }
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.destroyed || this.ws !== ws) {
        return;
      }
      this.reconnectAttempt = 0;
      this.setStatus('connected');

      const syncEncoder = encoding.createEncoder();
      encoding.writeVarUint(syncEncoder, WS_MESSAGE_SYNC);
      syncProtocol.writeSyncStep1(syncEncoder, this.doc);
      ws.send(encoding.toUint8Array(syncEncoder));

      // Increment local awareness clock on connect/reconnect so peers immediately
      // accept restored presence even after a disconnect removal at the prior clock.
      this.awareness.setLocalState({ user: this.localUser });
    });

    ws.addEventListener('message', (event) => {
      if (typeof event.data === 'string') {
        try {
          const parsed = JSON.parse(event.data) as { type?: string; wsConnectionId?: string };
          if (parsed.type === 'connection' && typeof parsed.wsConnectionId === 'string') {
            this.wsConnectionId = parsed.wsConnectionId;
          }
        } catch {
          // Ignore non-JSON control messages.
        }
        return;
      }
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
        this.wsConnectionId = null;
      }
      if (this.status === 'auth_error' || this.status === 'unauthenticated') {
        return;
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

  private handleLegacyNotesChange = (): void => {
    migrateLegacyNotesToObjects(this.doc);
  };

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

  private emitUndoState = (): void => {
    const state = this.getUndoState();
    for (const listener of this.undoListeners) {
      listener(state);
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
    if (this.cursorRafId !== null) {
      window.cancelAnimationFrame(this.cursorRafId);
      this.cursorRafId = null;
    }
    window.removeEventListener('online', this.handleBrowserOnline);
    window.removeEventListener('offline', this.handleBrowserOffline);
    getLegacyNotesMap(this.doc).unobserve(this.handleLegacyNotesChange);
    this.doc.off('update', this.handleLocalDocUpdate);
    this.awareness.off('update', this.handleLocalAwarenessUpdate);
    this.awareness.off('change', this.emitPresence);
    this.undoManager.off('stack-item-added', this.emitUndoState);
    this.undoManager.off('stack-item-popped', this.emitUndoState);
    this.undoManager.off('stack-cleared', this.emitUndoState);
    this.undoManager.destroy();
    if (this.ws) {
      this.ws.close(1000, 'Provider destroyed');
      this.ws = null;
    }
    this.awareness.destroy();
    void this.indexeddb.destroy();
    this.doc.destroy();
  }
}
