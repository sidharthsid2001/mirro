import { useEffect, useState } from 'react';
import {
  LOCAL_EDIT_ORIGIN,
  applyAiProposalToDoc,
  canPerformBoardAction,
  type AiClusterOutput,
  type AiDiagramOutput,
  type AiJobRecord,
  type AiJobType,
  type AiSummaryOutput,
  type BoardRole,
  type CanvasObject,
} from '@mirro/shared';
import type { MirroBoardProvider } from '../lib/board-provider';

interface AiFacilitatorPanelProps {
  boardId: string;
  authToken: string;
  role: BoardRole;
  provider: MirroBoardProvider | null;
  objects: CanvasObject[];
  selectedIds: string[];
  onClose: () => void;
}

export function AiFacilitatorPanel({
  boardId,
  authToken,
  role,
  provider,
  objects,
  selectedIds,
  onClose,
}: AiFacilitatorPanelProps) {
  const [prompt, setPrompt] = useState('');
  const [job, setJob] = useState<AiJobRecord | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [applying, setApplying] = useState(false);
  const [staleWarning, setStaleWarning] = useState(false);

  const canEdit = canPerformBoardAction(role, 'edit');
  const selectedStickies = objects.filter((o) => o.type === 'sticky' && selectedIds.includes(o.id));

  useEffect(() => {
    if (!job || !authToken || (job.status !== 'queued' && job.status !== 'processing')) {
      return;
    }
    const timer = window.setInterval(() => {
      void fetch(
        `/api/boards/${encodeURIComponent(boardId)}/ai/jobs/${encodeURIComponent(job.id)}`,
        {
          headers: { Authorization: `Bearer ${authToken}` },
        },
      )
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          const next = (data as { job?: AiJobRecord } | null)?.job;
          if (next) {
            setJob(next);
            if (next.status === 'failed') {
              setError(next.errorMessage ?? 'AI job failed');
            }
          }
        })
        .catch(() => undefined);
    }, 300);

    return () => window.clearInterval(timer);
  }, [authToken, boardId, job]);

  const startJob = async (
    payload:
      | { type: 'cluster'; objectIds: string[] }
      | { type: 'diagram'; prompt: string }
      | { type: 'summary' },
  ) => {
    if (!authToken || !canEdit) {
      return;
    }
    setSubmitting(true);
    setError(null);
    setNotice(null);
    setStaleWarning(false);
    try {
      const res = await fetch(`/api/boards/${encodeURIComponent(boardId)}/ai/jobs`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${authToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as { job?: AiJobRecord; error?: string };
      if (!res.ok || !data.job) {
        throw new Error(data.error ?? `Failed to start AI job (HTTP ${res.status})`);
      }
      setJob(data.job);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start AI job');
    } finally {
      setSubmitting(false);
    }
  };

  const handleApply = async (force = false) => {
    if (!job || !job.resultPayload || !provider || !authToken || !canEdit) {
      return;
    }
    setApplying(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/boards/${encodeURIComponent(boardId)}/ai/jobs/${encodeURIComponent(job.id)}/apply`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${authToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ force }),
        },
      );
      const data = (await res.json()) as { ok?: boolean; error?: string; stale?: boolean };
      if (res.status === 409 && data.stale) {
        setStaleWarning(true);
        setError('Board changed since this preview was generated.');
        return;
      }
      if (!res.ok) {
        throw new Error(data.error ?? `Apply failed (HTTP ${res.status})`);
      }

      provider.stopCapturing();
      if (job.type === 'cluster') {
        applyAiProposalToDoc(
          provider.doc,
          { type: 'cluster', result: job.resultPayload as AiClusterOutput },
          LOCAL_EDIT_ORIGIN,
        );
      } else if (job.type === 'diagram') {
        applyAiProposalToDoc(
          provider.doc,
          { type: 'diagram', result: job.resultPayload as AiDiagramOutput },
          LOCAL_EDIT_ORIGIN,
        );
      } else {
        applyAiProposalToDoc(
          provider.doc,
          { type: 'summary', result: job.resultPayload as AiSummaryOutput },
          LOCAL_EDIT_ORIGIN,
        );
      }
      provider.stopCapturing();

      setStaleWarning(false);
      setJob({ ...job, appliedAt: Date.now() });
      setNotice('Applied to canvas as editable Yjs objects (Ctrl+Z to undo).');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to apply AI result');
    } finally {
      setApplying(false);
    }
  };

  const renderPreview = (currentJob: AiJobRecord) => {
    if (!currentJob.resultPayload) return null;
    if (currentJob.type === 'cluster') {
      const data = currentJob.resultPayload as AiClusterOutput;
      return (
        <div className="ai-preview">
          <strong>Proposed Clusters ({data.clusters.length})</strong>
          <ul>
            {data.clusters.map((c) => (
              <li key={c.title}>
                {c.title} ({c.noteIds.length} notes)
              </li>
            ))}
          </ul>
        </div>
      );
    }
    if (currentJob.type === 'diagram') {
      const data = currentJob.resultPayload as AiDiagramOutput;
      return (
        <div className="ai-preview">
          <strong>
            Proposed Diagram ({data.nodes.length} nodes, {data.edges.length} edges)
          </strong>
          <ul>
            {data.nodes.map((n) => (
              <li key={n.key}>
                [{n.type}] {n.label}
              </li>
            ))}
          </ul>
        </div>
      );
    }
    const data = currentJob.resultPayload as AiSummaryOutput;
    return (
      <div className="ai-preview">
        <strong>Board Summary</strong>
        <p>{data.summary}</p>
        {data.actionItems.length > 0 && (
          <ul>
            {data.actionItems.map((a, idx) => (
              <li key={idx}>
                {a.text}
                {a.owner ? ` (@${a.owner})` : ''}
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  };

  const jobTypeLabel = (t: AiJobType) =>
    t === 'cluster' ? 'Clustering' : t === 'diagram' ? 'Diagram' : 'Summary';

  return (
    <aside className="history-panel" aria-label="AI Facilitator">
      <div className="history-header">
        <h2>AI Facilitator</h2>
        <button type="button" className="btn-secondary" onClick={onClose}>
          Close
        </button>
      </div>

      {!authToken ? (
        <p className="meta-text">Enter a bearer token in the top bar to use the AI facilitator.</p>
      ) : !canEdit ? (
        <p className="meta-text">Read-only role: AI canvas generation is disabled.</p>
      ) : (
        <>
          <div className="ai-section">
            <button
              type="button"
              className="btn-secondary"
              disabled={submitting || selectedStickies.length < 2}
              onClick={() =>
                void startJob({
                  type: 'cluster',
                  objectIds: selectedStickies.map((s) => s.id),
                })
              }
            >
              Cluster Selected Stickies ({selectedStickies.length})
            </button>
            {selectedStickies.length < 2 && (
              <span className="history-item-meta">Select 2+ sticky notes (Shift-click)</span>
            )}
          </div>

          <form
            className="comment-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (prompt.trim().length >= 3) {
                void startJob({ type: 'diagram', prompt: prompt.trim() });
              }
            }}
          >
            <input
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="Diagram prompt (e.g. URL shortener)"
              aria-label="Diagram prompt"
              maxLength={500}
            />
            <button
              type="submit"
              className="btn-secondary"
              disabled={submitting || prompt.trim().length < 3}
            >
              Generate Diagram
            </button>
          </form>

          <button
            type="button"
            className="btn-secondary"
            disabled={submitting || objects.length === 0}
            onClick={() => void startJob({ type: 'summary' })}
          >
            Summarize Board &amp; Action Items
          </button>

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

          {job && (
            <div className="history-item" data-testid="ai-job-card">
              <div className="history-item-title">
                {jobTypeLabel(job.type)} · {job.status} ({job.progress}%)
              </div>
              <div className="history-item-meta">
                Provider: {job.providerMode === 'stub' ? 'Local Stub' : job.modelName}
              </div>

              {job.status === 'completed' && renderPreview(job)}

              {job.status === 'completed' && job.appliedAt === null && (
                <div className="history-confirm-actions">
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={applying}
                    onClick={() => void handleApply(staleWarning)}
                  >
                    {applying ? 'Applying...' : staleWarning ? 'Apply Anyway' : 'Apply to Canvas'}
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => {
                      setJob(null);
                      setStaleWarning(false);
                    }}
                  >
                    Cancel
                  </button>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </aside>
  );
}
