# Phase 4 Implementation & Verification Notes

## Durable Persistence, Snapshots & Crash-Safe Compaction

- **Update Log (`board_updates`):** Every accepted `Y.Doc` update (browser WS or REST API) is persisted synchronously in Durable Object SQLite before broadcast.
- **Snapshot Table (`board_snapshots`):** Stores full-state Yjs updates (`Y.encodeStateAsUpdate`), state vectors (`Y.encodeStateVector`), SHA-256 checksums, `schema_version`, `covered_update_id`, `kind` (`automatic` | `manual`), `status` (`pending` | `ready` | `failed`), `label`, `created_by`, and `created_at`.
- **Automatic Policy:** Triggers non-blocking compaction via `ctx.waitUntil` at `25` pending updates or `65,536` pending bytes, retaining the latest `5` ready automatic snapshots while never pruning `manual` named versions.
- **Three-Stage Crash-Safe Compaction:**
  1. **Stage A:** Insert snapshot as `'pending'` without deleting updates.
  2. **Stage B:** Read back snapshot, verify SHA-256 checksum, decode into a temporary `Y.Doc`, and verify `Y.encodeStateVector` matches.
  3. **Stage C:** Inside `ctx.storage.transactionSync`, promote `'pending'` -> `'ready'` and delete only `board_updates` with `id <= covered_update_id` (preserving any newer updates).
- **Reconstruction (`reconstructDoc`):** Applies the newest verified `'ready'` snapshot and replays `board_updates WHERE id > covered_update_id`. Legacy Phase 1–3 boards without snapshots reconstruct cleanly from `board_updates`. Corrupted compacted snapshots fail loudly (`500`) rather than silently returning an empty board.

## Version History & Restore API

- `GET /api/boards/:boardId/snapshots` (`read`) — returns metadata only (no binary payloads).
- `POST /api/boards/:boardId/snapshots` (`edit`) — saves a named `'manual'` version.
- `POST /api/boards/:boardId/snapshots/:snapshotId/restore` (`edit`) — saves a pre-restore safety checkpoint, reconstructs the historical objects in a temporary `Y.Doc`, and applies `replaceCanvasObjects` in a single Yjs transaction on the active `Y.Doc` so all connected browsers update live.
- `GET /api/boards/:boardId/diagnostics` (`read`) — returns update/snapshot counts and byte totals without exposing board content or payloads.

## Verification & Performance

- **Automated Tests:** 7 test files, **34/34 tests passed** (`tests/persistence-history.test.ts` covers legacy migration, 6-type snapshots, 5-point compaction fault injection, corrupted-snapshot fail-loudly guard, version history permissions, live WS restore + safety checkpoint, and 2,000-object DO benchmark).
- **2,000-Object DO Benchmark (Windows, Node `v26.15.1`, Miniflare/workerd):**
  - `snapshot + compact`: `11.0ms`, `624,379` bytes
  - `DO restart + GET /objects`: `293.0ms` (well under the `2,000ms` target)
- **Browser Verification:** Two independent headless Chrome sessions (`editor` & `viewer`) verified saving `"Initial Plan"`, `403` viewer rejection, restoring `"Initial Plan"` with live update across both browsers (`2 objects` -> `1 object` without refresh), and reload persistence with `0` console errors.
