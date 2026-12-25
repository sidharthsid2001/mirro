# Mirro — System Architecture

This document describes the **actual implemented architecture** of Mirro across its TypeScript monorepo (`apps/web`, `apps/worker`, `packages/shared`).

---

## 1. System Architecture

Mirro runs on a single-origin **Cloudflare Worker** (`apps/worker`) that serves the compiled React SPA (`apps/web/dist`) via Workers Static Assets and routes `/api/*` requests through **Hono**.

- **Frontend (`apps/web`):** React 19 + TypeScript + Konva (`react-konva`) infinite canvas, `yjs` CRDT client, `y-indexeddb` offline cache, `y-protocols` Awareness, and workspace/sharing/history/comments/AI UI panels.
- **API & Auth Layer (`apps/worker/src/index.ts`):** Hono HTTP router enforcing Bearer token authentication, role permissions, rate limits, share-link redemption, and one-time WebSocket ticket issuance.
- **Per-Board Realtime Coordinator (`apps/worker/src/board-do.ts`):** `MirroBoardDO` Durable Object (one instance per `boardId`) using WebSocket hibernation, maintaining the authoritative `Y.Doc`, broadcasting Yjs sync & Awareness updates, and persisting incremental updates + snapshots in **Durable Object SQLite**.
- **Relational Metadata (`apps/worker/src/db.ts`):** **Cloudflare D1** storing users, workspaces, boards, memberships, share links, hashed access tokens, WebSocket tickets, comments, mentions, notifications, and asynchronous AI jobs.
- **AI Facilitator (`apps/worker/src/ai-provider.ts`):** `GeminiAiProvider` calling the Google Gemini Interactions API (`https://generativelanguage.googleapis.com/v1beta/interactions`) with `gemini-3.5-flash-lite` and structured JSON output validated by Zod, plus `StubAiProvider` for deterministic tests.

```mermaid
flowchart TD
  Browser["React + Konva Client (yjs + y-indexeddb)"] -->|"Static Assets (/)"| Worker["Cloudflare Worker (Hono + Assets)"]
  Browser -->|"HTTPS /api/*"| Worker
  Browser -->|"WSS /api/boards/:id/ws?ticket=..."| Worker
  Worker -->|"Auth, Metadata, Comments, AI Jobs"| D1["Cloudflare D1 (SQLite)"]
  Worker -->|"Yjs Sync, Objects, Snapshots, WS"| DO["MirroBoardDO (Durable Object + SQLite)"]
  Worker -->|"waitUntil() Async Inference"| Gemini["Gemini Interactions API (gemini-3.5-flash-lite)"]
```

---

## 2. Data Model

### Cloudflare D1 (`apps/worker/migrations/0001_init.sql` – `0003_ai_jobs.sql`)

- **`users`:** `id` (PK), `email` (UNIQUE, nullable), `display_name`, `created_at`
- **`workspaces`:** `id` (PK), `name`, `owner_id` (FK -> `users.id`), `created_at`
- **`workspace_members`:** `(workspace_id, user_id)` (PK, FKs -> `workspaces.id`, `users.id`), `role` (`owner|editor|commenter|viewer`), `created_at`
- **`boards`:** `id` (PK), `workspace_id` (FK -> `workspaces.id`), `title`, `created_by` (FK -> `users.id`), `created_at`, `updated_at`
- **`board_members`:** `(board_id, user_id)` (PK, FKs -> `boards.id`, `users.id`), `role`, `created_at`
- **`share_links`:** `id` (PK), `board_id` (FK -> `boards.id`), `token_hash` (UNIQUE), `role`, `created_by` (FK -> `users.id`), `expires_at`, `revoked_at`, `created_at`
- **`access_tokens`:** `id` (PK), `token_hash` (UNIQUE), `user_id` (FK -> `users.id`), `workspace_id` (nullable FK), `board_id` (nullable FK), `role`, `expires_at`, `revoked_at`, `created_at`
- **`ws_tickets`:** `id` (PK), `ticket_hash` (UNIQUE), `board_id` (FK -> `boards.id`), `user_id` (FK -> `users.id`), `display_name`, `role`, `expires_at`, `used_at`, `created_at`
- **`comments`:** `id` (PK), `board_id` (FK -> `boards.id`), `object_id`, `author_id` (FK -> `users.id`), `parent_id` (nullable FK -> `comments.id`), `body`, `created_at`, `updated_at`, `deleted_at`
- **`comment_mentions`:** `id` (PK), `comment_id` (FK -> `comments.id`), `mentioned_user_id` (FK -> `users.id`), `created_at`, `UNIQUE(comment_id, mentioned_user_id)`
- **`notifications`:** `id` (PK), `recipient_user_id` (FK -> `users.id`), `board_id` (FK -> `boards.id`), `comment_id` (nullable FK -> `comments.id`), `object_id`, `type`, `payload`, `read_at`, `created_at`
- **`ai_jobs`:** `id` (PK), `board_id` (FK -> `boards.id`), `requested_by` (FK -> `users.id`), `type` (`cluster|diagram|summary`), `status` (`queued|processing|completed|failed`), `progress`, `provider_mode`, `model_name`, `input_snapshot_hash`, `error_code`, `error_message`, `result_payload`, `applied_at`, `created_at`, `updated_at`, `completed_at`

