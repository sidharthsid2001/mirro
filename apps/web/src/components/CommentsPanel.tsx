import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  canPerformBoardAction,
  type BoardMemberInfo,
  type BoardRole,
  type CommentRecord,
} from '@mirro/shared';

interface CommentsPanelProps {
  boardId: string;
  authToken: string;
  role: BoardRole;
  selectedObjectId: string | null;
  onCommentsChanged?: () => void;
  onClose: () => void;
}

export function CommentsPanel({
  boardId,
  authToken,
  role,
  selectedObjectId,
  onCommentsChanged,
  onClose,
}: CommentsPanelProps) {
  const [comments, setComments] = useState<CommentRecord[]>([]);
  const [members, setMembers] = useState<BoardMemberInfo[]>([]);
  const [body, setBody] = useState('');
  const [mentionId, setMentionId] = useState('');
  const [replyToId, setReplyToId] = useState<string | null>(null);
  const [replyBody, setReplyBody] = useState('');
  const [replyMentionId, setReplyMentionId] = useState('');
  const [loading, setLoading] = useState(false);
  const [posting, setPosting] = useState(false);
  const [replying, setReplying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canComment = canPerformBoardAction(role, 'comment');

  const memberNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of members) {
      map.set(m.id, m.displayName);
    }
    return map;
  }, [members]);

  const fetchComments = useCallback(async () => {
    if (!authToken || !selectedObjectId) {
      setComments([]);
      return;
    }
    try {
      const res = await fetch(
        `/api/boards/${encodeURIComponent(boardId)}/objects/${encodeURIComponent(selectedObjectId)}/comments`,
        { headers: { Authorization: `Bearer ${authToken}` } },
      );
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as { comments: CommentRecord[] };
      setComments(data.comments);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load comments');
    }
  }, [authToken, boardId, selectedObjectId]);

  useEffect(() => {
    if (!authToken) {
      return;
    }
    void fetch(`/api/boards/${encodeURIComponent(boardId)}/members`, {
      headers: { Authorization: `Bearer ${authToken}` },
    })
      .then((r) => (r.ok ? r.json() : { members: [] }))
      .then((d) => setMembers((d as { members: BoardMemberInfo[] }).members ?? []))
      .catch(() => setMembers([]));
  }, [authToken, boardId]);

  useEffect(() => {
    setLoading(true);
    void fetchComments().finally(() => setLoading(false));
    if (!authToken || !selectedObjectId) {
      return;
    }
    const timer = window.setInterval(() => {
      void fetchComments();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [authToken, selectedObjectId, fetchComments]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedObjectId || !body.trim() || !canComment || posting) {
      return;
    }
    setPosting(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/boards/${encodeURIComponent(boardId)}/objects/${encodeURIComponent(selectedObjectId)}/comments`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${authToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            body: body.trim(),
            mentionUserIds: mentionId ? [mentionId] : [],
          }),
        },
      );
      if (!res.ok) {
        throw new Error(`Failed to post comment (HTTP ${res.status})`);
      }
      setBody('');
      setMentionId('');
      await fetchComments();
      onCommentsChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to post comment');
    } finally {
      setPosting(false);
    }
  };

  const handleReplySubmit = async (e: React.FormEvent, parentId: string) => {
    e.preventDefault();
    if (!replyBody.trim() || !canComment || replying) {
      return;
    }
    setReplying(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/boards/${encodeURIComponent(boardId)}/comments/${encodeURIComponent(parentId)}/replies`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${authToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            body: replyBody.trim(),
            mentionUserIds: replyMentionId ? [replyMentionId] : [],
          }),
        },
      );
      if (!res.ok) {
        throw new Error(`Failed to reply (HTTP ${res.status})`);
      }
      setReplyBody('');
      setReplyMentionId('');
      setReplyToId(null);
      await fetchComments();
      onCommentsChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to post reply');
    } finally {
      setReplying(false);
    }
  };

  const topLevel = comments.filter((c) => c.parentId === null);
  const repliesByParent = new Map<string, CommentRecord[]>();
  for (const c of comments) {
    if (c.parentId) {
      const arr = repliesByParent.get(c.parentId) ?? [];
      arr.push(c);
      repliesByParent.set(c.parentId, arr);
    }
  }

  return (
    <aside className="history-panel" aria-label="Object comments" data-testid="comments-panel">
      <div className="history-header">
        <h2>Comments</h2>
        <button type="button" className="btn-secondary" onClick={onClose}>
          Close
        </button>
      </div>

      {!authToken ? (
        <p className="meta-text">Enter a bearer token in the top bar to view and post comments.</p>
      ) : !selectedObjectId ? (
        <p className="meta-text">
          Select an object on the canvas or click a comment badge to view its thread.
        </p>
      ) : (
        <>
          <div className="meta-text">
            Object: {selectedObjectId.slice(0, 8)}... ({comments.length} total)
          </div>
          {canComment ? (
            <form className="comment-form" onSubmit={(e) => void handleSubmit(e)}>
              <textarea
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder="Write a comment..."
                aria-label="Comment body"
                rows={2}
                maxLength={2000}
                disabled={posting}
              />
              <div className="comment-form-row">
                <select
                  value={mentionId}
                  onChange={(e) => setMentionId(e.target.value)}
                  aria-label="Mention board member"
                  disabled={posting}
                >
                  <option value="">@ Mention member (optional)</option>
                  {members.map((m) => (
                    <option key={m.id} value={m.id}>
                      @{m.displayName} ({m.role})
                    </option>
                  ))}
                </select>
                <button type="submit" className="btn-secondary" disabled={posting || !body.trim()}>
                  {posting ? 'Posting...' : 'Post'}
                </button>
              </div>
            </form>
          ) : (
            <p className="meta-text" data-testid="viewer-comment-disabled">
              Viewer role: commenting is disabled.
            </p>
          )}

          {error && (
            <p className="history-error" role="alert">
              {error}
            </p>
          )}

          {loading ? (
            <p className="meta-text">Loading comments...</p>
          ) : topLevel.length === 0 ? (
            <p className="meta-text">No comments on this object yet.</p>
          ) : (
            <ul className="history-list">
              {topLevel.map((comment) => {
                const replies = repliesByParent.get(comment.id) ?? [];
                const mentionLabels = comment.mentionUserIds.map(
                  (id) => `@${memberNameById.get(id) ?? id.slice(0, 6)}`,
                );
                return (
                  <li key={comment.id} className="history-item">
                    <div className="history-item-title">{comment.authorName}</div>
                    <div className="comment-body">{comment.body}</div>
                    <div className="history-item-meta">
                      {new Date(comment.createdAt).toLocaleTimeString()}
                      {mentionLabels.length > 0 && ` · ${mentionLabels.join(', ')}`}
                    </div>
                    {canComment && (
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => {
                          setReplyToId((prev) => (prev === comment.id ? null : comment.id));
                          setReplyMentionId('');
                        }}
                      >
                        Reply
                      </button>
                    )}

                    {replies.length > 0 && (
                      <ul className="reply-list">
                        {replies.map((rep) => {
                          const repMentions = rep.mentionUserIds.map(
                            (id) => `@${memberNameById.get(id) ?? id.slice(0, 6)}`,
                          );
                          return (
                            <li key={rep.id} className="reply-item">
                              <div>
                                <strong>{rep.authorName}:</strong> {rep.body}
                              </div>
                              <div className="history-item-meta">
                                {new Date(rep.createdAt).toLocaleTimeString()}
                                {repMentions.length > 0 && ` · ${repMentions.join(', ')}`}
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    )}

                    {replyToId === comment.id && (
                      <form
                        className="comment-form"
                        onSubmit={(e) => void handleReplySubmit(e, comment.id)}
                      >
                        <input
                          value={replyBody}
                          onChange={(e) => setReplyBody(e.target.value)}
                          placeholder="Write a reply..."
                          aria-label="Reply body"
                          disabled={replying}
                        />
                        <div className="comment-form-row">
                          <select
                            value={replyMentionId}
                            onChange={(e) => setReplyMentionId(e.target.value)}
                            aria-label="Mention member in reply"
                            disabled={replying}
                          >
                            <option value="">@ Mention (optional)</option>
                            {members.map((m) => (
                              <option key={m.id} value={m.id}>
                                @{m.displayName} ({m.role})
                              </option>
                            ))}
                          </select>
                          <button
                            type="submit"
                            className="btn-secondary"
                            disabled={replying || !replyBody.trim()}
                          >
                            {replying ? 'Sending...' : 'Send Reply'}
                          </button>
                        </div>
                      </form>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </aside>
  );
}
