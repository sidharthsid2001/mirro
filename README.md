# Mirro — Real-Time Collaborative Infinite Whiteboard with AI Facilitator

**Mirro** is a real-time collaborative infinite whiteboard built for the **AccioJob India AI Open Round 2** challenge. It pairs a React + Konva infinite canvas and Yjs CRDT synchronization with Cloudflare Workers, Durable Objects (SQLite), Cloudflare D1, and an asynchronous Google Gemini AI facilitator.

---

## 1. Problem Being Solved

Distributed teams brainstorming on an infinite canvas need low-latency multi-user synchronization, resilient offline editing, server-enforced access control, durable history without losing incremental edits, smooth navigation at scale (2,000+ objects), and AI assistance that produces **real editable board objects** rather than detached chat text. Mirro addresses all of these in a unified single-origin Cloudflare Worker + React architecture.

---

## 2. Deployment & Branch Status

- **Live Production URL:** <https://mirro-worker-production.sidharthsouparnika01-e5b.workers.dev>
- **Currently Deployed Production Release:** Commit `a4a386d` (Cloudflare Worker version `8f86bd2f-9b2f-4aed-b968-857b7f517e1f`)
- **Latest Local Development Commit:** `834ab84` (`feature/g2-canvas-performance-phase2`, branched here as `docs/assessment-readiness`)
- **Important Distinction:** Workstream A (authenticated landing/onboarding UI), Workstream B (workspace/board drawer & sharing modal), and G2 Phase 1–2 (viewport culling & zoomed-out LOD optimizations) are **implemented and locally verified**, and have **not yet been deployed** to the live production URL.

---

## 3. Main Capabilities

- **Infinite Canvas (M2):** Six object types (`sticky`, `rect`, `ellipse`, `text`, `connector`, `frame`), single/multi-selection, drag, resize/rotate transformations, inline text editing with autofocus, anchored connectors, and CRDT-safe undo/redo.
- **Realtime Collaboration (M3):** Yjs CRDT document synchronization over WebSockets coordinated by per-board Cloudflare Durable Objects, live collaborator presence and rAF-throttled cursors, disconnect cleanup, IndexedDB offline persistence, and automatic CRDT merge on reconnect.
- **Authentication, Workspaces & Sharing (M1):** Lightweight session creation, workspace and board management, share-link creation/redemption/revocation, and server-enforced `owner`, `editor`, `commenter`, and `viewer` permissions.
- **Durable Persistence & Version History (M4):** Incremental Yjs update log + checksum-verified snapshots in Durable Object SQLite, crash-safe compaction, named checkpoints, and historical restore synchronized to connected clients.
- **Comments, Mentions & Notifications (M5):** Object-attached comment threads and replies, `@mentions` of board members (on both comments and replies), in-app unread notification polling + toast alerts, and canvas comment-count indicator badges (`feature/m5-comment-ux`, local).
- **AI Facilitator (M6):** Asynchronous Gemini Interactions API jobs for sticky-note clustering, text-to-editable-diagram generation, and board summaries/action items, applied directly into the shared Yjs document with undo/redo support.
- **2,000-Object Canvas Performance (G2 — Local):** Viewport culling with `200 px` overscan, memoized object layers, and 3-tier zoom-aware Level of Detail (`full`, `simplified`, `overview`) achieving ~60 FPS across `100%`, `Fit-to-content`, and `10%` minimum zoom locally.

---

## 4. Technology Stack

- **Frontend:** React 19, TypeScript (strict), Vite 8, Konva + `react-konva`, `yjs`, `y-indexeddb`, `y-protocols`
- **Backend:** Cloudflare Workers, Hono, Cloudflare Durable Objects (SQLite storage + WebSocket hibernation), Cloudflare D1 (SQLite relational metadata)
- **Shared Validation & CRDT Logic:** `@mirro/shared` (`zod` schemas, role permission matrix, browser-free Yjs object & AI proposal helpers)
- **AI Provider:** Google Gemini Interactions API (`gemini-3.5-flash-lite`) with deterministic `StubAiProvider` for automated tests
- **Tooling & Testing:** npm workspaces, Vitest (`@cloudflare/vitest-pool-workers` + Node unit tests), ESLint, Prettier, Wrangler 4

---

## 5. Architecture Overview

Mirro serves both the built React SPA (via Cloudflare Workers Static Assets) and the `/api/*` Hono backend from a single Worker origin. Relational metadata (users, workspaces, boards, memberships, share links, tokens, WebSocket tickets, comments, notifications, AI jobs) lives in **Cloudflare D1**, while each board's authoritative **Yjs CRDT document** (`Y.Doc`), incremental update log, and verified snapshots live in its own **Cloudflare Durable Object** (`MirroBoardDO`). For full schema and protocol details, see [ARCHITECTURE.md](./ARCHITECTURE.md).

