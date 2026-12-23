import { useCallback, useEffect, useState } from 'react';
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
  onClose: () => void;
}

export function CommentsPanel({
  boardId,
  authToken,
  role,
  selectedObjectId,
  onClose,
}: CommentsPanelProps) {
  const [comments, setComments] = useState<CommentRecord[]>([]);
  const [members, setMembers] = useState<BoardMemberInfo[]>([]);
  const [body, setBody] = useState('');
  const [mentionId, setMentionId] = useState('');
  const [replyToId, setReplyToId] = useState<string | null>(null);
  const [replyBody, setReplyBody] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canComment = canPerformBoardAction(role, 'comment');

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
    if (!selectedObjectId || !body.trim() || !canComment) {
      return;
    }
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
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to post comment');
    }
  };

  const handleReplySubmit = async (e: React.FormEvent, parentId: string) => {
    e.preventDefault();
    if (!replyBody.trim() || !canComment) {
      return;
    }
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
          body: JSON.stringify({ body: replyBody.trim() }),
        },
      );
      if (!res.ok) {
        throw new Error(`Failed to reply (HTTP ${res.status})`);
      }
      setReplyBody('');
      setReplyToId(null);
      await fetchComments();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to post reply');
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
    <aside className="history-panel" aria-label="Object comments">
      <div className="history-header">
        <h2>Comments</h2>
        <button type="button" className="btn-secondary" onClick={onClose}>
          Close
        </button>
      </div>

      {!authToken ? (
        <p className="meta-text">Enter a bearer token in the top bar to view and post comments.</p>
      ) : !selectedObjectId ? (
        <p className="meta-text">Select an object on the canvas to view or add comments.</p>
      ) : (
        <>
          <div className="meta-text">Object: {selectedObjectId.slice(0, 8)}...</div>
          {canComment ? (
            <form className="comment-form" onSubmit={(e) => void handleSubmit(e)}>
              <textarea
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder="Write a comment..."
                aria-label="Comment body"
                rows={2}
                maxLength={2000}
              />
              <div className="comment-form-row">
                <select
                  value={mentionId}
                  onChange={(e) => setMentionId(e.target.value)}
                  aria-label="Mention board member"
                >
                  <option value="">@ Mention member (optional)</option>
                  {members.map((m) => (
                    <option key={m.id} value={m.id}>
                      @{m.displayName} ({m.role})
                    </option>
                  ))}
                </select>
                <button type="submit" className="btn-secondary" disabled={!body.trim()}>
                  Post
                </button>
              </div>
            </form>
          ) : (
            <p className="meta-text">Viewer role: commenting is disabled.</p>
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
                return (
                  <li key={comment.id} className="history-item">
                    <div className="history-item-title">{comment.authorName}</div>
                    <div className="comment-body">{comment.body}</div>
                    <div className="history-item-meta">
                      {new Date(comment.createdAt).toLocaleTimeString()}
                      {comment.mentionUserIds.length > 0 &&
                        ` · ${comment.mentionUserIds.length} mention(s)`}
                    </div>
                    {canComment && (
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() =>
                          setReplyToId((prev) => (prev === comment.id ? null : comment.id))
                        }
                      >
                        Reply
                      </button>
                    )}

                    {replies.length > 0 && (
                      <ul className="reply-list">
                        {replies.map((rep) => (
                          <li key={rep.id} className="reply-item">
                            <strong>{rep.authorName}:</strong> {rep.body}
                          </li>
                        ))}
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
                        />
                        <button
                          type="submit"
                          className="btn-secondary"
                          disabled={!replyBody.trim()}
                        >
                          Send Reply
                        </button>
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