### Durable Object SQLite (`apps/worker/src/board-do.ts`)

- **`board_updates`:** `id` (INTEGER PK AUTOINCREMENT), `update_payload` (BLOB), `created_at` (INTEGER), `schema_version` (INTEGER)
- **`board_snapshots`:** `id` (TEXT PK), `snapshot_payload` (BLOB), `state_vector` (BLOB), `schema_version` (INTEGER), `checksum` (TEXT), `covered_update_id` (INTEGER), `kind` (`automatic|manual`), `status` (`pending|ready|failed`), `label` (TEXT), `created_by` (TEXT), `created_at` (INTEGER)
- **`ai_apply_claims`:** `job_id` (TEXT PK), `claim_id` (TEXT), `fencing_token` (INTEGER), `claimed_by` (TEXT), `base_y` (REAL), `expires_at` (INTEGER), `confirmed_at` (INTEGER, nullable)
- **`ai_durable_markers`:** `job_id` (TEXT PK), `claim_id` (TEXT), `fencing_token` (INTEGER), `manifest_hash` (TEXT), `update_payload` (BLOB), `persisted_update_id` (INTEGER), `persisted_at` (INTEGER)

---

## 3. Authentication, Authorization & Security

- **Opaque Bearer Tokens:** `POST /api/auth/session`, `POST /api/shares/redeem`, and `POST /api/eval/session` generate opaque tokens (`mirro_tok_...`), storing only their **SHA-256 hex digest** in D1 `access_tokens`.
- **WebSocket Ticket Exchange:** Browser clients exchange their Bearer token at `POST /api/boards/:boardId/ws-ticket` for a short-lived, single-use ticket (`ws_tickets`, hashed with SHA-256, `used_at` marked on upgrade). Bearer tokens never appear in WebSocket URLs.
- **Role Matrix (`packages/shared/src/schemas.ts`):**
  - `owner`: `read`, `edit`, `comment`, `manage`
  - `editor`: `read`, `edit`, `comment`
  - `commenter`: `read`, `comment`
  - `viewer`: `read`
- **Server Enforcement:** `authorizeBoardAction` enforces roles on every HTTP route. Inside `MirroBoardDO`, WebSocket attachments store the verified `role`, rejecting `Yjs` sync mutations from `viewer`/`commenter` sockets.
- **Share Links:** `POST /api/boards/:boardId/shares` (`manage` role required) creates `mirro_share_...` tokens hashed in `share_links`. `POST /api/shares/redeem` validates expiry/revocation and issues a board-scoped `access_tokens` entry. `DELETE /api/boards/:boardId/shares/:shareId` revokes links via `revoked_at`.
- **Evaluation API Gate:** `POST /api/eval/session` is enabled only when `ENABLE_EVAL_API === "true"`.

---

## 4. Realtime Synchronization, Offline Merge & History