---

## 6. Local Prerequisites & Setup

- **Node.js:** v20+ (verified on Node.js v26.15.1 on Windows)
- **Package Manager:** `npm` (use `npm.cmd` / `npx.cmd` in Windows PowerShell)

```powershell
# 1. Install dependencies
npm.cmd ci

# 2. Apply local D1 migrations
npx.cmd wrangler d1 migrations apply mirro-db --local --config apps/worker/wrangler.jsonc
```

---

## 7. Environment Variable Configuration

See [.env.example](./.env.example) for safe placeholders. Never commit `.dev.vars`, `.env`, API keys, or bearer tokens.

- **Worker local secrets (`apps/worker/.dev.vars`, gitignored):**
  - `AI_PROVIDER`: `"stub"` for offline/deterministic local development, or `"gemini"` for live Gemini calls.
  - `AI_MODEL`: `"gemini-3.5-flash-lite"`
  - `GEMINI_API_KEY`: Your Google AI Studio API key (never committed or logged).
- **Worker `wrangler.jsonc` vars:**
  - `ENVIRONMENT`: `"development"` locally, `"production"` in `env.production`
  - `ALLOW_ANON_DEV_WS`: `"false"` in production; local development allows anonymous demo WebSockets only when `ENVIRONMENT` is `development`/`test` and `ALLOW_ANON_DEV_WS` is not `"false"`.
  - `ENABLE_EVAL_API`: `"true"` in `env.production` during assessment evaluation; `"false"` in default dev vars unless enabled.

---

## 8. Development & Testing Commands

All scripts are defined in root [package.json](./package.json):

| Command                    | Purpose                                                                |
| -------------------------- | ---------------------------------------------------------------------- |
| `npm.cmd run dev:worker`   | Start local Cloudflare Worker (`wrangler dev`)                         |
| `npm.cmd run dev:web`      | Start Vite React dev server (proxies `/api` to Worker)                 |
| `npm.cmd run build`        | Typecheck `@mirro/shared`, build `@mirro/web`, dry-run `@mirro/worker` |
| `npm.cmd run typecheck`    | Run `tsc --noEmit` across all workspaces                               |
| `npm.cmd run lint`         | Run ESLint across the repository                                       |
| `npm.cmd run format:check` | Verify Prettier formatting                                             |
| `npm.cmd test`             | Run all Vitest unit + Cloudflare Workers integration tests             |

**Verified Local Suite Results (on commit `834ab84` / current working tree):**

- `npm.cmd run typecheck`: **PASS** (`@mirro/web`, `@mirro/worker`, `@mirro/shared`)
- `npm.cmd run lint`: **PASS**
- `npm.cmd test`: **PASS** (`12` test files, `70/70` tests passed)
- `npm.cmd run build`: **PASS**

---

## 9. API Overview & Evaluator Endpoints

### Evaluator Endpoints (Preserved Contract)

- `POST /api/eval/session` — Creates an isolated board with `{ board_id, owner_token, editor_token, commenter_token, viewer_token }` (requires `ENABLE_EVAL_API=true`).
- `GET /api/boards/:boardId/objects` — Reads objects directly from the board's authoritative Yjs `Y.Doc`.
- `POST /api/boards/:boardId/objects` — Inserts a validated object into the board's Yjs `Y.Doc` and broadcasts to connected WebSocket clients.
- `PATCH /api/boards/:boardId/objects/:id` — Updates an existing object in the board's Yjs `Y.Doc` and broadcasts to connected clients.

### Product & Collaboration Endpoints

- **Auth & Workspaces:** `POST /api/auth/session`, `GET/POST /api/workspaces`, `GET/POST /api/workspaces/:workspaceId/boards`
- **Sharing & Members:** `GET /api/boards/:boardId/members`, `POST /api/boards/:boardId/shares`, `DELETE /api/boards/:boardId/shares/:shareId`, `POST /api/shares/redeem`
- **Realtime:** `POST /api/boards/:boardId/ws-ticket`, `GET /api/boards/:boardId/ws` (WebSocket upgrade)
- **History:** `GET/POST /api/boards/:boardId/snapshots`, `POST /api/boards/:boardId/snapshots/:snapshotId/restore`
- **Comments & Notifications:** `GET /api/boards/:boardId/comments/summary`, `GET/POST /api/boards/:boardId/objects/:objectId/comments`, `POST /api/boards/:boardId/comments/:commentId/replies`, `PATCH/DELETE /api/boards/:boardId/comments/:commentId`, `GET /api/notifications`, `POST /api/notifications/:notificationId/read`, `POST /api/notifications/read-all`
- **AI Facilitator:** `POST /api/boards/:boardId/ai/jobs`, `GET /api/boards/:boardId/ai/jobs/:jobId`, `POST /api/boards/:boardId/ai/jobs/:jobId/apply`
- **Health:** `GET /api/health`

