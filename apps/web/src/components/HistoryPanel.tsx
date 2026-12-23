import { useCallback, useEffect, useState } from 'react';
import { canPerformBoardAction, type BoardRole, type SnapshotMetadata } from '@mirro/shared';

interface HistoryPanelProps {
  boardId: string;
  authToken: string;
  role: BoardRole;
  onClose: () => void;
}

export function HistoryPanel({ boardId, authToken, role, onClose }: HistoryPanelProps) {
  const [snapshots, setSnapshots] = useState<SnapshotMetadata[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [label, setLabel] = useState<string>('');
  const [saving, setSaving] = useState<boolean>(false);
  const [confirmRestoreId, setConfirmRestoreId] = useState<string | null>(null);
  const [restoring, setRestoring] = useState<boolean>(false);

  const canEdit = canPerformBoardAction(role, 'edit');

  const fetchSnapshots = useCallback(async () => {
    if (!authToken) {
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/boards/${encodeURIComponent(boardId)}/snapshots`, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (!res.ok) {
        throw new Error(`Failed to load history (HTTP ${res.status})`);
      }
      const data = (await res.json()) as { snapshots: SnapshotMetadata[] };
      setSnapshots(data.snapshots);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load history');
    } finally {
      setLoading(false);
    }
  }, [authToken, boardId]);

  useEffect(() => {
    void fetchSnapshots();
  }, [fetchSnapshots]);

  const handleSaveVersion = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = label.trim();
    if (!trimmed || !authToken || !canEdit) {
      return;
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/boards/${encodeURIComponent(boardId)}/snapshots`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${authToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ label: trimmed }),
      });
      if (!res.ok) {
        throw new Error(`Failed to save version (HTTP ${res.status})`);
      }
      setLabel('');
      setNotice(`Saved version "${trimmed}".`);
      await fetchSnapshots();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save version');
    } finally {
      setSaving(false);
    }
  };

  const handleRestore = async (snapshotId: string) => {
    if (!authToken || !canEdit) {
      return;
    }
    setRestoring(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(
        `/api/boards/${encodeURIComponent(boardId)}/snapshots/${encodeURIComponent(snapshotId)}/restore`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${authToken}` },
        },
      );
      if (!res.ok) {
        throw new Error(`Restore failed (HTTP ${res.status})`);
      }
      setConfirmRestoreId(null);
      setNotice('Restored version. A safety checkpoint was saved first.');
      await fetchSnapshots();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to restore version');
    } finally {
      setRestoring(false);
    }
  };

  const namedSnapshots = snapshots.filter((s) => s.kind === 'manual');

  return (
    <aside className="history-panel" aria-label="Board version history">
      <div className="history-header">
        <h2>Version History</h2>
        <button
          type="button"
          className="btn-secondary"
          onClick={onClose}
          aria-label="Close history"
        >
          Close
        </button>
      </div>

      {!authToken ? (
        <p className="meta-text">
          Enter a bearer token in the top bar to view, save, and restore board versions.
        </p>
      ) : (
        <>
          {canEdit ? (
            <form className="history-save-form" onSubmit={(e) => void handleSaveVersion(e)}>
              <input
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="Version label (e.g. Sprint plan)"
                aria-label="Version label"
                maxLength={120}
              />
              <button type="submit" className="btn-secondary" disabled={saving || !label.trim()}>
                {saving ? 'Saving...' : 'Save Version'}
              </button>
            </form>
          ) : (
            <p className="meta-text">Read-only role: saving or restoring versions is disabled.</p>
          )}

          {error && (
            <p className="history-error" role="alert">
              {error}
            </p>
          )}
          {notice && (
            <p className="history-notice" role="status">
              {notice}
            </p>
          )}

          {loading ? (
            <p className="meta-text">Loading versions...</p>
          ) : namedSnapshots.length === 0 ? (
            <p className="meta-text">No named versions saved yet.</p>
          ) : (
            <ul className="history-list">
              {namedSnapshots.map((snap) => (
                <li key={snap.id} className="history-item">
                  <div className="history-item-title">{snap.label ?? 'Untitled version'}</div>
                  <div className="history-item-meta">
                    {snap.createdBy ?? 'Unknown'} · {new Date(snap.createdAt).toLocaleString()}
                  </div>

                  {canEdit &&
                    (confirmRestoreId === snap.id ? (
                      <div className="history-confirm">
                        <span>Save checkpoint &amp; restore?</span>
                        <div className="history-confirm-actions">
                          <button
                            type="button"
                            className="btn-secondary"
                            disabled={restoring}
                            onClick={() => void handleRestore(snap.id)}
                          >
                            {restoring ? 'Restoring...' : 'Confirm Restore'}
                          </button>
                          <button
                            type="button"
                            className="btn-secondary"
                            disabled={restoring}
                            onClick={() => setConfirmRestoreId(null)}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => setConfirmRestoreId(snap.id)}
                      >
                        Restore
                      </button>
                    ))}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </aside>
  );
}
