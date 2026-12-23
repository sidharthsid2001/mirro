# Mirro Architecture

> **Status:** Phase 4 durable persistence, crash-safe snapshots/compaction, and version history are implemented. Comments, AI facilitator, and remote Cloudflare deployment remain planned.

## 1. Goals and constraints

Mirro is a collaborative whiteboard with:

- Multiple users editing the same board concurrently.
- Conflict-free merging of concurrent and offline edits.
- Persistent board state and recoverable history.
- Server-enforced role-based access control.
- AI operations that become ordinary, synchronized, undoable board edits.
- Exact compatibility with the challenge evaluation API contracts.

The deployment target is a zero-cost/free-tier starting point. Free-tier quotas and service limits are finite and must be checked before release; the design must not imply unlimited usage.

## 2. Proposed high-level architecture

```mermaid
flowchart LR
  U[Browser clients] --> WEB[React + TypeScript canvas]
  WEB <--> IDX[IndexedDB offline cache]
  WEB <-->|WebSocket / Yjs| DO[Durable Object per board]
  WEB --> API[Cloudflare Worker API]
  API --> D1[(Cloudflare D1)]
  API --> DO
  DO --> STORE[(Durable Object SQLite storage)]
  API --> JOB[Async AI job handler]
  JOB --> AI[AI provider adapter]
  AI --> DO
```

### Components

| Component                             | Proposed responsibility                                                                                |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Web client                            | Canvas rendering, interactions, presence UI, offline cache, and user-facing undo/redo                  |
| Worker API                            | Authentication, authorization, workspace/board CRUD, comments, evaluation routes, and AI job endpoints |
| Durable Object per board              | Board-level realtime coordination, WebSocket sessions, Yjs document lifecycle, and persistence         |
| D1                                    | Users, workspaces, memberships, board metadata, comments, notifications, and job metadata              |
| Durable Object SQLite storage         | Persist incremental CRDT updates and compacted snapshots for the board                                 |
| Async AI handler and provider adapter | Run clustering, diagram generation, and summary jobs; validate output before applying edits            |

## 3. Realtime data flow (Phase 1 implemented)

1. The browser client instantiates `MirroBoardProvider` (`apps/web/src/lib/board-provider.ts`), attaching `IndexeddbPersistence` (`y-indexeddb`) to a local `Y.Doc` and `Awareness` (`y-protocols/awareness`).
2. In local development (`ENVIRONMENT === "development"` or `"test"`), the client opens a WebSocket to `/api/boards/:boardId/ws`. Production environments reject this unauthenticated route with `403`.
3. The Worker validates `:boardId` (`BoardIdSchema`) and forwards the upgrade request to `MirroBoardDO` (`env.BOARD_DO.idFromName(boardId)`).
4. `MirroBoardDO` (`apps/worker/src/board-do.ts`) accepts the socket via Cloudflare's WebSocket Hibernation API (`this.ctx.acceptWebSocket(server)`), stores lightweight connection metadata via `server.serializeAttachment()`, reconstructs the `Y.Doc` lazily from SQLite if woken from hibernation, and sends `SyncStep1`.
5. Binary messages follow `y-protocols` framing (`0` = sync, `1` = awareness):
   - Sync messages are processed with `syncProtocol.readSyncMessage(decoder, encoder, doc, ws)` using the sender `WebSocket` as the Yjs transaction origin.
   - New `Y.Doc` updates are persisted synchronously to Durable Object SQLite (`board_updates`: `id`, `update_payload`, `created_at`, `schema_version`) **before** being broadcast to all other connected sockets.
   - Awareness updates are relayed to peer sockets without persisting to SQLite. On `webSocketClose` / `webSocketError`, `MirroBoardDO` broadcasts an awareness removal update for the socket's attached `awarenessClientId`.
6. On reconnect, `MirroBoardProvider` re-sends `SyncStep1` and re-announces local awareness, merging any offline edits stored in IndexedDB cleanly via Yjs.

## 4. Initial data model

- **User**: id, email/provider identity, display name, created_at.
- **Workspace**: id, name, owner_id, created_at.
- **WorkspaceMember**: workspace_id, user_id, role.
- **Board**: id, workspace_id, title, created_by, created_at, updated_at.
- **BoardShare**: id, board_id, token_hash, role, expires_at, created_by.
- **BoardSnapshot**: board_id, snapshot_version, state_payload, created_at.
- **BoardUpdate**: board_id, update_id, update_payload, created_at.
- **Comment**: id, board_id, object_id, author_id, body, created_at, updated_at.
- **Mention/Notification**: recipient_id, comment_id or event_id, read_at, created_at.
- **AIJob**: id, board_id, requested_by, job_type, status, progress, input_payload, result_payload, created_at, completed_at.

