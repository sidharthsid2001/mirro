import { useEffect, useMemo, useRef, useState } from 'react';
import {
  BoardIdSchema,
  canPerformBoardAction,
  type BoardRole,
  type CanvasObject,
  type PresenceUser,
} from '@mirro/shared';
import {
  MirroBoardProvider,
  type CollaboratorPresence,
  type ConnectionStatus,
  type UndoState,
} from './lib/board-provider';
import { getObjectsMap, readCanvasObjects } from './lib/board-store';
import { CanvasViewport } from './components/canvas/CanvasViewport';
import { HistoryPanel } from './components/HistoryPanel';
import { CommentsPanel } from './components/CommentsPanel';
import { NotificationsMenu } from './components/NotificationsMenu';
import { AiFacilitatorPanel } from './components/AiFacilitatorPanel';

const COLLABORATOR_COLORS = ['#2563eb', '#16a34a', '#dc2626', '#9333ea', '#ea580c', '#0d9488'];

function getInitialBoardId(): string {
  const param = new URLSearchParams(window.location.search).get('board');
  const parsed = BoardIdSchema.safeParse(param);
  return parsed.success ? parsed.data : 'demo-board';
}

function getInitialAuthToken(): string {
  return new URLSearchParams(window.location.search).get('token')?.trim() ?? '';
}

function getOrCreateLocalUser(): PresenceUser {
  const storedName = sessionStorage.getItem('mirro-user-name');
  const storedColor = sessionStorage.getItem('mirro-user-color');
  if (storedName && storedColor) {
    return { name: storedName, color: storedColor };
  }
  const suffix = Math.floor(100 + Math.random() * 900);
  const name = `Guest-${suffix}`;
  const color =
    COLLABORATOR_COLORS[Math.floor(Math.random() * COLLABORATOR_COLORS.length)] ?? '#2563eb';
  sessionStorage.setItem('mirro-user-name', name);
  sessionStorage.setItem('mirro-user-color', color);
  return { name, color };
}

function formatStatusLabel(status: ConnectionStatus): string {
  switch (status) {
    case 'connected':
      return 'Connected';
    case 'connecting':
      return 'Connecting...';
    case 'reconnecting':
      return 'Reconnecting...';
    case 'offline':
      return 'Offline (Saved locally)';
  }
}

