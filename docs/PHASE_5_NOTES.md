# Phase 5 Notes — Comments, Mentions & Notifications

## Implementation Summary

- **D1 Schema (`apps/worker/migrations/0002_comments_notifications.sql`):**
  - `comments`: `id`, `board_id`, `object_id`, `author_id`, `parent_id`, `body`, `created_at`, `updated_at`, `deleted_at`.
  - `comment_mentions`: `id`, `comment_id`, `mentioned_user_id`, `created_at` with unique `(comment_id, mentioned_user_id)`.
  - `notifications`: `id`, `recipient_user_id`, `board_id`, `comment_id`, `type`, `payload_json`, `read_at`, `created_at`.
- **Worker APIs (`apps/worker/src/index.ts`, `apps/worker/src/db.ts`):**
  - `GET /api/boards/:boardId/members`
  - `GET /api/boards/:boardId/objects/:objectId/comments`
  - `POST /api/boards/:boardId/objects/:objectId/comments`
  - `POST /api/boards/:boardId/comments/:commentId/replies`
  - `PATCH /api/boards/:boardId/comments/:commentId`
  - `DELETE /api/boards/:boardId/comments/:commentId`
  - `GET /api/notifications`, `POST /api/notifications/:notificationId/read`, `POST /api/notifications/read-all`
- **Frontend UI (`apps/web/src/components/CommentsPanel.tsx`, `NotificationsMenu.tsx`):**
  - Object-scoped comment drawer with member `@mention` selector, threaded replies, and `Alerts (N)` notification menu with mark-read and navigation.
- **Realtime Strategy & Limitations:**
  - Uses lightweight HTTP polling (2.5s for open comment threads, 3s for notifications) instead of a separate WebSocket pub/sub broker to stay within Cloudflare free-tier constraints. Delivery latency is bounded by the polling interval (~3s).

## Verification

- Automated tests (`tests/comments-notifications.test.ts`): comment creation, threaded replies, mention validation, notification creation/read, cross-board/viewer `403` enforcement, and author/owner edit/delete rules.
- Two-browser Chrome CDP verification: Owner posted a comment mentioning Editor and added a reply; Editor received `Alerts (1)` notification and marked it read; Viewer received `403` on comment creation.
