# Phase 3 Implementation & Verification Notes

## Relational D1 Schema & Migrations

- Migration `apps/worker/migrations/0001_init.sql` creates `users`, `workspaces`, `workspace_members`, `boards`, `board_members`, `share_links`, `access_tokens`, and `ws_tickets` with foreign keys, role `CHECK` constraints, and lookup indexes.
- Canvas objects remain solely in each board's `MirroBoardDO` Yjs `Y.Doc` (persisted in DO SQLite `board_updates`) — never duplicated in D1.
- Apply locally via: `cd apps/worker && npx.cmd wrangler d1 migrations apply mirro-db --local`.

## Authentication, Permissions & WebSocket Security

- **Bearer Tokens:** High-entropy opaque tokens generated via `crypto.getRandomValues`; only SHA-256 hex hashes (`sha256Hex`) are stored in D1 `access_tokens` and `share_links`.
- **Permission Matrix:** Enforced server-side via `@mirro/shared`'s `canPerformBoardAction(role, action)` on every HTTP and WebSocket write path.
- **WebSocket Tickets:** `POST /api/boards/:boardId/ws-ticket` issues a 60s one-time ticket (hashed in `ws_tickets`). `GET /api/boards/:boardId/ws?ticket=...` atomically consumes the ticket (`WHERE used_at IS NULL`) and passes trusted `x-mirro-role` and `x-mirro-user-id` headers to `MirroBoardDO`.
- **Realtime Write Guard:** `MirroBoardDO.webSocketMessage` inspects the `y-protocols/sync` sub-message type (`SyncStep2 = 1`, `Update = 2`) before calling `syncProtocol.readSyncMessage` and rejects mutations from `viewer` or `commenter` sockets.
- **Evaluation API (`ENABLE_EVAL_API === "true"`):** `POST /api/eval/session`, `GET/POST /api/boards/:boardId/objects`, and `PATCH /api/boards/:boardId/objects/:id` route directly to `MirroBoardDO`'s internal `/internal/objects` handlers so REST and browser clients mutate the exact same `Y.Doc`.

## Verification Summary

- Automated tests: **6 test files, 28/28 tests passed** (including `tests/auth-eval.test.ts` covering auth errors, `ENABLE_EVAL_API` gating, permission matrix, share links, cross-path REST <-> WebSocket <-> DO eviction recovery, and viewer WebSocket write rejection).
- Browser verification: Verified in two independent headless Chrome sessions (`editor` & `viewer`) against local Wrangler Worker (`8789`) + D1 + Vite (`5174`), confirming Evaluation API -> live browser sync, browser UI -> REST GET sync, `403` viewer rejection, and reload persistence with `0` console errors.
