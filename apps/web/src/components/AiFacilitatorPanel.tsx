import { useEffect, useState } from 'react';
import * as Y from 'yjs';
import {
  LOCAL_EDIT_ORIGIN,
  applyAiProposalToDoc,
  canPerformBoardAction,
  type AiClusterOutput,
  type AiDiagramOutput,
  type AiJobRecord,
  type AiJobType,
  type AiProposalInput,
  type AiSummaryOutput,
  type BoardRole,
  type CanvasObject,
} from '@mirro/shared';
import type { MirroBoardProvider } from '../lib/board-provider';

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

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

    const proposal: AiProposalInput =
      job.type === 'cluster'
        ? { type: 'cluster', result: job.resultPayload as AiClusterOutput }
        : job.type === 'diagram'
          ? { type: 'diagram', result: job.resultPayload as AiDiagramOutput }
          : { type: 'summary', result: job.resultPayload as AiSummaryOutput };

    let renewTimer: number | null = null;
    try {
      const prepRes = await fetch(
        `/api/boards/${encodeURIComponent(boardId)}/ai/jobs/${encodeURIComponent(job.id)}/apply`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${authToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ phase: 'prepare', force }),
        },
      );
      const prepData = (await prepRes.json()) as {
        ok?: boolean;
        error?: string;
        stale?: boolean;
        alreadyApplied?: boolean;
        alreadyConfirmed?: boolean;
        acceptedUpdateBase64?: string;
        claimId?: string;
        fencingToken?: number;
        baseY?: number;
      };
      if (prepRes.status === 409 && prepData.stale) {
        setStaleWarning(true);
        setError('Board changed since this preview was generated.');
        return;
      }
      if (!prepRes.ok) {
        throw new Error(prepData.error ?? `Apply prepare failed (HTTP ${prepRes.status})`);
      }

      if ((prepData.alreadyApplied || prepData.alreadyConfirmed) && prepData.acceptedUpdateBase64) {
        provider.applyAcceptedAiUpdate(base64ToBytes(prepData.acceptedUpdateBase64));
        setStaleWarning(false);
        setJob({ ...job, appliedAt: Date.now() });
        setNotice('Applied to canvas as editable Yjs objects (Ctrl+Z to undo).');
        return;
      }

      const claimId = prepData.claimId;
      const fencingToken = prepData.fencingToken;
      if (!claimId || typeof fencingToken !== 'number') {
        throw new Error('Server did not issue a valid application claim.');
      }

      renewTimer = window.setInterval(() => {
        void fetch(
          `/api/boards/${encodeURIComponent(boardId)}/ai/jobs/${encodeURIComponent(job.id)}/apply`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${authToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ phase: 'renew', claimId, fencingToken }),
          },
        ).catch(() => {});
      }, 5000);

      const tempDoc = new Y.Doc();
      let stagedUpdateBase64 = '';
      try {
        Y.applyUpdate(tempDoc, Y.encodeStateAsUpdate(provider.doc));
        const baseSv = Y.encodeStateVector(tempDoc);
        applyAiProposalToDoc(tempDoc, proposal, LOCAL_EDIT_ORIGIN, {
          jobId: job.id,
          fencingToken,
          baseY: prepData.baseY,
        });
        stagedUpdateBase64 = bytesToBase64(Y.encodeStateAsUpdate(tempDoc, baseSv));
      } finally {
        tempDoc.destroy();
      }

      const commitRes = await fetch(
        `/api/boards/${encodeURIComponent(boardId)}/ai/jobs/${encodeURIComponent(job.id)}/commit`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${authToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            claimId,
            fencingToken,
            updateBase64: stagedUpdateBase64,
            force,
            originWsConnectionId: provider.getWsConnectionId() ?? undefined,
          }),
        },
      );
      const commitData = (await commitRes.json()) as {
        ok?: boolean;
        error?: string;
        stale?: boolean;
        acceptedUpdateBase64?: string;
      };
      if (commitRes.status === 409 && commitData.stale) {
        setStaleWarning(true);
        setError('Board changed since this preview was generated.');
        return;
      }
      if (!commitRes.ok || !commitData.acceptedUpdateBase64) {
        throw new Error(commitData.error ?? `Fenced commit failed (HTTP ${commitRes.status})`);
      }

      provider.applyAcceptedAiUpdate(base64ToBytes(commitData.acceptedUpdateBase64));

      const confirmRes = await fetch(
        `/api/boards/${encodeURIComponent(boardId)}/ai/jobs/${encodeURIComponent(job.id)}/apply`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${authToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ phase: 'confirm', claimId, fencingToken }),
        },
      );
      if (!confirmRes.ok) {
        const confirmData = (await confirmRes.json().catch(() => ({}))) as { error?: string };
        throw new Error(confirmData.error ?? `Apply confirm failed (HTTP ${confirmRes.status})`);
      }

      setStaleWarning(false);
      setJob({ ...job, appliedAt: Date.now() });
      setNotice('Applied to canvas as editable Yjs objects (Ctrl+Z to undo).');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to apply AI result');
    } finally {
      if (renewTimer !== null) {
        window.clearInterval(renewTimer);
      }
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
