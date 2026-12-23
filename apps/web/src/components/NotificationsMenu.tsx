import { useCallback, useEffect, useState } from 'react';
import type { NotificationRecord } from '@mirro/shared';

interface NotificationsMenuProps {
  authToken: string;
  onNavigateToObject: (boardId: string, objectId: string | null) => void;
}

export function NotificationsMenu({ authToken, onNavigateToObject }: NotificationsMenuProps) {
  const [open, setOpen] = useState(false);
  const [notifications, setNotifications] = useState<NotificationRecord[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const fetchNotifications = useCallback(async () => {
    if (!authToken) {
      setNotifications([]);
      setUnreadCount(0);
      return;
    }
    try {
      const res = await fetch('/api/notifications', {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        notifications: NotificationRecord[];
        unreadCount: number;
      };
      setNotifications(data.notifications);
      setUnreadCount(data.unreadCount);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load notifications');
    }
  }, [authToken]);

  useEffect(() => {
    void fetchNotifications();
    if (!authToken) {
      return;
    }
    const timer = window.setInterval(() => {
      void fetchNotifications();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [authToken, fetchNotifications]);

  const handleMarkRead = async (id: string) => {
    if (!authToken) return;
    await fetch(`/api/notifications/${encodeURIComponent(id)}/read`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${authToken}` },
    });
    await fetchNotifications();
  };

  const handleMarkAllRead = async () => {
    if (!authToken) return;
    await fetch('/api/notifications/read-all', {
      method: 'POST',
      headers: { Authorization: `Bearer ${authToken}` },
    });
    await fetchNotifications();
  };

  if (!authToken) {
    return null;
  }

  return (
    <div className="notifications-wrapper">
      <button
        type="button"
        className="btn-secondary"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        data-testid="notifications-btn"
      >
        Alerts{unreadCount > 0 ? ` (${unreadCount})` : ''}
      </button>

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
          {error && <p className="history-error">{error}</p>}
          {notifications.length === 0 ? (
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