---

## 10. Authentication & Permission Model

Mirro enforces four roles server-side on both HTTP routes and WebSocket ticket issuance/connections (`canPerformBoardAction` in [schemas.ts](./packages/shared/src/schemas.ts)):

| Role        | `read` | `edit` (canvas, snapshots, AI) | `comment` | `manage` (share links) |
| ----------- | :----: | :----------------------------: | :-------: | :--------------------: |
| `owner`     |  Yes   |              Yes               |    Yes    |          Yes           |
| `editor`    |  Yes   |              Yes               |    Yes    |           No           |
| `commenter` |  Yes   |               No               |    Yes    |           No           |
| `viewer`    |  Yes   |               No               |    No     |           No           |

---

## 11. AI Facilitator Capabilities

- **Sticky-Note Clustering (`cluster`):** Groups 2+ selected sticky notes into labeled theme frames and reorganizes notes cleanly.
- **Text-to-Editable-Diagram (`diagram`):** Generates structured nodes, labels, and connectors from a natural-language prompt.
- **Board Summary & Action Items (`summary`):** Synthesizes current board content into editable summary frames/sticky notes.
- All jobs run asynchronously via Cloudflare `waitUntil`, store progress in D1 `ai_jobs`, validate outputs with Zod schemas, check `inputSnapshotHash` against concurrent edits, and apply proposals into `Y.Doc` under `LOCAL_EDIT_ORIGIN` so changes sync in real time and remain undoable (`Ctrl+Z`).

---

## 12. Performance Benchmark Results (Local Headless Chrome)

Measured locally against `apps/web/dist` served via `wrangler dev` in `HeadlessChrome/159.0.0.0` (`1366x840`, `dpr: 1`, 16 cores / 16 GB RAM) on a **2,000-object board** (`700` sticky, `450` rect, `300` ellipse, `300` text, `150` connector, `100` frame). **Note:** These are local HeadlessChrome benchmarks on the `feature/g2-canvas-performance-phase2` (`834ab84`) and `feature/m5-comment-ux` builds, not production measurements on the deployed `a4a386d` Worker.

| Scenario                                        | Pre-G2 Baseline (`7d2c360`)  | Isolated G2 Phase 2 (`834ab84`)                    | M5-Integrated (`feature/m5-comment-ux`)                                            |
| ----------------------------------------------- | ---------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------- |
| **Cold Initial Render (3 runs)**                | `558–672 ms`                 | `436–448 ms`                                       | `558–684 ms`                                                                       |
| **Warm Initial Render (3 runs)**                | `541–729 ms`                 | `200–216 ms`                                       | `216–250 ms`                                                                       |
| **Horizontal Pan (`100%` zoom)**                | `8.8–10.1 FPS` (`99–114 ms`) | `60.6–60.9 FPS` (`16.43–16.50 ms`, `0` long tasks) | `60.1–61.3 FPS` (`16.31–16.65 ms`, `0` long tasks; `60.9 FPS` in zoom-level check) |
| **Diagonal Pan (`100%` zoom)**                  | `9.0–10.1 FPS` (`99–111 ms`) | `60.1–60.7 FPS` (`16.47–16.65 ms`, `0` long tasks) | `60.1–60.5 FPS` (`16.53–16.64 ms`, `0` long tasks)                                 |
| **Zooming**                                     | `15.0–16.3 FPS` (`61–67 ms`) | `60.0–60.1 FPS` (`16.63–16.66 ms`, `0` long tasks) | `60.0–60.4 FPS` (`16.56–16.66 ms`, `0` long tasks)                                 |
| **Combined Pan + Zoom**                         | `10.8–10.9 FPS` (`92 ms`)    | `60.0–60.3 FPS` (`16.58–16.66 ms`, `0` long tasks) | `60.0 FPS` (`16.66–16.67 ms`, `0` long tasks)                                      |
| **Fit-to-Content (`10%` zoom, 2,000 visible)**  | `7.4 FPS` (Phase 1)          | `59.9 FPS` (`16.69 ms` mean, one `49.9 ms` spike)  | `59.7 FPS` (`16.75 ms` mean, `52 ms` long-task/frame spike)                        |
| **Minimum Zoom (`0.1` / `10%`, 2,000 visible)** | `8.0 FPS` (Phase 1)          | `60.8 FPS` (`16.43 ms` mean, `0` long tasks)       | `49.1 FPS` (`20.36 ms` mean, `10.9%` > `33.33 ms`, `0` long tasks)                 |

---

## 13. Current Implementation Status & Limitations

### Verified on Live Production (`a4a386d`)