The CRDT document is authoritative for collaborative canvas state. Relational records hold application metadata and queryable entities. Avoid maintaining a second independently mutable copy of canvas objects.

## 5. Permissions

Roles are enforced server-side on HTTP API and realtime connections:

| Role      | Read board | Edit canvas | Comment | Manage members/settings |
| --------- | ---------: | ----------: | ------: | ----------------------: |
| Owner     |        Yes |         Yes |     Yes |                     Yes |
| Editor    |        Yes |         Yes |     Yes |                      No |
| Commenter |        Yes |          No |     Yes |                      No |
| Viewer    |        Yes |          No |      No |                      No |

Centralize the permission matrix and use it for both HTTP and WebSocket authorization. Share tokens should be stored hashed, scoped to a board, revocable, and optionally expiring.

## 6. Evaluation API contract

The following paths and response shapes are challenge compatibility requirements and must remain stable:

- `POST /api/eval/session`: create a board with four users and return `board_id`, `owner_token`, `editor_token`, `commenter_token`, and `viewer_token`.
- `GET /api/boards/{board_id}/objects`: return `{ "objects": [...] }`, with object fields including `id`, `type`, `x`, `y`, `w`, `h`, and `text` where applicable.
- `POST /api/boards/{board_id}/objects`: create a supported object and return `{ "id": "..." }`.
- `PATCH /api/boards/{board_id}/objects/{id}`: update object fields.
- Authenticate with `Authorization: Bearer <token>`.

Evaluation API mutations must enter the same CRDT document used by browser clients. Do not implement a separate REST-only object store.

Gate evaluation routes with an explicit deployment environment flag and disable them outside the intended evaluation environment.

## 7. AI edit flow

1. An authorized user submits an AI operation for selected board content or a text prompt.
2. The API creates an asynchronous job and returns a job identifier.
3. The worker validates input and generates a structured result.
4. The result is schema-validated, permission-checked, and converted into standard board operations.
5. The operations are applied to the board's Yjs document as a transaction with an identifiable origin.
6. The Durable Object persists and broadcasts the update. Clients see progress and then the resulting edits.
7. The client records the AI operation in its undo model. Shared undo semantics must be explicitly designed and tested; Yjs synchronization alone does not automatically provide a universal shared undo experience.

Treat AI output as untrusted data: validate object types, coordinates, text lengths, connector references, and operation counts before applying it.

## 8. Storage and history strategy

- Persist incremental Yjs updates so writes are not lost between snapshot intervals.
- Create versioned snapshots after a configurable update count or size threshold.
- Restore by loading a chosen snapshot and applying the appropriate subsequent updates, or by creating a new document state derived from that version.
- Distinguish operational snapshots used for recovery from user-visible named history versions.
- Make compaction crash-safe: persist the new snapshot before deleting updates covered by it.
- Define retention and storage bounds appropriate to the selected free tier.

## 9. Performance considerations

- Avoid expensive React rerenders for every remote update.
- Separate canvas viewport transforms from object coordinates.
- Batch updates and use efficient spatial indexing for hit testing at larger board sizes.
- Measure the challenge target of loading a 2,000-object board in under two seconds on representative hardware and network conditions.
- Measure Worker CPU, Durable Object storage, D1 queries, WebSocket message sizes, and AI quota consumption.

## 10. Trade-offs and risks

- **Yjs vs custom synchronization:** Yjs offers established CRDT primitives and offline merge behavior, reducing the risk of designing a custom conflict-resolution protocol.
- **One Durable Object per board:** Provides a natural coordination boundary, but a very large or highly active board may become a hot object. Load testing is required.
- **D1 vs document storage:** D1 fits relational metadata and permissions; board CRDT state should remain with its board coordinator rather than be duplicated in relational rows.
- **AI service quotas:** Availability and model quotas can vary. Use a provider adapter and return a clear quota/error state; never silently claim an AI operation succeeded.
- **Shared undo:** Local undo is straightforward; cross-client undo requires explicit transaction ownership and tests.

## 11. Phase 2 Canvas & CRDT Object Decisions

