import { useCallback, useEffect, useRef, useState } from 'react';
import type { NotificationRecord } from '@mirro/shared';

interface NotificationsMenuProps {
  authToken: string;
  onNavigateToObject: (boardId: string, objectId: string | null) => void;
}

export function NotificationsMenu({ authToken, onNavigateToObject }: NotificationsMenuProps) {
  const [open, setOpen] = useState(false);
  const [notifications, setNotifications] = useState<NotificationRecord[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeToast, setActiveToast] = useState<NotificationRecord | null>(null);

  const seenIdsRef = useRef<Set<string>>(new Set());
  const initializedRef = useRef<boolean>(false);
  const activeTokenRef = useRef<string>(authToken);

  const fetchNotifications = useCallback(
    async (isInitial = false) => {
      const tokenSnapshot = authToken;
      if (!tokenSnapshot) {
        setNotifications([]);
        setUnreadCount(0);
        setActiveToast(null);
        setError(null);
        return;
      }
      if (isInitial) {
        setLoading(true);
      }
      try {
        const res = await fetch('/api/notifications', {
          headers: { Authorization: `Bearer ${tokenSnapshot}` },
        });
        if (activeTokenRef.current !== tokenSnapshot) {
          return;
        }
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const data = (await res.json()) as {
          notifications: NotificationRecord[];
          unreadCount: number;
        };
        if (activeTokenRef.current !== tokenSnapshot) {
          return;
        }

        if (!initializedRef.current) {
          for (const n of data.notifications) {
            seenIdsRef.current.add(n.id);
          }
          initializedRef.current = true;
        } else {
          const newestUnread = data.notifications.find(
            (n) => n.readAt === null && !seenIdsRef.current.has(n.id),
          );
          for (const n of data.notifications) {
            seenIdsRef.current.add(n.id);
          }
          if (newestUnread) {
            setActiveToast(newestUnread);
          }
        }

        setNotifications(data.notifications);
        setUnreadCount(data.unreadCount);
        setError(null);
      } catch (err) {
        if (activeTokenRef.current === tokenSnapshot) {
          setError(err instanceof Error ? err.message : 'Failed to load notifications');
        }
      } finally {
        if (isInitial && activeTokenRef.current === tokenSnapshot) {
          setLoading(false);
        }
      }
    },
    [authToken],
  );

  useEffect(() => {
    activeTokenRef.current = authToken;
    seenIdsRef.current = new Set();
    initializedRef.current = false;
    setActiveToast(null);

    void fetchNotifications(true);
    if (!authToken) {
      return;
    }
    const timer = window.setInterval(() => {
      void fetchNotifications(false);
    }, 3500);
    return () => window.clearInterval(timer);
  }, [authToken, fetchNotifications]);

  const handleMarkRead = async (id: string) => {
    if (!authToken) return;
    setNotifications((prev) =>
      prev.map((n) => (n.id === id && n.readAt === null ? { ...n, readAt: Date.now() } : n)),
    );
    setUnreadCount((prev) => {
      const target = notifications.find((n) => n.id === id);
      return target && target.readAt === null ? Math.max(0, prev - 1) : prev;
    });
    if (activeToast?.id === id) {
      setActiveToast(null);
    }

    try {
      const res = await fetch(`/api/notifications/${encodeURIComponent(id)}/read`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
    } catch {
      await fetchNotifications(false);
    }
  };

  const handleMarkAllRead = async () => {
    if (!authToken) return;
    setNotifications((prev) =>
      prev.map((n) => (n.readAt === null ? { ...n, readAt: Date.now() } : n)),
    );
    setUnreadCount(0);
    setActiveToast(null);
    try {
      const res = await fetch('/api/notifications/read-all', {
        method: 'POST',
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
    } catch {
      await fetchNotifications(false);
    }
  };

  if (!authToken) {
    return null;
  }

  return (
    <div className="notifications-wrapper">
      <button
        type="button"
        className={`btn-secondary ${unreadCount > 0 ? 'btn-alerts-unread' : ''}`}
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        data-testid="notifications-btn"
      >
        Alerts{unreadCount > 0 ? ` (${unreadCount})` : ''}
      </button>

      {activeToast && (
        <div
          className="notification-toast"
          role="status"
          aria-live="polite"
          data-testid="notification-toast"
        >
          <div className="notification-toast-title">
            {activeToast.payload.authorName} mentioned you
          </div>
          <div className="notification-toast-body">{activeToast.payload.preview}</div>
          <div className="history-confirm-actions">
            <button
              type="button"
              className="btn-primary btn-xs"
              onClick={() => {
                const target = activeToast;
                void handleMarkRead(target.id);
                onNavigateToObject(target.boardId, target.objectId);
                setActiveToast(null);
              }}
            >
              Open thread
            </button>
            <button
              type="button"
              className="btn-secondary btn-xs"
              onClick={() => setActiveToast(null)}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {open && (
        <div className="notifications-dropdown" role="dialog" aria-label="Notifications">
          <div className="history-header">
            <strong>Notifications</strong>
            {unreadCount > 0 && (
              <button
                type="button"
                className="btn-secondary"
                onClick={() => void handleMarkAllRead()}
              >
                Mark all read
              </button>
            )}
          </div>
          {error && (
            <div className="inline-alert" role="alert">
              <span>{error}</span>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => void fetchNotifications(true)}
              >
                Retry
              </button>
            </div>
          )}
          {loading ? (
            <p className="meta-text">Loading notifications...</p>
          ) : notifications.length === 0 ? (
            <p className="meta-text">No notifications yet.</p>
          ) : (
            <ul className="history-list">
              {notifications.map((n) => (
                <li
                  key={n.id}
                  className={n.readAt === null ? 'history-item notif-unread' : 'history-item'}
                >
                  <div className="history-item-title">{n.payload.authorName} mentioned you</div>
                  <div className="comment-body">{n.payload.preview}</div>
                  <div className="history-item-meta">
                    {new Date(n.createdAt).toLocaleTimeString()}
                  </div>
                  <div className="history-confirm-actions">
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => {
                        void handleMarkRead(n.id);
                        onNavigateToObject(n.boardId, n.objectId);
                        setOpen(false);
                      }}
                    >
                      View
                    </button>
                    {n.readAt === null && (
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => void handleMarkRead(n.id)}
                      >
                        Mark read
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