- **M1:** Authentication, 4-role server-side enforcement, and anonymous WebSocket rejection passed.
- **M2:** Creation and retrieval of all 6 canvas object types passed.
- **M3:** 6-browser concurrent editing (`362 ms` convergence, `12/12` unique objects, `0` duplicates) and offline edit + reconnect + reload persistence passed.
- **M4:** Production snapshot creation (`ready`), listing, viewer `403` enforcement, and owner historical restore passed. _(Crash-recovery fault-injection tests are covered separately in the local automated suite.)_
- **M5:** Comments, replies, `@mentions`, notification delivery/read, viewer `403` enforcement, and cross-board isolation passed.
- **M6 (Gemini):** One live production clustering job (`6d3eb807-c0ae-4377-a668-c3e02df478d1`) completed in `9.14 s` using `gemini-3.5-flash-lite` (`Proposed Clusters (1): User Onboarding and Registration (3 notes)`), and Viewer `403` was confirmed. Proposal application, post-apply Yjs sync, and undo/redo were not executed in that production run because the automation script queried `'Apply to Board'` instead of `'Apply to Canvas'`. _(Full Apply + 2-browser sync + undo/redo passed in earlier local live-Gemini verification.)_

### Verified on Live Production (`84ae822`)

- **M1–M6 & Evaluator API:** Authentication, 4-role enforcement, anonymous WebSocket rejection, `POST /api/eval/session` (`200`), `GET /api/boards/:boardId/objects` (`200`), `POST` (`201`/`403`), `PATCH` (`200`/`403`), one-time `ws-ticket` issuance, two-browser Yjs sync, Workstream A onboarding, Workstream B workspace/share UI, M5 comment indicators & mention notifications, and live Gemini clustering (`gemini-3.5-flash-lite`) are verified on production.

### Verified Locally Only (`feature/g1-export-templates`, Pending Deployment)

- **G1 Board Export (`apps/web/src/lib/export.ts`):**
  - **PNG:** Offscreen full-detail Konva stage rendering of all board objects (independent of viewport culling and LOD) with safe dimension/area limits (`MAX_EXPORT_DIMENSION = 16384`, `MAX_EXPORT_AREA = 64,000,000`).
  - **SVG:** Dedicated XML-escaped serializer (`serializeBoardToSvg`) supporting all six object types (`sticky`, `rect`, `ellipse`, `text`, `connector`, `frame`), rotation, arrowheads, and full-board `viewBox` bounds.
  - **PDF:** Zero-dependency local PDF 1.4 generator (`buildPdfFromJpeg`) embedding high-resolution raster output fitted to A4 Portrait or Landscape pages with margins.
- **G1 Templates (`apps/web/src/lib/templates.ts`):**
  - **Retrospective** (`3` frames + `6` starter stickies = `9` objects) and **User Journey** (`1` frame + `9` stage/row rects + `20` stickies + `4` connectors = `34` objects).
  - Inserted atomically inside a single `Y.Doc` transaction (`LOCAL_EDIT_ORIGIN`) with `UndoManager.stopCapturing()` so the entire template is one-step undoable/redoable, positioned non-overlapping relative to existing objects, and restricted to `owner`/`editor` roles.
  - **UI (`apps/web/src/components/BoardActionMenus.tsx`):** Compact `Templates` and `Export` dropdown menus in the topbar with loading, completion, and error feedback.
  - **Automated & Local Browser Verification:** `14` test files / `82` tests passing (including `tests/export-templates.test.ts`), plus local HeadlessChrome verification of PNG/SVG/PDF exports (including off-screen culled objects) and 2,000-object G2 pan/zoom (`60.8–61.0 FPS` across `100%`, `Fit`, and `10%` zoom).

### Known Limitations

- No `GET /api/boards/:boardId/shares` endpoint exists to list share links created in prior sessions.
- Share-redeemed board-scoped guests do not have workspace membership and see the board ID rather than a workspace/board title in the topbar.
- `ENABLE_EVAL_API` is `"true"` in `env.production` for assessment grading and should be set to `"false"` for general non-evaluation deployments.

---

## 14. AI Tool Usage Disclosure

Google Antigravity (AI coding assistant) was used during development, testing, performance auditing, and documentation under human review and verification. All code, tests, benchmarks, and production checks were executed and verified directly against the repository and live Cloudflare environment.

---

## 15. Assessment Submission Information

- **Challenge:** AccioJob India AI Open Round 2
- **Repository:** <https://github.com/sidharthsid2001/mirro>
- **Production URL:** <https://mirro-worker-production.sidharthsouparnika01-e5b.workers.dev>
- **Deployed Production Commit:** `a4a386d`
- **Latest Local Feature Commit:** `834ab84` (documented on `docs/assessment-readiness`)