- **Canvas Renderer:** `react-konva@19.3.2` + `konva@10.14.0` (compatible with React 19.3.1), using memoized per-object components (`StickyNoteObject`, `RectangleObject`, `EllipseObjectView`, `TextObjectView`, `ConnectorObjectView`, `FrameObjectView`), `Konva.Transformer` with scale normalization (`scaleX`/`scaleY` folded into canonical `w`/`h` on `transformEnd`), and a zero-overhead CSS radial-gradient dot grid synchronized to the local viewport.
- **Viewport Separation:** `ViewportState` (`x`, `y`, `zoom`) in `apps/web/src/lib/viewport.ts` is strictly local to each browser session so panning/zooming never moves another collaborator's screen.
- **Granular CRDT Object Model & Phase 1 Migration:** Board objects live in `doc.getMap<Y.Map<unknown>>('objects')`, where each object is a nested `Y.Map` and `text` is a `Y.Text`. Concurrent edits to different properties (e.g., position vs. color vs. text) merge without overwriting each other. `migrateLegacyNotesToObjects(doc)` idempotently migrates Phase 1 `notes` entries into `objects` with `MIGRATION_ORIGIN` while preserving legacy entries.
- **Per-User Collaborative Undo/Redo:** `Y.UndoManager` tracks only `LOCAL_EDIT_ORIGIN`, excluding remote WebSocket (`remote-ws`), IndexedDB, and migration transactions from the local undo stack. Undo/redo emits standard Yjs updates that synchronize to all peers.
- **Connectors:** Connectors store `startPoint`, `endPoint`, and optional `startObjectId`/`endObjectId` references; moving or resizing an anchored object updates attached connector endpoints in the same transaction.
- **Open Implementation Decisions:**
  - Deployment secrets and remote Cloudflare bindings remain unconfigured locally until explicit production deployment approval.

## 12. Phase 5 Comments, Mentions & Notifications

- **Relational Storage (D1):** Migration `0002_comments_notifications.sql` adds `comments`, `comment_mentions`, and `notifications` tables with foreign keys to `boards` and `users`, indexes on `(board_id, object_id, created_at)` and `(recipient_user_id, read_at, created_at)`, and soft deletion (`deleted_at`) so historical threads remain intact even if a canvas object is deleted.
- **Server-Enforced Permissions:** All comment/reply/edit/delete routes reuse `canPerformBoardAction(role, 'comment')` (allowing `owner`, `editor`, `commenter` and returning `403` for `viewer`). Editing/deleting a comment is restricted to the comment author or the board `owner`.
- **Mentions & Notifications:** Mentions validate user IDs against actual board/workspace members, deduplicate targets, exclude self-notifications, and create `notifications` rows atomically. Clients poll `/api/boards/:boardId/objects/:objectId/comments` (2.5s when open) and `/api/notifications` (3s) — a lightweight free-tier-compatible approach that avoids adding a separate notification broker, with the trade-off of up to ~3s delivery latency.

## 13. Phase 6 AI Facilitator

- **Provider Adapter (`apps/worker/src/ai-provider.ts`):** Defines `AiProvider` with two implementations:
  - `GeminiAiProvider`: Uses Google Gemini (`gemini-3.5-flash-lite` by default via `AI_MODEL`, calling `POST /v1beta/interactions` with `response_format` JSON schema) when `AI_PROVIDER=gemini` and `GEMINI_API_KEY` is configured. Missing `GEMINI_API_KEY` when `AI_PROVIDER=gemini` returns an explicit `503 AI_CONFIGURATION_ERROR` rather than silently falling back to stub mode.
  - `StubAiProvider`: Deterministic local development stub used when no `GEMINI_API_KEY` is present or `AI_PROVIDER=stub`, explicitly surfaced as `providerMode: 'stub'`.
- **Async Job Lifecycle (D1 `0003_ai_jobs.sql`):** `POST /api/boards/:boardId/ai/jobs` enforces `edit` permission, a per-user sliding rate limit (10 jobs / 60s -> `429`), records `baseVersion` (board `objects` count + Yjs state hash), runs the provider job via `ctx.waitUntil` (or inline fallback), validates structured JSON outputs with Zod (`validateClusterOutput`, `validateDiagramOutput`, `validateSummaryOutput`), and stores `resultPayload` in `ai_jobs`.
- **Authoritative Yjs Integration:** Applying a completed job (`POST /api/boards/:boardId/ai/jobs/:jobId/apply` and client `applyAiProposalToDoc` in `packages/shared/src/yjs-objects.ts`) creates standard editable Yjs objects (frames, stickies, rectangles/ellipses, edge-clipped connectors) in a single `LOCAL_EDIT_ORIGIN` transaction so they sync in real time, persist in Durable Object SQLite, and support `Ctrl+Z` / `Ctrl+Shift+Z` undo/redo. Stale board mutations return `409` unless `force: true` is confirmed, and duplicate applies return `409`.
