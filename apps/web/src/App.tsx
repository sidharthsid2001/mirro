import { useEffect, useMemo, useRef, useState } from 'react';
import { BoardIdSchema, type PresenceUser, type StickyNote } from '@mirro/shared';
import {
  MirroBoardProvider,
  type CollaboratorPresence,
  type ConnectionStatus,
} from './lib/board-provider';
import {
  STICKY_COLORS,
  createStickyNote,
  deleteStickyNote,
  getNotesMap,
  readStickyNotes,
  updateStickyNote,
} from './lib/board-store';

const COLLABORATOR_COLORS = ['#2563eb', '#16a34a', '#dc2626', '#9333ea', '#ea580c', '#0d9488'];

function getInitialBoardId(): string {
  const param = new URLSearchParams(window.location.search).get('board');
  const parsed = BoardIdSchema.safeParse(param);
  return parsed.success ? parsed.data : 'demo-board';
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
  const [localUser, setLocalUser] = useState<PresenceUser>(getOrCreateLocalUser);
  const localUserRef = useRef<PresenceUser>(localUser);
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [idbSynced, setIdbSynced] = useState<boolean>(false);
  const [manualOffline, setManualOffline] = useState<boolean>(false);
  const [collaborators, setCollaborators] = useState<CollaboratorPresence[]>([]);
  const [notes, setNotes] = useState<StickyNote[]>([]);
  const providerRef = useRef<MirroBoardProvider | null>(null);
  const dragStateRef = useRef<{
    noteId: string;
    startClientX: number;
    startClientY: number;
    origX: number;
    origY: number;
  } | null>(null);

  useEffect(() => {
    const provider = new MirroBoardProvider(boardId, localUserRef.current);
    providerRef.current = provider;
    setIdbSynced(provider.indexeddb.synced);
    setManualOffline(false);

    const syncNotes = () => {
      setNotes(readStickyNotes(provider.doc));
    };

    const notesMap = getNotesMap(provider.doc);
    notesMap.observe(syncNotes);
    syncNotes();

    const unsubStatus = provider.onStatusChange(setStatus);
    const unsubIdb = provider.onIndexedDbSynced(setIdbSynced);
    const unsubPresence = provider.onPresenceChange(setCollaborators);

    return () => {
      unsubStatus();
      unsubIdb();
      unsubPresence();
      notesMap.unobserve(syncNotes);
      provider.destroy();
      providerRef.current = null;
    };
  }, [boardId]);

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
  };

  const handleToggleOffline = () => {
    const provider = providerRef.current;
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
    providerRef.current?.setLocalUser(updated);
  };

  const handleAddNote = () => {
    const provider = providerRef.current;
    if (!provider) {
      return;
    }
    createStickyNote(provider.doc);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    const provider = providerRef.current;
    if (!drag || !provider) {
      return;
    }
    const dx = event.clientX - drag.startClientX;
    const dy = event.clientY - drag.startClientY;
    updateStickyNote(provider.doc, drag.noteId, {
      x: Math.max(8, Math.round(drag.origX + dx)),
      y: Math.max(8, Math.round(drag.origY + dy)),
    });
  };

  const handlePointerUp = () => {
    dragStateRef.current = null;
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
            <button type="submit" className="btn-secondary">
              Open
            </button>
          </form>
        </div>

        <div className="status-group">
          <span className={statusBadgeClass} data-testid="connection-status">
            {formatStatusLabel(status)}
          </span>
          <span className="pill pill-neutral" title="IndexedDB offline persistence">
            {idbSynced ? 'IndexedDB synced' : 'Loading local cache...'}
          </span>
          <button type="button" className="btn-secondary" onClick={handleToggleOffline}>
            {manualOffline ? 'Reconnect' : 'Go Offline'}
          </button>
        </div>
      </header>

      <section className="subbar" aria-label="Board controls and collaborators">
        <div className="toolbar-actions">
          <button type="button" className="btn-primary" onClick={handleAddNote}>
            + Add Sticky Note
          </button>
          <span className="meta-text">
            Board: <strong>{boardId}</strong> · {notes.length} notes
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
      </section>

      <main
        className="canvas-surface"
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
      >
        {notes.length === 0 ? (
          <div className="empty-state">
            <p>No sticky notes on this board yet.</p>
            <p className="meta-text">
              Click <strong>+ Add Sticky Note</strong> or open this URL in another browser window to
              collaborate in real time.
            </p>
          </div>
        ) : (
          notes.map((note) => (
            <article
              key={note.id}
              className="sticky-note"
              style={{
                left: `${note.x}px`,
                top: `${note.y}px`,
                width: `${note.w}px`,
                minHeight: `${note.h}px`,
                backgroundColor: note.color,
              }}
            >
              <div
                className="sticky-header"
                onPointerDown={(e) => {
                  dragStateRef.current = {
                    noteId: note.id,
                    startClientX: e.clientX,
                    startClientY: e.clientY,
                    origX: note.x,
                    origY: note.y,
                  };
                }}
              >
                <div className="color-picker">
                  {STICKY_COLORS.map((swatch) => (
                    <button
                      key={swatch}
                      type="button"
                      className="swatch-btn"
                      style={{ backgroundColor: swatch }}
                      aria-label={`Set note color ${swatch}`}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={() =>
                        providerRef.current &&
                        updateStickyNote(providerRef.current.doc, note.id, { color: swatch })
                      }
                    />
                  ))}
                </div>
                <button
                  type="button"
                  className="delete-btn"
                  aria-label="Delete sticky note"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() =>
                    providerRef.current && deleteStickyNote(providerRef.current.doc, note.id)
                  }
                >
                  ×
                </button>
              </div>
              <textarea
                className="sticky-textarea"
                value={note.text}
                placeholder="Write a note..."
                aria-label="Sticky note text"
                onChange={(e) =>
                  providerRef.current &&
                  updateStickyNote(providerRef.current.doc, note.id, { text: e.target.value })
                }
              />
            </article>
          ))
        )}
      </main>
    </div>
  );
}
