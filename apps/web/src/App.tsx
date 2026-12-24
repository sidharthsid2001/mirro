import { useEffect, useMemo, useRef, useState } from 'react';
import {
  BoardIdSchema,
  HealthResponseSchema,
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
import {
  OnboardingAuthError,
  SESSION_BOARD_KEY,
  SESSION_TOKEN_KEY,
  USER_COLOR_KEY,
  USER_NAME_KEY,
  captureInitialSession,
  clearStoredSession,
  runResumableOnboarding,
} from './lib/session-auth';
import { getObjectsMap, readCanvasObjects } from './lib/board-store';
import { CanvasViewport } from './components/canvas/CanvasViewport';
import { HistoryPanel } from './components/HistoryPanel';
import { CommentsPanel } from './components/CommentsPanel';
import { NotificationsMenu } from './components/NotificationsMenu';
import { AiFacilitatorPanel } from './components/AiFacilitatorPanel';

const COLLABORATOR_COLORS = ['#2563eb', '#16a34a', '#dc2626', '#9333ea', '#ea580c', '#0d9488'];

function getUrlBoardId(): string | null {
  const param = new URLSearchParams(window.location.search).get('board');
  const parsed = BoardIdSchema.safeParse(param);
  return parsed.success ? parsed.data : null;
}

function getOrCreateLocalUser(): PresenceUser {
  const storedName = sessionStorage.getItem(USER_NAME_KEY);
  const storedColor = sessionStorage.getItem(USER_COLOR_KEY);
  if (storedName && storedColor) {
    return { name: storedName, color: storedColor };
  }
  const suffix = Math.floor(100 + Math.random() * 900);
  const name = `Guest-${suffix}`;
  const color =
    COLLABORATOR_COLORS[Math.floor(Math.random() * COLLABORATOR_COLORS.length)] ?? '#2563eb';
  sessionStorage.setItem(USER_NAME_KEY, name);
  sessionStorage.setItem(USER_COLOR_KEY, color);
  return { name, color };
}

function formatStatusLabel(status: ConnectionStatus): string {
  switch (status) {
    case 'unauthenticated':
      return 'Sign in required';
    case 'auth_error':
      return 'Auth failed';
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
  const initialSessionRef = useRef<ReturnType<typeof captureInitialSession> | null>(null);
  if (initialSessionRef.current === null) {
    initialSessionRef.current = captureInitialSession(
      sessionStorage,
      window.location.href,
      (nextUrl) => window.history.replaceState({}, '', nextUrl),
    );
  }
  const [boardId, setBoardId] = useState<string | null>(() => initialSessionRef.current!.boardId);
  const [boardInput, setBoardInput] = useState<string>(boardId ?? '');
  const [authToken, setAuthToken] = useState<string>(() => initialSessionRef.current!.authToken);
  const [tokenInput, setTokenInput] = useState<string>(authToken);
  const [allowAnonWs, setAllowAnonWs] = useState<boolean | null>(null);
  const [role, setRole] = useState<BoardRole | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [localUser, setLocalUser] = useState<PresenceUser>(getOrCreateLocalUser);
  const localUserRef = useRef<PresenceUser>(localUser);
  const [status, setStatus] = useState<ConnectionStatus>('unauthenticated');
  const [idbSynced, setIdbSynced] = useState<boolean>(false);
  const [manualOffline, setManualOffline] = useState<boolean>(false);
  const [collaborators, setCollaborators] = useState<CollaboratorPresence[]>([]);
  const [objects, setObjects] = useState<CanvasObject[]>([]);
  const [undoState, setUndoState] = useState<UndoState>({ canUndo: false, canRedo: false });
  const [provider, setProvider] = useState<MirroBoardProvider | null>(null);
  const [rightPanel, setRightPanel] = useState<'none' | 'history' | 'comments' | 'ai'>('none');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  // Landing screen state
  const [displayNameInput, setDisplayNameInput] = useState<string>(
    () => sessionStorage.getItem(USER_NAME_KEY) ?? '',
  );
  const [manualJoinOpen, setManualJoinOpen] = useState<boolean>(false);
  const [manualBoardInput, setManualBoardInput] = useState<string>(() => getUrlBoardId() ?? '');
  const [manualTokenInput, setManualTokenInput] = useState<string>('');
  const [landingBusy, setLandingBusy] = useState<boolean>(false);
  const [landingError, setLandingError] = useState<string | null>(null);

  // Discover whether the active backend allows anonymous local dev WebSockets
  useEffect(() => {
    let active = true;
    void fetch('/api/health')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!active) return;
        const parsed = HealthResponseSchema.safeParse(data);
        if (parsed.success && typeof parsed.data.allowAnonWs === 'boolean') {
          setAllowAnonWs(parsed.data.allowAnonWs);
        } else if (parsed.success) {
          setAllowAnonWs(
            parsed.data.environment === 'development' || parsed.data.environment === 'test',
          );
        } else {
          setAllowAnonWs(false);
        }
      })
      .catch(() => {
        if (active) setAllowAnonWs(false);
      });
    return () => {
      active = false;
    };
  }, []);

  // In local anonymous dev mode, default `/` to `demo-board` when no token/board is specified
  const activeBoardId = useMemo(() => {
    if (boardId) return boardId;
    if (allowAnonWs === true) return 'demo-board';
    return null;
  }, [boardId, allowAnonWs]);

  const canConnect = Boolean(activeBoardId) && (Boolean(authToken) || allowAnonWs === true);

  useEffect(() => {
    if (!canConnect || !activeBoardId || allowAnonWs === null) {
      setProvider(null);
      setRole(null);
      setStatus('unauthenticated');
      return;
    }

    const nextProvider = new MirroBoardProvider(
      activeBoardId,
      localUserRef.current,
      authToken || null,
      {
        allowAnonWs,
      },
    );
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
    const unsubAuthError = nextProvider.onAuthErrorChange(setAuthError);
    const unsubIdb = nextProvider.onIndexedDbSynced(setIdbSynced);
    const unsubPresence = nextProvider.onPresenceChange(setCollaborators);
    const unsubUndo = nextProvider.onUndoStateChange(setUndoState);

    return () => {
      unsubStatus();
      unsubRole();
      unsubAuthError();
      unsubIdb();
      unsubPresence();
      unsubUndo();
      objectsMap.unobserveDeep(syncObjects);
      nextProvider.destroy();
      setProvider(null);
    };
  }, [activeBoardId, authToken, allowAnonWs, canConnect]);

  const onboardingInFlightRef = useRef(false);

  const handleStartSession = async (event: React.FormEvent) => {
    event.preventDefault();
    if (landingBusy || onboardingInFlightRef.current) {
      return;
    }
    const trimmedName = displayNameInput.trim();
    if (!trimmedName) {
      setLandingError('Please enter a display name to continue.');
      return;
    }
    onboardingInFlightRef.current = true;
    setLandingBusy(true);
    setLandingError(null);
    try {
      const { token, boardId: createdBoardId } = await runResumableOnboarding({
        displayName: trimmedName,
        storage: sessionStorage,
      });

      const updatedUser: PresenceUser = { ...localUserRef.current, name: trimmedName.slice(0, 40) };
      localUserRef.current = updatedUser;
      setLocalUser(updatedUser);
      sessionStorage.setItem(USER_NAME_KEY, updatedUser.name);

      const url = new URL(window.location.href);
      url.searchParams.set('board', createdBoardId);
      url.searchParams.delete('token');
      window.history.replaceState({}, '', url);

      setBoardId(createdBoardId);
      setBoardInput(createdBoardId);
      setAuthToken(token);
      setTokenInput(token);
    } catch (err) {
      if (err instanceof OnboardingAuthError) {
        setAuthToken('');
        setTokenInput('');
        setBoardId('');
        setBoardInput('');
        setRole(null);
        setAuthError(null);
        setLandingError(err.message);
      } else {
        setLandingError(
          err instanceof Error
            ? `${err.message} Click Continue to resume without duplicating resources.`
            : 'Session creation failed. Click Continue to resume.',
        );
      }
    } finally {
      onboardingInFlightRef.current = false;
      setLandingBusy(false);
    }
  };

  const handleManualJoin = (event: React.FormEvent) => {
    event.preventDefault();
    const targetBoard = manualBoardInput.trim() || getUrlBoardId() || '';
    const parsed = BoardIdSchema.safeParse(targetBoard);
    if (!parsed.success) {
      setLandingError('Please enter a valid Board ID.');
      return;
    }
    const tok = manualTokenInput.trim();
    if (!tok) {
      setLandingError('Please enter a bearer token to open this board.');
      return;
    }
    setLandingError(null);
    sessionStorage.setItem(SESSION_TOKEN_KEY, tok);
    sessionStorage.setItem(SESSION_BOARD_KEY, parsed.data);

    const url = new URL(window.location.href);
    url.searchParams.set('board', parsed.data);
    url.searchParams.delete('token');
    window.history.replaceState({}, '', url);

    setBoardId(parsed.data);
    setBoardInput(parsed.data);
    setAuthToken(tok);
    setTokenInput(tok);
  };

  const handleSignOut = () => {
    clearStoredSession(sessionStorage);
    const url = new URL(window.location.href);
    url.searchParams.delete('board');
    url.searchParams.delete('token');
    window.history.replaceState({}, '', url);
    setAuthToken('');
    setTokenInput('');
    setBoardId(null);
    setBoardInput('');
    setRole(null);
    setAuthError(null);
    setRightPanel('none');
  };

  const handleSwitchBoard = (event: React.FormEvent) => {
    event.preventDefault();
    const parsed = BoardIdSchema.safeParse(boardInput);
    if (!parsed.success) {
      return;
    }
    const nextToken = tokenInput.trim();
    if (nextToken) {
      sessionStorage.setItem(SESSION_TOKEN_KEY, nextToken);
    } else {
      sessionStorage.removeItem(SESSION_TOKEN_KEY);
    }
    sessionStorage.setItem(SESSION_BOARD_KEY, parsed.data);

    const url = new URL(window.location.href);
    url.searchParams.set('board', parsed.data);
    url.searchParams.delete('token');
    window.history.replaceState({}, '', url);

    setBoardId(parsed.data);
    setAuthToken(nextToken);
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
    sessionStorage.setItem(USER_NAME_KEY, updated.name);
    provider?.setLocalUser(updated);
  };

  const statusBadgeClass = useMemo(() => {
    if (status === 'connected') return 'pill pill-ok';
    if (status === 'offline' || status === 'auth_error' || status === 'unauthenticated') {
      return 'pill pill-offline';
    }
    return 'pill pill-warn';
  }, [status]);

  if (allowAnonWs === null && !authToken) {
    return (
      <div className="landing-screen">
        <div className="landing-card">
          <h1 className="landing-title">Mirro</h1>
          <p className="meta-text">Checking session environment...</p>
        </div>
      </div>
    );
  }

  if (!canConnect || !activeBoardId) {
    const requestedBoard = getUrlBoardId();
    return (
      <div className="landing-screen">
        <div className="landing-card" data-testid="landing-card">
          <h1 className="landing-title">Mirro</h1>
          <p className="landing-subtitle">
            {requestedBoard
              ? `Authentication is required to open board "${requestedBoard}".`
              : 'Real-time collaborative infinite whiteboard with CRDT sync and AI facilitation.'}
          </p>

          {!requestedBoard && (
            <form className="landing-form" onSubmit={(e) => void handleStartSession(e)}>
              <label htmlFor="landing-display-name" className="landing-label">
                Display name
              </label>
              <input
                id="landing-display-name"
                value={displayNameInput}
                onChange={(e) => setDisplayNameInput(e.target.value)}
                placeholder="Enter your name"
                maxLength={40}
                disabled={landingBusy}
                autoFocus
              />
              <button type="submit" className="btn-primary" disabled={landingBusy}>
                {landingBusy ? 'Starting session...' : 'Continue'}
              </button>
            </form>
          )}

          <div className="landing-divider">
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setManualJoinOpen((prev) => !prev)}
            >
              {requestedBoard || manualJoinOpen
                ? 'Sign in with bearer token'
                : 'Open existing board with token'}
            </button>
          </div>

          {(requestedBoard || manualJoinOpen) && (
            <form className="landing-form" onSubmit={handleManualJoin}>
              <label htmlFor="manual-board-id" className="landing-label">
                Board ID
              </label>
              <input
                id="manual-board-id"
                value={manualBoardInput}
                onChange={(e) => setManualBoardInput(e.target.value)}
                placeholder="board-id"
              />
              <label htmlFor="manual-token" className="landing-label">
                Bearer token
              </label>
              <input
                id="manual-token"
                type="password"
                value={manualTokenInput}
                onChange={(e) => setManualTokenInput(e.target.value)}
                placeholder="Paste bearer token"
              />
              <button type="submit" className="btn-primary">
                Open Board
              </button>
            </form>
          )}

          {landingError && (
            <p className="history-error" role="alert">
              {landingError}
            </p>
          )}
        </div>
      </div>
    );
  }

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
            {role === null
              ? 'Authorizing...'
              : canPerformBoardAction(role, 'edit')
                ? role
                : `${role} (read-only)`}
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
              if (targetBoardId !== activeBoardId) {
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
          {authToken && (
            <button type="button" className="btn-secondary" onClick={handleSignOut}>
              Sign out
            </button>
          )}
        </div>
      </header>

      {authError && (
        <div className="auth-error-banner" role="alert" data-testid="auth-error-banner">
          <span>{authError}</span>
          <button type="button" className="btn-secondary" onClick={handleSignOut}>
            Start new session
          </button>
        </div>
      )}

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
        {rightPanel === 'history' && role && (
          <HistoryPanel
            boardId={activeBoardId}
            authToken={authToken}
            role={role}
            onClose={() => setRightPanel('none')}
          />
        )}
        {rightPanel === 'comments' && role && (
          <CommentsPanel
            boardId={activeBoardId}
            authToken={authToken}
            role={role}
            selectedObjectId={selectedIds[0] ?? null}
            onClose={() => setRightPanel('none')}
          />
        )}
        {rightPanel === 'ai' && role && (
          <AiFacilitatorPanel
            boardId={activeBoardId}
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
