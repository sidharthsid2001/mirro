# Phase 6 Notes — Collaborative AI Facilitator

## Provider Selection & Adapter Design

- **Adapter Interface (`apps/worker/src/ai-provider.ts`):** `AiProvider` exposes `generateClusters`, `generateDiagram`, and `generateSummary`.
- **Primary Real Provider (`GeminiAiProvider`):** Targets Google Gemini `gemini-3.5-flash-lite` (configurable via `AI_MODEL`) through the Gemini Interactions API (`POST https://generativelanguage.googleapis.com/v1beta/interactions`) with `response_format: { type: 'text', mime_type: 'application/json', schema }` and `GEMINI_API_KEY` stored only in Worker secrets / `.dev.vars` (never exposed to browsers). If `AI_PROVIDER=gemini` without `GEMINI_API_KEY`, the Worker returns an explicit `503 AI_CONFIGURATION_ERROR` rather than silently falling back to `StubAiProvider`.
  - _Note on real-provider verification:_ No `GEMINI_API_KEY` was configured in this local environment, so live Gemini API responses are **unverified**; Interactions API requests/responses are verified via mocked unit tests and local runs execute against `StubAiProvider` (`providerMode: 'stub'`).
- **Deterministic Local Stub (`StubAiProvider`):** Produces deterministic, schema-validated clustering, diagram, and summary outputs for offline/local development and automated tests, clearly labeled `Local Stub` (`providerMode: 'stub'`) in the UI and API responses.

## Asynchronous Job & Yjs Integration

- **D1 Schema (`apps/worker/migrations/0003_ai_jobs.sql`):** Stores `ai_jobs` (`id`, `board_id`, `requested_by`, `type`, `status`, `progress`, `provider_mode`, `model_name`, `base_version`, `input_json`, `result_json`, `error_code`, `error_message`, `applied_at`, `created_at`, `updated_at`, `completed_at`).
- **API Endpoints (`apps/worker/src/index.ts`):**
  - `POST /api/boards/:boardId/ai/jobs` (requires `edit` permission; enforces 10 jobs/60s rate limit -> `429`).
  - `GET /api/boards/:boardId/ai/jobs/:jobId` (polls job status/preview).
  - `POST /api/boards/:boardId/ai/jobs/:jobId/apply` (detects stale board version `409` unless `force: true`, prevents duplicate apply `409`, and records `applied_at`).
- **Yjs Mutation (`packages/shared/src/yjs-objects.ts` -> `applyAiProposalToDoc`):**
  - Applies clustering (creates `frame` containers and moves selected stickies), text-to-diagram (creates `rect`/`ellipse` nodes and edge-clipped `connector` arrows), and board summary (creates a summary `frame` + `sticky` action-item notes) inside a single `LOCAL_EDIT_ORIGIN` Yjs transaction.
  - All generated objects are ordinary editable Yjs canvas objects that sync in real time, persist in Durable Object SQLite, and support `Ctrl+Z` / `Ctrl+Shift+Z` undo/redo.

## Verification

- Automated tests (`tests/ai-facilitator.test.ts` + full suite): **9 test files, 39/39 tests passed**.
- Two-browser Chrome CDP verification (with `StubAiProvider`, `providerMode: 'stub'`):
  - Viewer received `403` on `POST /api/boards/:boardId/ai/jobs`.
  - Owner ran **Cluster Selected Stickies** (3 -> 5 objects), **Generate Diagram** (5 -> 10 objects), and **Summarize Board & Action Items** (10 -> 13 objects).
  - Browser 2 (Editor) received all 13 objects live without reload.
  - `Ctrl+Z` reverted the AI summary (13 -> 10 objects) and `Ctrl+Shift+Z` restored it (10 -> 13 objects).
  - Browser 1 page reload persisted all 13 objects; zero console/runtime errors in either browser.