- **Yjs Protocol:** Clients sync `Y.Doc` (`objects` `Y.Map` + legacy notes support) using `y-protocols/sync` (sync step 1/2 + incremental updates) and `y-protocols/awareness` over Durable Object hibernatable WebSockets.
- **Awareness & Disconnect Cleanup:** `MirroBoardProvider` throttles cursor updates to `requestAnimationFrame`. `MirroBoardDO` preserves each socket's Awareness `clientId` and advancing clock in its WebSocket attachment so `webSocketClose` broadcasts an accepted null-state Awareness removal immediately.
- **Offline & Reconnection:** `y-indexeddb` persists the local `Y.Doc` in browser IndexedDB. Offline edits merge automatically via CRDT state vectors upon WebSocket reconnection.
- **Undo/Redo:** `Y.UndoManager` tracks local mutations tagged with `LOCAL_EDIT_ORIGIN` (including applied AI proposals) so users undo/redo only their own edits without reverting collaborators.
- **Durable Snapshots & Crash-Safe Compaction:** `MirroBoardDO` appends incremental Yjs updates to `board_updates`. Snapshots (`automatic` or manual `label`) write `Y.encodeStateAsUpdate` + SHA-256 `checksum` + `covered_update_id` into `board_snapshots`, verify integrity before marking `ready`, and only then compact covered `board_updates`. Historical restore applies a verified snapshot state and broadcasts the diff to connected clients.

---

## 5. AI Facilitator & Fenced Recovery Workflow

1. **Job Creation (`POST /api/boards/:boardId/ai/jobs`):** Requires `edit` role, enforces per-board rate limits (`10` jobs / `60 s`), validates input with `CreateAiJobInputSchema`, hashes current board objects (`inputSnapshotHash`), inserts an `ai_jobs` row, and executes inference in `c.executionCtx.waitUntil(...)`.
2. **Provider Execution:** `resolveAiProvider(env)` selects `GeminiAiProvider` (`AI_PROVIDER=gemini`, `AI_MODEL=gemini-3.5-flash-lite`, Interactions API with JSON schema) or `StubAiProvider` (`AI_PROVIDER=stub`). Outputs are validated against `AiClusterOutputSchema`, `AiDiagramOutputSchema`, or `AiSummaryOutputSchema`.
3. **Prepare & Claim (`POST /api/boards/:boardId/ai/jobs/:jobId/apply`, `phase: 'prepare'`):** Acquires a `15 s` expiring lease with monotonic `fencingToken` in DO `ai_apply_claims` (checking `inputSnapshotHash` unless `force: true`), or returns `200 { alreadyApplied / alreadyConfirmed, acceptedUpdateBase64 }` if `ai_durable_markers` already exists. Long-running clients renew via `phase: 'renew'`.
4. **Detached Staging:** The browser clones live `Y.Doc` into an isolated temporary `Y.Doc` (no WebSocket, no `y-indexeddb`, no `UndoManager`), runs `applyAiProposalToDoc` using deterministic hashed IDs (`deriveAiObjectId`) and writes the `aiApplications[jobId]` marker in one transaction, then destroys `tempDoc`.
5. **Fenced DO Commit (`POST /api/boards/:boardId/ai/jobs/:jobId/commit`):**
   - `MirroBoardDO` validates the untrusted `updateBase64` on an isolated `candidateDoc` against the canonical manifest (`validateAiCandidateTransition`) derived from trusted D1 `job.resultPayload` + `claim.base_y`.
   - Inside a synchronous `this.ctx.storage.transactionSync` block, DO re-validates the active claim/fencing token and atomically inserts `board_updates` + `ai_durable_markers`.
   - Only after SQLite commit succeeds does DO integrate the update into its authoritative in-memory `Y.Doc` (invalidating `this.doc = null` to trigger `reconstructDoc()` from SQLite on any post-commit integration failure) and broadcast `WS_MESSAGE_SYNC` to all sockets except the authenticated originating connection (`attachment.sessionId === originWsConnectionId && attachment.userId === authenticatedUserId`).
6. **Originating-Client Integration & Confirm:** The client applies the returned `acceptedUpdateBase64` via `applyAcceptedAiUpdate` (`LOCAL_EDIT_ORIGIN` bracketed by `stopCapturing()`) for single-step `UndoManager` support, then calls `POST .../apply` (`phase: 'confirm'`) to idempotently set D1 `applied_at`. Because `aiApplications` is outside `UndoManager`'s `objects`-only scope, `Undo` removes generated objects while retaining the historical marker, and `validateWsMarkerGuard` rejects unauthorized `aiApplications` mutations over ordinary `WS_MESSAGE_SYNC`.

