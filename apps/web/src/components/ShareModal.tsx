import { useCallback, useEffect, useState } from 'react';
import { canPerformBoardAction, type BoardMemberInfo, type BoardRole } from '@mirro/shared';
import {
  buildShareUrl,
  createBoardShareLink,
  fetchBoardMembers,
  revokeBoardShareLink,
  type CreatedShareLink,
} from '../lib/workspace-api';

interface ShareModalProps {
  open: boolean;
  onClose: () => void;
  boardId: string;
  boardTitle: string;
  authToken: string;
  role: BoardRole | null;
  currentUserId: string | null;
  onRedeemShare: (shareInput: string) => Promise<void>;
}

const EXPIRY_OPTIONS = [
  { label: 'No expiration', value: '' },
  { label: '1 hour', value: '3600' },
  { label: '24 hours', value: '86400' },
  { label: '7 days', value: '604800' },
];

export function ShareModal({
  open,
  onClose,
  boardId,
  boardTitle,
  authToken,
  role,
  currentUserId,
  onRedeemShare,
}: ShareModalProps) {
  const [members, setMembers] = useState<BoardMemberInfo[]>([]);
  const [membersLoading, setMembersLoading] = useState(false);
  const [membersError, setMembersError] = useState<string | null>(null);

  const [shareRole, setShareRole] = useState<'viewer' | 'commenter' | 'editor'>('viewer');
  const [expirySeconds, setExpirySeconds] = useState('');
  const [creatingShare, setCreatingShare] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  const [sessionShares, setSessionShares] = useState<CreatedShareLink[]>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const [redeemInput, setRedeemInput] = useState('');
  const [redeeming, setRedeeming] = useState(false);
  const [redeemError, setRedeemError] = useState<string | null>(null);

  const canManageShares = role !== null && canPerformBoardAction(role, 'manage');

  const loadMembers = useCallback(async () => {
    if (!authToken || !boardId) {
      return;
    }
    setMembersLoading(true);
    setMembersError(null);
    try {
      const list = await fetchBoardMembers(authToken, boardId);
      setMembers(list);
    } catch (err) {
      setMembersError(err instanceof Error ? err.message : 'Unable to load members');
    } finally {
      setMembersLoading(false);
    }
  }, [authToken, boardId]);

  useEffect(() => {
    if (open) {
      void loadMembers();
    }
  }, [open, loadMembers]);

  useEffect(() => {
    setSessionShares([]);
    setShareError(null);
    setCopiedId(null);
  }, [boardId]);

  if (!open) {
    return null;
  }

  const handleCreateShare = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManageShares || !authToken) {
      return;
    }
    setCreatingShare(true);
    setShareError(null);
    try {
      const parsedExpiry = expirySeconds ? Number(expirySeconds) : undefined;
      const created = await createBoardShareLink(authToken, boardId, shareRole, parsedExpiry);
      setSessionShares((prev) => [created, ...prev]);
    } catch (err) {
      setShareError(err instanceof Error ? err.message : 'Unable to create share link');
    } finally {
      setCreatingShare(false);
    }
  };

  const handleCopyShareUrl = async (share: CreatedShareLink) => {
    const shareUrl = buildShareUrl(window.location.href, share.token);
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopiedId(share.id);
      window.setTimeout(() => {
        setCopiedId((prev) => (prev === share.id ? null : prev));
      }, 2000);
    } catch {
      setShareError('Clipboard copy failed. Copy the link directly from the field.');
    }
  };

  const handleRevokeShare = async (shareId: string) => {
    if (!canManageShares || !authToken) {
      return;
    }
    setRevokingId(shareId);
    setShareError(null);
    try {
      await revokeBoardShareLink(authToken, boardId, shareId);
      setSessionShares((prev) => prev.filter((item) => item.id !== shareId));
    } catch (err) {
      setShareError(err instanceof Error ? err.message : 'Unable to revoke share link');
    } finally {
      setRevokingId(null);
    }
  };

  const handleRedeemSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = redeemInput.trim();
    if (!trimmed) {
      setRedeemError('Paste a share link or token.');
      return;
    }
    setRedeeming(true);
    setRedeemError(null);
    try {
      await onRedeemShare(trimmed);
      setRedeemInput('');
      onClose();
    } catch (err) {
      setRedeemError(err instanceof Error ? err.message : 'Unable to redeem share link');
    } finally {
      setRedeeming(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="share-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Share and board members"
        data-testid="share-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="panel-header">
          <div>
            <h2>Share &ldquo;{boardTitle}&rdquo;</h2>
            <p className="meta-text">
              Your role: <strong>{role ?? 'Authorizing...'}</strong>
            </p>
          </div>
          <button
            type="button"
            className="btn-secondary"
            onClick={onClose}
            aria-label="Close share dialog"
          >
            Close
          </button>
        </div>

        <div className="modal-body">
          <section className="drawer-section" aria-labelledby="share-links-heading">
            <h3 id="share-links-heading">Share Links</h3>

            {!authToken && (
              <p className="meta-text">Sign in as a board owner to create share links.</p>
            )}

            {authToken && !canManageShares && (
              <p className="permission-note" role="status" data-testid="share-permission-note">
                Only board owners can create or revoke share links. Your current role is{' '}
                <strong>{role ?? 'pending'}</strong>.
              </p>
            )}

            {authToken && canManageShares && (
              <form className="share-create-form" onSubmit={(e) => void handleCreateShare(e)}>
                <div className="share-controls-row">
                  <label className="field-group">
                    <span>Access role</span>
                    <select
                      aria-label="Share access role"
                      value={shareRole}
                      onChange={(e) =>
                        setShareRole(e.target.value as 'viewer' | 'commenter' | 'editor')
                      }
                      disabled={creatingShare}
                    >
                      <option value="viewer">Viewer (read-only)</option>
                      <option value="commenter">Commenter (read + comment)</option>
                      <option value="editor">Editor (full canvas edit)</option>
                    </select>
                  </label>

                  <label className="field-group">
                    <span>Expiration</span>
                    <select
                      aria-label="Share expiration"
                      value={expirySeconds}
                      onChange={(e) => setExpirySeconds(e.target.value)}
                      disabled={creatingShare}
                    >
                      {EXPIRY_OPTIONS.map((opt) => (
                        <option key={opt.label} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                <button type="submit" className="btn-primary" disabled={creatingShare}>
                  {creatingShare ? 'Generating...' : 'Create share link'}
                </button>
              </form>
            )}

            {shareError && (
              <p className="history-error" role="alert">
                {shareError}
              </p>
            )}

            {sessionShares.length > 0 && (
              <ul className="share-link-list" data-testid="share-link-list">
                {sessionShares.map((share) => {
                  const shareUrl = buildShareUrl(window.location.href, share.token);
                  return (
                    <li key={share.id} className="share-link-card">
                      <div className="share-link-meta">
                        <span className="role-badge">{share.role}</span>
                        <span className="meta-text">
                          {share.expiresAt
                            ? `Expires ${new Date(share.expiresAt).toLocaleString()}`
                            : 'No expiration'}
                        </span>
                      </div>
                      <div className="share-link-actions">
                        <input
                          type="text"
                          readOnly
                          value={shareUrl}
                          aria-label={`${share.role} share URL`}
                          onFocus={(e) => e.currentTarget.select()}
                        />
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => void handleCopyShareUrl(share)}
                        >
                          {copiedId === share.id ? 'Copied' : 'Copy'}
                        </button>
                        <button
                          type="button"
                          className="btn-danger-outline"
                          onClick={() => void handleRevokeShare(share.id)}
                          disabled={revokingId === share.id}
                        >
                          {revokingId === share.id ? 'Revoking...' : 'Revoke'}
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            {canManageShares && sessionShares.length === 0 && (
              <p className="meta-text">
                Generated links appear here for copying or revoking during this session.
              </p>
            )}
          </section>

          <section className="drawer-section" aria-labelledby="members-heading">
            <div className="section-heading-row">
              <h3 id="members-heading">Board Members</h3>
              <button
                type="button"
                className="btn-link"
                onClick={() => void loadMembers()}
                disabled={membersLoading || !authToken}
              >
                Refresh
              </button>
            </div>

            {membersLoading && (
              <p className="meta-text" role="status">
                Loading members...
              </p>
            )}

            {membersError && (
              <div className="inline-alert" role="alert">
                <span>{membersError}</span>
                <button type="button" className="btn-secondary" onClick={() => void loadMembers()}>
                  Retry
                </button>
              </div>
            )}

            {!membersLoading && !membersError && members.length === 0 && (
              <p className="meta-text">No members found.</p>
            )}

            {members.length > 0 && (
              <ul className="member-list" data-testid="board-members-list">
                {members.map((member) => {
                  const isYou = currentUserId !== null && member.id === currentUserId;
                  return (
                    <li key={member.id} className="member-row">
                      <span className="member-name">
                        {member.displayName}
                        {isYou ? ' (you)' : ''}
                      </span>
                      <span className="role-badge">{member.role}</span>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="drawer-section" aria-labelledby="modal-redeem-heading">
            <h3 id="modal-redeem-heading">Redeem a Share Link</h3>
            <form className="inline-form" onSubmit={(e) => void handleRedeemSubmit(e)}>
              <label htmlFor="modal-share-input" className="sr-only">
                Share URL or token
              </label>
              <input
                id="modal-share-input"
                value={redeemInput}
                onChange={(e) => setRedeemInput(e.target.value)}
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
        </div>
      </div>
    </div>
  );
}
