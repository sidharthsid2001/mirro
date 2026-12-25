import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { BoardActionMenus } from './components/BoardActionMenus';
import {
  OnboardingAuthError,
  SESSION_BOARD_KEY,
  SESSION_TOKEN_KEY,
  SESSION_USER_ID_KEY,
  SESSION_WORKSPACE_KEY,
  USER_COLOR_KEY,
  USER_NAME_KEY,
  captureInitialSession,
  captureShareParamFromUrl,
  clearStoredSession,
  redeemShareToken,
  runResumableOnboarding,
} from './lib/session-auth';
import {
  LatestRequestController,
  createBoardApi,
  createWorkspaceApi,
  fetchBoardCommentCounts,
  fetchWorkspaceBoards,
  fetchWorkspaces,
  type BoardInfo,
  type WorkspaceInfo,
} from './lib/workspace-api';
import { getObjectsMap, readCanvasObjects } from './lib/board-store';
import { CanvasViewport } from './components/canvas/CanvasViewport';
import { HistoryPanel } from './components/HistoryPanel';
import { CommentsPanel } from './components/CommentsPanel';
import { NotificationsMenu } from './components/NotificationsMenu';
import { AiFacilitatorPanel } from './components/AiFacilitatorPanel';
import { WorkspaceDrawer } from './components/WorkspaceDrawer';
import { ShareModal } from './components/ShareModal';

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
  const pendingShareTokenRef = useRef<string | null | undefined>(undefined);
  if (pendingShareTokenRef.current === undefined) {
    pendingShareTokenRef.current = captureShareParamFromUrl(window.location.href, (nextUrl) =>
      window.history.replaceState({}, '', nextUrl),
    );
  }
  const initialSessionRef = useRef<ReturnType<typeof captureInitialSession> | null>(null);
  if (initialSessionRef.current === null) {
    initialSessionRef.current = captureInitialSession(
      sessionStorage,
      window.location.href,
      (nextUrl) => window.history.replaceState({}, '', nextUrl),
    );
  }
  const [boardId, setBoardId] = useState<string | null>(() => initialSessionRef.current!.boardId);
  const [authToken, setAuthToken] = useState<string>(() => initialSessionRef.current!.authToken);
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

  // Workspace, board & sharing UI state
  const [workspaces, setWorkspaces] = useState<WorkspaceInfo[]>([]);
  const [workspacesLoading, setWorkspacesLoading] = useState<boolean>(false);
  const [workspacesError, setWorkspacesError] = useState<string | null>(null);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(
    () => sessionStorage.getItem(SESSION_WORKSPACE_KEY) || null,
  );
  const [boards, setBoards] = useState<BoardInfo[]>([]);
  const [boardsLoading, setBoardsLoading] = useState<boolean>(false);
  const [boardsError, setBoardsError] = useState<string | null>(null);
  const [workspaceDrawerOpen, setWorkspaceDrawerOpen] = useState<boolean>(false);
  const [shareModalOpen, setShareModalOpen] = useState<boolean>(false);
  const [commentCounts, setCommentCounts] = useState<Record<string, number>>({});
  const [externalSelectedObjectId, setExternalSelectedObjectId] = useState<string | null>(null);

  // Landing screen state
  const [displayNameInput, setDisplayNameInput] = useState<string>(
    () => sessionStorage.getItem(USER_NAME_KEY) ?? '',
  );
  const [manualJoinOpen, setManualJoinOpen] = useState<boolean>(false);
  const [shareRedeemOpen, setShareRedeemOpen] = useState<boolean>(false);
  const [landingShareInput, setLandingShareInput] = useState<string>('');
  const [manualBoardInput, setManualBoardInput] = useState<string>(() => getUrlBoardId() ?? '');
  const [manualTokenInput, setManualTokenInput] = useState<string>('');
  const [landingBusy, setLandingBusy] = useState<boolean>(false);
  const [pendingShareToken, setPendingShareToken] = useState<string | null>(
    () => pendingShareTokenRef.current ?? null,
  );
  const [redeemingInitialShare, setRedeemingInitialShare] = useState<boolean>(() =>
    Boolean(pendingShareTokenRef.current),
  );
  const [landingError, setLandingError] = useState<string | null>(null);

  const mountedRef = useRef<boolean>(true);
  const workspacesRequestRef = useRef<LatestRequestController>(new LatestRequestController());
  const boardsRequestRef = useRef<LatestRequestController>(new LatestRequestController());
  const commentCountsRequestRef = useRef<LatestRequestController>(new LatestRequestController());

  useEffect(() => {
    mountedRef.current = true;
    const wsGuard = workspacesRequestRef.current;
    const boardsGuard = boardsRequestRef.current;
    const commentCountsGuard = commentCountsRequestRef.current;
    return () => {
      mountedRef.current = false;
      wsGuard.invalidate();
      boardsGuard.invalidate();
      commentCountsGuard.invalidate();
    };
  }, []);

  // Auto-redeem ?share=<token> when arriving via a share link
  useEffect(() => {
    if (!pendingShareToken) {
      return;
    }
    let active = true;
    setRedeemingInitialShare(true);
    void redeemShareToken({ shareToken: pendingShareToken, storage: sessionStorage })
      .then((res) => {
        if (!active) return;
        const url = new URL(window.location.href);
        url.searchParams.set('board', res.boardId);
        url.searchParams.delete('token');
        url.searchParams.delete('share');
        window.history.replaceState({}, '', url);

        workspacesRequestRef.current.invalidate();
        boardsRequestRef.current.invalidate();
        setPendingShareToken(null);
        setSelectedWorkspaceId(null);
        setBoardId(res.boardId);
        setAuthToken(res.token);
      })
      .catch((err) => {
        if (!active) return;
        setLandingShareInput(pendingShareToken);
        setShareRedeemOpen(true);
        setPendingShareToken(null);
        setLandingError(
          err instanceof Error ? err.message : 'Invalid, expired, or revoked share link.',
        );
      })
      .finally(() => {
        if (active) setRedeemingInitialShare(false);
      });
    return () => {
      active = false;
    };
  }, [pendingShareToken]);

  // Load workspaces whenever an authenticated token is active
  const loadWorkspaces = useMemo(
    () => async (tokenToUse: string) => {
      const guard = workspacesRequestRef.current;
      if (!tokenToUse) {
        guard.invalidate();
        setWorkspaces([]);
        setWorkspacesLoading(false);
        setWorkspacesError(null);
        return;
      }
      const { requestId, signal } = guard.begin();
      setWorkspacesLoading(true);
      setWorkspacesError(null);
      try {
        const list = await fetchWorkspaces(tokenToUse, fetch, signal);
        if (!mountedRef.current || !guard.isCurrent(requestId)) {
          return;
        }
        setWorkspaces(list);
        setSelectedWorkspaceId((prev) => {
          if (prev && list.some((ws) => ws.id === prev)) {
            return prev;
          }
          const stored = sessionStorage.getItem(SESSION_WORKSPACE_KEY);
          if (stored && list.some((ws) => ws.id === stored)) {
            return stored;
          }
          return null;
        });
      } catch (err) {
        if (!mountedRef.current || !guard.isCurrent(requestId)) {
          return;
        }
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        setWorkspacesError(err instanceof Error ? err.message : 'Unable to load workspaces');
      } finally {
        if (mountedRef.current && guard.isCurrent(requestId)) {
          setWorkspacesLoading(false);
        }
      }
    },
    [],
  );

  const loadBoards = useMemo(
    () => async (tokenToUse: string, wsId: string) => {
      const guard = boardsRequestRef.current;
      if (!tokenToUse || !wsId) {
        guard.invalidate();
        setBoards([]);
        setBoardsLoading(false);
        setBoardsError(null);
        return;
      }
      const { requestId, signal } = guard.begin();
      setBoardsLoading(true);
      setBoardsError(null);
      try {
        const list = await fetchWorkspaceBoards(tokenToUse, wsId, fetch, signal);
        if (!mountedRef.current || !guard.isCurrent(requestId)) {
          return;
        }
        setBoards(list);
      } catch (err) {
        if (!mountedRef.current || !guard.isCurrent(requestId)) {
          return;
        }
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        setBoardsError(err instanceof Error ? err.message : 'Unable to load boards');
      } finally {
        if (mountedRef.current && guard.isCurrent(requestId)) {
          setBoardsLoading(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    void loadWorkspaces(authToken);
  }, [authToken, loadWorkspaces]);

  useEffect(() => {
    if (!authToken || !selectedWorkspaceId) {
      boardsRequestRef.current.invalidate();
      setBoards([]);
      setBoardsLoading(false);
      setBoardsError(null);
      return;
    }
    void loadBoards(authToken, selectedWorkspaceId);
  }, [authToken, selectedWorkspaceId, loadBoards]);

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

  const loadCommentCounts = useMemo(
    () => async (tokenToUse: string, targetBoardId: string | null) => {
      const guard = commentCountsRequestRef.current;
      if (!tokenToUse || !targetBoardId) {
        guard.invalidate();
        setCommentCounts({});
        return;
      }
      const { requestId, signal } = guard.begin();
      try {
        const nextCounts = await fetchBoardCommentCounts(tokenToUse, targetBoardId, fetch, signal);
        if (!mountedRef.current || !guard.isCurrent(requestId)) {
          return;
        }
        setCommentCounts((prev) => {
          const prevKeys = Object.keys(prev);
          const nextKeys = Object.keys(nextCounts);
          if (
            prevKeys.length === nextKeys.length &&
            nextKeys.every((k) => prev[k] === nextCounts[k])
          ) {
            return prev;
          }
          return nextCounts;
        });
      } catch {
        // Ignore transient polling or abort errors
      }
    },
    [],
  );

  useEffect(() => {
    setCommentCounts({});
    if (!authToken || !activeBoardId) {
      commentCountsRequestRef.current.invalidate();
      return;
    }
    void loadCommentCounts(authToken, activeBoardId);
    const timer = window.setInterval(() => {
      void loadCommentCounts(authToken, activeBoardId);
    }, 5000);
    return () => {
      window.clearInterval(timer);
      commentCountsRequestRef.current.invalidate();
    };
  }, [authToken, activeBoardId, loadCommentCounts]);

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
      const {
        token,
        workspaceId: createdWorkspaceId,
        boardId: createdBoardId,
      } = await runResumableOnboarding({
        displayName: trimmedName,
        storage: sessionStorage,
      });

      const updatedUser: PresenceUser = { ...localUserRef.current, name: trimmedName.slice(0, 40) };
      localUserRef.current = updatedUser;
      setLocalUser(updatedUser);
      sessionStorage.setItem(USER_NAME_KEY, updatedUser.name);
      sessionStorage.setItem(SESSION_WORKSPACE_KEY, createdWorkspaceId);

      const url = new URL(window.location.href);
      url.searchParams.set('board', createdBoardId);
      url.searchParams.delete('token');
      window.history.replaceState({}, '', url);

      setSelectedWorkspaceId(createdWorkspaceId);
      setBoardId(createdBoardId);
      setAuthToken(token);
    } catch (err) {
      if (err instanceof OnboardingAuthError) {
        setAuthToken('');
        setBoardId('');
        setSelectedWorkspaceId(null);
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
    setAuthToken(tok);
  };

  const handleRedeemShareInput = async (shareInput: string) => {
    const res = await redeemShareToken({ shareToken: shareInput, storage: sessionStorage });
    const url = new URL(window.location.href);
    url.searchParams.set('board', res.boardId);
    url.searchParams.delete('token');
    url.searchParams.delete('share');
    window.history.replaceState({}, '', url);

    setSelectedWorkspaceId(null);
    setWorkspaces([]);
    setBoards([]);
    setRightPanel('none');
    setBoardId(res.boardId);
    setAuthToken(res.token);
  };

  const handleLandingShareSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!landingShareInput.trim()) {
      setLandingError('Paste a share URL or token to continue.');
      return;
    }
    setLandingBusy(true);
    setLandingError(null);
    try {
      await handleRedeemShareInput(landingShareInput);
    } catch (err) {
      setLandingError(err instanceof Error ? err.message : 'Unable to redeem share link.');
    } finally {
      setLandingBusy(false);
    }
  };

  const handleSelectWorkspace = (wsId: string) => {
    if (wsId !== selectedWorkspaceId) {
      boardsRequestRef.current.invalidate();
      setBoards([]);
      setBoardsError(null);
    }
    setSelectedWorkspaceId(wsId);
    sessionStorage.setItem(SESSION_WORKSPACE_KEY, wsId);
  };

  const handleSelectBoard = (nextBoardId: string, nextWorkspaceId: string | null) => {
    sessionStorage.setItem(SESSION_BOARD_KEY, nextBoardId);
    if (nextWorkspaceId) {
      sessionStorage.setItem(SESSION_WORKSPACE_KEY, nextWorkspaceId);
      setSelectedWorkspaceId(nextWorkspaceId);
    }

    const url = new URL(window.location.href);
    url.searchParams.set('board', nextBoardId);
    url.searchParams.delete('token');
    window.history.replaceState({}, '', url);

    setRightPanel('none');
    setSelectedIds([]);
    setBoardId(nextBoardId);
  };

  const handleCreateWorkspace = async (name: string) => {
    if (!authToken) {
      throw new Error('Authentication required to create a workspace.');
    }
    const created = await createWorkspaceApi(authToken, name);
    await loadWorkspaces(authToken);
    handleSelectWorkspace(created.id);
  };

  const handleCreateBoard = async (wsId: string, title: string) => {
    if (!authToken) {
      throw new Error('Authentication required to create a board.');
    }
    const created = await createBoardApi(authToken, wsId, title);
    await loadBoards(authToken, wsId);
    handleSelectBoard(created.id, wsId);
  };

  const handleSignOut = () => {
    commentCountsRequestRef.current.invalidate();
    workspacesRequestRef.current.invalidate();
    boardsRequestRef.current.invalidate();
    clearStoredSession(sessionStorage);
    const url = new URL(window.location.href);
    url.searchParams.delete('board');
    url.searchParams.delete('token');
    url.searchParams.delete('share');
    window.history.replaceState({}, '', url);
    setAuthToken('');
    setBoardId(null);
    setSelectedWorkspaceId(null);
    setWorkspaces([]);
    setWorkspacesLoading(false);
    setWorkspacesError(null);
    setBoards([]);
    setBoardsLoading(false);
    setBoardsError(null);
    setCommentCounts({});
    setExternalSelectedObjectId(null);
    setWorkspaceDrawerOpen(false);
    setShareModalOpen(false);
    setRole(null);
    setAuthError(null);
    setRightPanel('none');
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

  const handleExternalSelectionApplied = useCallback(() => {
    setExternalSelectedObjectId(null);
  }, []);

  const handleOpenComments = useCallback((objectId: string) => {
    setExternalSelectedObjectId(objectId);
    setSelectedIds([objectId]);
    setRightPanel('comments');
  }, []);

  const activeWorkspace = useMemo(
    () => workspaces.find((ws) => ws.id === selectedWorkspaceId) ?? null,
    [workspaces, selectedWorkspaceId],
  );
  const activeBoardMeta = useMemo(
    () => boards.find((b) => b.id === activeBoardId) ?? null,
    [boards, activeBoardId],
  );
  const activeBoardTitle = activeBoardMeta?.title ?? activeBoardId ?? 'Board';

  if (redeemingInitialShare || (allowAnonWs === null && !authToken)) {
    return (
      <div className="landing-screen">
        <div className="landing-card">
          <h1 className="landing-title">Mirro</h1>
          <p className="meta-text">
            {redeemingInitialShare ? 'Redeeming share link...' : 'Checking session environment...'}
          </p>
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
              onClick={() => {
                setShareRedeemOpen((prev) => !prev);
                setManualJoinOpen(false);
              }}
            >
              Redeem a share link
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => {
                setManualJoinOpen((prev) => !prev);
                setShareRedeemOpen(false);
              }}
            >
              {requestedBoard || manualJoinOpen
                ? 'Sign in with bearer token'
                : 'Open existing board with token'}
            </button>
          </div>

          {shareRedeemOpen && (
            <form className="landing-form" onSubmit={(e) => void handleLandingShareSubmit(e)}>
              <label htmlFor="landing-share-input" className="landing-label">
                Share link or token
              </label>
              <input
                id="landing-share-input"
                value={landingShareInput}
                onChange={(e) => setLandingShareInput(e.target.value)}
                placeholder="Paste ?share=... link or mirro_share_..."
                disabled={landingBusy}
              />
              <button type="submit" className="btn-primary" disabled={landingBusy}>
                {landingBusy ? 'Redeeming...' : 'Join Shared Board'}
              </button>
            </form>
          )}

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
          <button
            type="button"
            className="workspace-pill-btn"
            onClick={() => setWorkspaceDrawerOpen(true)}
            data-testid="workspace-switcher-btn"
            aria-label="Open workspaces and boards switcher"
          >
            <span className="workspace-pill-ws">
              {activeWorkspace ? activeWorkspace.name : 'Workspaces'}
            </span>
            <span className="workspace-pill-sep" aria-hidden="true">
              /
            </span>
            <span className="workspace-pill-board" data-testid="active-board-title">
              {activeBoardTitle}
            </span>
          </button>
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
            onNavigateToObject={(targetBoardId, targetObjectId) => {
              if (targetBoardId !== activeBoardId) {
                handleSelectBoard(targetBoardId, selectedWorkspaceId);
              }
              if (targetObjectId) {
                setExternalSelectedObjectId(targetObjectId);
                setSelectedIds([targetObjectId]);
              }
              setRightPanel('comments');
            }}
          />
          <BoardActionMenus
            provider={provider}
            role={role}
            boardTitle={activeBoardTitle}
            objects={objects}
          />
          <button
            type="button"
            className="btn-secondary"
            onClick={() => setShareModalOpen(true)}
            data-testid="share-button"
          >
            Share
          </button>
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
            commentCounts={commentCounts}
            externalSelectedObjectId={externalSelectedObjectId}
            onExternalSelectionApplied={handleExternalSelectionApplied}
            onOpenComments={handleOpenComments}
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
            onCommentsChanged={() => void loadCommentCounts(authToken, activeBoardId)}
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
      <WorkspaceDrawer
        open={workspaceDrawerOpen}
        onClose={() => setWorkspaceDrawerOpen(false)}
        authToken={authToken}
        workspaces={workspaces}
        workspacesLoading={workspacesLoading}
        workspacesError={workspacesError}
        onRetryWorkspaces={() => void loadWorkspaces(authToken)}
        selectedWorkspaceId={selectedWorkspaceId}
        onSelectWorkspace={handleSelectWorkspace}
        onCreateWorkspace={handleCreateWorkspace}
        boards={boards}
        boardsLoading={boardsLoading}
        boardsError={boardsError}
        onRetryBoards={() => {
          if (selectedWorkspaceId) {
            void loadBoards(authToken, selectedWorkspaceId);
          }
        }}
        activeBoardId={activeBoardId}
        onSelectBoard={handleSelectBoard}
        onCreateBoard={handleCreateBoard}
        onRedeemShare={handleRedeemShareInput}
      />

      <ShareModal
        open={shareModalOpen}
        onClose={() => setShareModalOpen(false)}
        boardId={activeBoardId}
        boardTitle={activeBoardTitle}
        authToken={authToken}
        role={role}
        currentUserId={sessionStorage.getItem(SESSION_USER_ID_KEY)}
        onRedeemShare={handleRedeemShareInput}
      />
    </div>
  );
}
