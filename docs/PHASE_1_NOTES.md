# Phase 1 Implementation & Verification Notes

## Architecture & Key Decisions

- **Durable Object WebSocket Hibernation:** `MirroBoardDO` (`apps/worker/src/board-do.ts`) uses `this.ctx.acceptWebSocket(server)`, `webSocketMessage`, `webSocketClose`, `webSocketError`, and `serializeAttachment()` / `deserializeAttachment()` rather than `ws.accept()` or `addEventListener`.
- **SQLite Append-Only Update Log:** `board_updates` (`id`, `update_payload`, `created_at`, `schema_version`) persists every `Y.Doc` update synchronously before broadcasting to peer sockets. On wake-up/reinitialization, `getDoc()` reconstructs the `Y.Doc` in order, skipping corrupted payloads or unsupported `schema_version` rows safely.
- **Yjs Protocol & Client Provider:** `MirroBoardProvider` (`apps/web/src/lib/board-provider.ts`) implements standard `y-protocols/sync` (`0`) and `y-protocols/awareness` (`1`) binary framing over WebSocket alongside `IndexeddbPersistence` (`y-indexeddb`), with exponential backoff reconnect and manual offline toggle.
- **Local-Only Anonymous Route Gate:** `/api/boards/:boardId/ws` is restricted to `ENVIRONMENT === 'development' || ENVIRONMENT === 'test'` and returns `403` otherwise.

## Automated Verification

- `tests/shared.test.ts`: 4 tests passed (schemas & permission matrix).
- `tests/sync.test.ts`: 4 tests passed (convergence, concurrent offline merge, idempotent replay, awareness propagation/removal).
- `tests/worker.test.ts`: 3 tests passed (Worker health & 404 handling in `workerd`).
- `tests/board-do.test.ts`: 3 tests passed (board ID validation, multi-client WebSocket sync + SQLite persistence, board isolation + `state.abort()` DO eviction recovery with corrupted/unsupported SQLite rows).

## Browser Verification Note

- Automated Chrome DevTools verification could not connect because Chrome remote debugging (`DevToolsActivePort`) was not active in the local environment. Manual two-window verification steps are documented in `README.md`.
