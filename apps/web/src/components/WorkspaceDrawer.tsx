import { useState } from 'react';
import { BoardIdSchema, canPerformBoardAction } from '@mirro/shared';
import type { BoardInfo, WorkspaceInfo } from '../lib/workspace-api';

interface WorkspaceDrawerProps {
  open: boolean;
  onClose: () => void;
  authToken: string;
  workspaces: WorkspaceInfo[];
  workspacesLoading: boolean;
  workspacesError: string | null;
  onRetryWorkspaces: () => void;
  selectedWorkspaceId: string | null;
  onSelectWorkspace: (workspaceId: string) => void;
  onCreateWorkspace: (name: string) => Promise<void>;
  boards: BoardInfo[];
  boardsLoading: boolean;
  boardsError: string | null;
  onRetryBoards: () => void;
  activeBoardId: string;
  onSelectBoard: (boardId: string, workspaceId: string | null) => void;
  onCreateBoard: (workspaceId: string, title: string) => Promise<void>;
  onRedeemShare: (shareInput: string) => Promise<void>;
}

export function WorkspaceDrawer({
  open,
  onClose,
  authToken,
  workspaces,
  workspacesLoading,
  workspacesError,
  onRetryWorkspaces,
  selectedWorkspaceId,
  onSelectWorkspace,
  onCreateWorkspace,
  boards,
  boardsLoading,
  boardsError,
  onRetryBoards,
  activeBoardId,
  onSelectBoard,
  onCreateBoard,
  onRedeemShare,
}: WorkspaceDrawerProps) {
  const [newWorkspaceName, setNewWorkspaceName] = useState('');
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  const [workspaceActionError, setWorkspaceActionError] = useState<string | null>(null);

  const [newBoardTitle, setNewBoardTitle] = useState('');
  const [creatingBoard, setCreatingBoard] = useState(false);
  const [boardActionError, setBoardActionError] = useState<string | null>(null);

  const [shareInput, setShareInput] = useState('');
  const [redeeming, setRedeeming] = useState(false);
  const [redeemError, setRedeemError] = useState<string | null>(null);

  const [manualBoardId, setManualBoardId] = useState('');
  const [manualError, setManualError] = useState<string | null>(null);

  if (!open) {
    return null;
  }

  const selectedWorkspace = workspaces.find((ws) => ws.id === selectedWorkspaceId) ?? null;
  const canCreateBoard = selectedWorkspace
    ? canPerformBoardAction(selectedWorkspace.role, 'edit')
    : false;

  const handleWorkspaceSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newWorkspaceName.trim();
    if (!trimmed) {
      setWorkspaceActionError('Enter a workspace name.');
      return;
    }
    setCreatingWorkspace(true);
    setWorkspaceActionError(null);
    try {
      await onCreateWorkspace(trimmed);
      setNewWorkspaceName('');
    } catch (err) {
      setWorkspaceActionError(err instanceof Error ? err.message : 'Unable to create workspace');
    } finally {
      setCreatingWorkspace(false);
    }
  };

  const handleBoardSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedWorkspace) {
      return;
    }
    const trimmed = newBoardTitle.trim();
    if (!trimmed) {
      setBoardActionError('Enter a board title.');
      return;
    }
    setCreatingBoard(true);
    setBoardActionError(null);
    try {
      await onCreateBoard(selectedWorkspace.id, trimmed);
      setNewBoardTitle('');
    } catch (err) {
      setBoardActionError(err instanceof Error ? err.message : 'Unable to create board');
    } finally {
      setCreatingBoard(false);
    }
  };

  const handleRedeemSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = shareInput.trim();
    if (!trimmed) {
      setRedeemError('Paste a share URL or token.');
      return;
    }
    setRedeeming(true);
    setRedeemError(null);
    try {
      await onRedeemShare(trimmed);
      setShareInput('');
      onClose();
    } catch (err) {
      setRedeemError(err instanceof Error ? err.message : 'Unable to redeem share link');
    } finally {
      setRedeeming(false);
    }
  };

  const handleManualBoardOpen = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = BoardIdSchema.safeParse(manualBoardId.trim());
    if (!parsed.success) {
      setManualError('Enter a valid Board ID.');
      return;
    }
    setManualError(null);
    onSelectBoard(parsed.data, selectedWorkspaceId);
    setManualBoardId('');
    onClose();
  };

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside
        className="workspace-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Workspaces and boards"
        data-testid="workspace-drawer"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="panel-header">
          <div>
            <h2>Workspaces &amp; Boards</h2>
            <p className="meta-text">Switch workspaces, create boards, or join via share link</p>
          </div>
          <button
            type="button"
            className="btn-secondary"
            onClick={onClose}
            aria-label="Close workspaces drawer"
          >
            Close
          </button>
        </div>

        <div className="drawer-scroll">
          <section className="drawer-section" aria-labelledby="workspaces-heading">
            <div className="section-heading-row">
              <h3 id="workspaces-heading">Workspaces</h3>
              <button
                type="button"
                className="btn-link"
                onClick={onRetryWorkspaces}
                disabled={workspacesLoading || !authToken}
              >
                Refresh
              </button>
            </div>

            {!authToken && <p className="meta-text">Sign in to view and manage your workspaces.</p>}

            {authToken && workspacesLoading && (
              <p className="meta-text" role="status">
                Loading workspaces...
              </p>
            )}

            {authToken && workspacesError && (
              <div className="inline-alert" role="alert">
                <span>{workspacesError}</span>
                <button type="button" className="btn-secondary" onClick={onRetryWorkspaces}>
                  Retry
                </button>
              </div>
            )}

            {authToken && !workspacesLoading && !workspacesError && workspaces.length === 0 && (
              <p className="meta-text">
                No workspaces found for this token. Create a workspace or open a shared board.
              </p>
            )}

            {workspaces.length > 0 && (
              <ul className="nav-list" data-testid="workspace-list">
                {workspaces.map((ws) => {
                  const isActive = ws.id === selectedWorkspaceId;
                  return (
                    <li key={ws.id}>
                      <button
                        type="button"
                        className={`nav-item ${isActive ? 'nav-item-active' : ''}`}
                        onClick={() => onSelectWorkspace(ws.id)}
                        aria-current={isActive ? 'true' : undefined}
                      >
                        <span className="nav-item-title">{ws.name}</span>
                        <span className={`role-badge role-badge-${ws.role}`}>{ws.role}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}

            {authToken && (
              <form className="inline-form" onSubmit={(e) => void handleWorkspaceSubmit(e)}>
                <label htmlFor="new-workspace-name" className="sr-only">
                  New workspace name
                </label>
                <input
                  id="new-workspace-name"
                  value={newWorkspaceName}
                  onChange={(e) => setNewWorkspaceName(e.target.value)}
                  placeholder="New workspace name"
                  maxLength={80}
                  disabled={creatingWorkspace}
                />
                <button type="submit" className="btn-primary" disabled={creatingWorkspace}>
                  {creatingWorkspace ? 'Creating...' : 'Create'}
                </button>
              </form>
            )}
            {workspaceActionError && (
              <p className="history-error" role="alert">
                {workspaceActionError}
              </p>
            )}
          </section>

          <section className="drawer-section" aria-labelledby="boards-heading">
            <div className="section-heading-row">
              <h3 id="boards-heading">
                {selectedWorkspace ? `Boards in ${selectedWorkspace.name}` : 'Boards'}
              </h3>
              {selectedWorkspace && (
                <button
                  type="button"
                  className="btn-link"
                  onClick={onRetryBoards}
                  disabled={boardsLoading}
                >
                  Refresh
                </button>
              )}
            </div>

            {!selectedWorkspace && (
              <p className="meta-text">Select a workspace above to view its boards.</p>
            )}

            {selectedWorkspace && boardsLoading && (
              <p className="meta-text" role="status">
                Loading boards...
              </p>
            )}

            {selectedWorkspace && boardsError && (
              <div className="inline-alert" role="alert">
                <span>{boardsError}</span>
                <button type="button" className="btn-secondary" onClick={onRetryBoards}>
                  Retry
                </button>
              </div>
            )}

            {selectedWorkspace && !boardsLoading && !boardsError && boards.length === 0 && (
              <p className="meta-text">This workspace has no boards yet. Create one below.</p>
            )}

            {selectedWorkspace && boards.length > 0 && (
              <ul className="nav-list" data-testid="board-list">
                {boards.map((b) => {
                  const isActive = b.id === activeBoardId;
                  return (
                    <li key={b.id}>
                      <button
                        type="button"
                        className={`nav-item ${isActive ? 'nav-item-active' : ''}`}
                        onClick={() => {
                          onSelectBoard(b.id, selectedWorkspace.id);
                          onClose();
                        }}
                        aria-current={isActive ? 'page' : undefined}
                      >
                        <span className="nav-item-title">{b.title}</span>
                        <span className="meta-text">{isActive ? 'Current' : 'Open'}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}

            {selectedWorkspace && (
              <>
                {canCreateBoard ? (
                  <form className="inline-form" onSubmit={(e) => void handleBoardSubmit(e)}>
                    <label htmlFor="new-board-title" className="sr-only">
                      New board title
                    </label>
                    <input
                      id="new-board-title"
                      value={newBoardTitle}
                      onChange={(e) => setNewBoardTitle(e.target.value)}
                      placeholder="New board title"
                      maxLength={120}
                      disabled={creatingBoard}
                    />
                    <button type="submit" className="btn-primary" disabled={creatingBoard}>
                      {creatingBoard ? 'Creating...' : 'Create'}
                    </button>
                  </form>
                ) : (
                  <p className="meta-text">
                    Your workspace role ({selectedWorkspace.role}) cannot create new boards.
                  </p>
                )}
                {boardActionError && (
                  <p className="history-error" role="alert">
                    {boardActionError}
                  </p>
                )}
              </>
            )}
          </section>

          <section className="drawer-section" aria-labelledby="redeem-heading">
            <h3 id="redeem-heading">Join via Share Link</h3>
            <form className="inline-form" onSubmit={(e) => void handleRedeemSubmit(e)}>
              <label htmlFor="drawer-share-input" className="sr-only">
                Share URL or token
              </label>
              <input
                id="drawer-share-input"
                value={shareInput}
                onChange={(e) => setShareInput(e.target.value)}
                placeholder="Paste share URL or token"
                disabled={redeeming}
              />
              <button type="submit" className="btn-secondary" disabled={redeeming}>
                {redeeming ? 'Joining...' : 'Redeem'}
              </button>
            </form>
            {redeemError && (
              <p className="history-error" role="alert">
                {redeemError}
              </p>
            )}
          </section>

          <section className="drawer-section" aria-labelledby="manual-board-heading">
            <h3 id="manual-board-heading">Open by Board ID</h3>
            <form className="inline-form" onSubmit={handleManualBoardOpen}>
              <label htmlFor="drawer-board-id" className="sr-only">
                Board ID
              </label>
              <input
                id="drawer-board-id"
                value={manualBoardId}
                onChange={(e) => setManualBoardId(e.target.value)}
                placeholder="Enter board ID"
              />
              <button type="submit" className="btn-secondary">
                Open
              </button>
            </form>
            {manualError && (
              <p className="history-error" role="alert">
                {manualError}
              </p>
            )}
          </section>
        </div>
      </aside>
    </div>
  );
}