export function App() {
  const [boardId, setBoardId] = useState<string>(getInitialBoardId);
  const [boardInput, setBoardInput] = useState<string>(boardId);
  const [authToken, setAuthToken] = useState<string>(getInitialAuthToken);
  const [tokenInput, setTokenInput] = useState<string>(authToken);
  const [role, setRole] = useState<BoardRole>('editor');
  const [localUser, setLocalUser] = useState<PresenceUser>(getOrCreateLocalUser);
  const localUserRef = useRef<PresenceUser>(localUser);
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [idbSynced, setIdbSynced] = useState<boolean>(false);
  const [manualOffline, setManualOffline] = useState<boolean>(false);
  const [collaborators, setCollaborators] = useState<CollaboratorPresence[]>([]);
  const [objects, setObjects] = useState<CanvasObject[]>([]);
  const [undoState, setUndoState] = useState<UndoState>({ canUndo: false, canRedo: false });
  const [provider, setProvider] = useState<MirroBoardProvider | null>(null);
  const [rightPanel, setRightPanel] = useState<'none' | 'history' | 'comments' | 'ai'>('none');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  useEffect(() => {
    const nextProvider = new MirroBoardProvider(boardId, localUserRef.current, authToken || null);
    setProvider(nextProvider);
    setIdbSynced(nextProvider.indexeddb.synced);
    setManualOffline(false);

    const syncObjects = () => {
      setObjects(readCanvasObjects(nextProvider.doc));
    };

    const objectsMap = getObjectsMap(nextProvider.doc);
    objectsMap.observeDeep(syncObjects);
    syncObjects();

    const unsubStatus = nextProvider.onStatusChange(setStatus);
    const unsubRole = nextProvider.onRoleChange(setRole);
    const unsubIdb = nextProvider.onIndexedDbSynced(setIdbSynced);
    const unsubPresence = nextProvider.onPresenceChange(setCollaborators);
    const unsubUndo = nextProvider.onUndoStateChange(setUndoState);

    return () => {
      unsubStatus();
      unsubRole();
      unsubIdb();
      unsubPresence();
      unsubUndo();
      objectsMap.unobserveDeep(syncObjects);
      nextProvider.destroy();
      setProvider(null);
    };
  }, [boardId, authToken]);

  const handleSwitchBoard = (event: React.FormEvent) => {
    event.preventDefault();
    const parsed = BoardIdSchema.safeParse(boardInput);
    if (!parsed.success) {
      return;
    }
    const url = new URL(window.location.href);
    url.searchParams.set('board', parsed.data);
    window.history.replaceState({}, '', url);
    setBoardId(parsed.data);
    setAuthToken(tokenInput.trim());
  };

  const handleToggleOffline = () => {
    if (!provider) {
      return;
    }
    const next = !manualOffline;
    setManualOffline(next);
    provider.setManualOffline(next);
  };

  const handleNameChange = (name: string) => {
    const trimmed = name.slice(0, 40);
    const updated: PresenceUser = { ...localUser, name: trimmed || 'Guest' };
    localUserRef.current = updated;
    setLocalUser(updated);
    sessionStorage.setItem('mirro-user-name', updated.name);
    provider?.setLocalUser(updated);
  };

  const statusBadgeClass = useMemo(() => {
    if (status === 'connected') return 'pill pill-ok';
    if (status === 'offline') return 'pill pill-offline';
    return 'pill pill-warn';
  }, [status]);

  return (
    <div className="app-layout">
      <header className="topbar">
        <div className="brand-group">
          <h1 className="brand">Mirro</h1>
          <form className="board-switcher" onSubmit={handleSwitchBoard}>
            <label htmlFor="board-id-input" className="sr-only">
              Board ID
            </label>
            <input
              id="board-id-input"
              value={boardInput}
              onChange={(e) => setBoardInput(e.target.value)}
              placeholder="board-id"
              aria-label="Board ID"
            />
            <input
              type="password"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="bearer token (optional)"
              aria-label="Bearer token"
              style={{ width: '140px' }}
            />
            <button type="submit" className="btn-secondary">
              Open
            </button>
          </form>
          <span className="pill pill-neutral" data-testid="board-role">
            {canPerformBoardAction(role, 'edit') ? role : `${role} (read-only)`}
          </span>
          <span className="meta-text">
            {objects.length} {objects.length === 1 ? 'object' : 'objects'}
          </span>
        </div>

        <div className="presence-bar">
          <label className="user-edit">
            <span>You:</span>
            <input
              value={localUser.name}
              onChange={(e) => handleNameChange(e.target.value)}
              aria-label="Your display name"
            />
          </label>
          <ul className="collaborator-list" aria-label="Connected collaborators">
            {collaborators.map((c) => (
              <li key={c.clientId} className="collaborator-chip">
                <span
                  className="color-dot"
                  style={{ backgroundColor: c.user.color }}
                  aria-hidden="true"
                />
                <span>
                  {c.user.name}
                  {c.isLocal ? ' (you)' : ''}
                </span>
              </li>
            ))}
          </ul>
        </div>

        <div className="status-group">
          <span className={statusBadgeClass} data-testid="connection-status">
            {formatStatusLabel(status)}
          </span>
          <span className="pill pill-neutral" title="IndexedDB offline persistence">
            {idbSynced ? 'IndexedDB synced' : 'Loading local cache...'}
          </span>
          <NotificationsMenu
            authToken={authToken}
            onNavigateToObject={(targetBoardId, _objectId) => {
              if (targetBoardId !== boardId) {
                setBoardInput(targetBoardId);
                setBoardId(targetBoardId);
              }
              setRightPanel('comments');
            }}
          />
          <button type="button" className="btn-secondary" onClick={handleToggleOffline}>
            {manualOffline ? 'Reconnect' : 'Go Offline'}
          </button>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => setRightPanel((prev) => (prev === 'ai' ? 'none' : 'ai'))}
            aria-expanded={rightPanel === 'ai'}
          >
            AI
          </button>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => setRightPanel((prev) => (prev === 'comments' ? 'none' : 'comments'))}
            aria-expanded={rightPanel === 'comments'}
          >
            Comments
          </button>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => setRightPanel((prev) => (prev === 'history' ? 'none' : 'history'))}
            aria-expanded={rightPanel === 'history'}
          >
            History
          </button>
        </div>
      </header>

      <div className="main-content">
        {provider && (
          <CanvasViewport
            provider={provider}
            objects={objects}
            collaborators={collaborators}
            undoState={undoState}
            onSelectionChange={setSelectedIds}
          />
        )}
        {rightPanel === 'history' && (
          <HistoryPanel
            boardId={boardId}
            authToken={authToken}
            role={role}
            onClose={() => setRightPanel('none')}
          />
        )}
        {rightPanel === 'comments' && (
          <CommentsPanel
            boardId={boardId}
            authToken={authToken}
            role={role}
            selectedObjectId={selectedIds[0] ?? null}
            onClose={() => setRightPanel('none')}
          />
        )}
        {rightPanel === 'ai' && (
          <AiFacilitatorPanel
            boardId={boardId}
            authToken={authToken}
            role={role}
            provider={provider}
            objects={objects}
            selectedIds={selectedIds}
            onClose={() => setRightPanel('none')}
          />
        )}
      </div>
    </div>
  );
}