- **Comments, Indicators & Notifications:**
  - `GET /api/boards/:boardId/comments/summary` executes a single indexed `GROUP BY object_id` query on D1 `comments` (`read` permission required) to return `{ counts }`, which a separate memoized `CommentIndicatorLayer` (`<Layer>`) renders as LOD-aware `CommentIndicatorBadge` pills only on visible objects with comments, keeping `CanvasObjectLayer` and all six object renderers free of comment props.
  - `NotificationsMenu` polls `GET /api/notifications` (`3.5 s`), tracks seen IDs to display in-app toast alerts only for newly arrived unread mentions, and navigates directly to the target board and object thread on click.

---

## 6. Canvas Performance Architecture (G2 Viewport Culling & LOD)

_(Deployed in `bb554b3`; FPS figures below are local HeadlessChrome benchmarks, not live production measurements.)_

- **Viewport Culling (`apps/web/src/lib/viewport.ts`):**
  - `computeVisibleWorldBounds(viewport, size, 200)` transforms the stage bounds plus a `200 px` screen-space overscan margin into world space.
  - `getNormalizedObjectBounds` normalizes negative widths/heights, connector `startPoint`/`endPoint` boxes, frame title tabs (`-32 px`), and rotated bounding boxes.
  - `cullObjectsForViewport` filters only the rendered Konva node list while keeping selected and actively edited objects (`pinnedIds`) mounted. Underlying Yjs/IndexedDB/persistence state is never modified.
- **React Reconciliation Reduction (`CanvasViewport.tsx`, `CanvasObjectLayer.tsx`):**
  - `CanvasObjectLayer` is wrapped in `React.memo`, with memoized `selectedSet` and single-pass `frames`/`connectors`/`foreground` buckets.
  - `prevVisibleObjectsRef` preserves array reference identity when the same objects remain visible across pan frames.
- **Zoom-Aware Level of Detail (`getCanvasLod(zoom)`):**
  - `full` (`zoom >= 0.45`): Full sticky shadows, text, frame headers/dashes, connector arrowheads, and `perfectDrawEnabled`.
  - `simplified` (`0.25 <= zoom < 0.45`): Disables `shadowBlur` on sticky notes and `perfectDrawEnabled` on unselected shapes.
  - `overview` (`zoom < 0.25`): Omits unreadable `<Text>`, frame headers/dashes, and connector arrowheads (using compact shapes/lines) while keeping root `<Group id={obj.id}>` mounted (zero remounts) and always rendering selected objects in full detail.
- **Measured Local 2,000-Object Performance (`HeadlessChrome/159.0.0.0`, `1366x840`):**
  - Cold initial render: `436–448 ms`; Warm initial render: `200–216 ms`
  - Pan (`100%` zoom): `60.1–60.9 FPS`, `0` long tasks
  - Zoom & Combined Pan+Zoom: `60.0–60.3 FPS`, `0` long tasks
  - Fit-to-content (`10%`, 2,000 visible): `59.9 FPS` (one `49.9 ms` frame spike)
  - Minimum zoom (`0.1` / `10%`, 2,000 visible): `60.8 FPS`, `0` long tasks

---

## 7. G1 Export & Templates Architecture

_(Deployed in `bb554b3`; export and template behavior verified via automated unit tests and local HeadlessChrome verification.)_

- **Complete-Board Export (`apps/web/src/lib/export.ts`):**
  - Reads the complete `objects` array rather than the viewport-culled `visibleObjects` slice and renders at full detail regardless of zoom LOD.
  - **SVG (`serializeBoardToSvg`):** Pure TypeScript XML serializer supporting all 6 object types, `escapeXml`, rotation transforms, connector arrowheads, frame header tabs, and sanitized `<title>` metadata.
  - **PNG (`exportBoardToPngBlob`):** Renders into a detached offscreen `Konva.Stage` with `computeSafeExportScale` clamping/guarding against browser canvas dimension and area limits (`ExportLimitError`).
  - **PDF (`buildPdfFromJpeg`):** Pure TypeScript PDF 1.4 generator embedding a `/DCTDecode` JPEG stream fitted to A4 Landscape or Portrait with `36 pt` margins.
- **Collaborative Templates (`apps/web/src/lib/templates.ts`):**
  - `insertTemplateIntoBoard` checks `canPerformBoardAction(role, 'edit')`, computes a non-overlapping `origin` to the right of existing objects via `computeTemplateOrigin`, and creates all template objects inside a single `doc.transact(..., LOCAL_EDIT_ORIGIN)` call bracketed by `undoManager.stopCapturing()` in `BoardActionMenus.tsx` so collaborators receive one atomic update and the entire template is one-step undoable/redoable.
