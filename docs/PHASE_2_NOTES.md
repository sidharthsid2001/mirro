# Phase 2 Core Infinite Whiteboard Notes

## Architecture & Key Decisions

- **Canvas Library:** `react-konva@19.3.2` + `konva@10.14.0` paired with `react@19.3.1`.
- **Component Structure (`apps/web/src/components/canvas/`):**
  - `CanvasViewport.tsx`: Responsive container (`ResizeObserver`), local `ViewportState` (`x`, `y`, `zoom`), pointer-anchored wheel zoom, Spacebar + drag pan, marquee selection, connector drawing, keyboard shortcuts, and positioned HTML `<textarea>` text editing overlay.
  - `CanvasStage.tsx` & `CanvasObjectLayer.tsx`: World-transformed Konva `Layer` with memoized components for all 6 object types (`sticky`, `rect`, `ellipse`, `text`, `connector`, `frame`).
  - `SelectionTransformer.tsx`: `Konva.Transformer` normalizing `scaleX`/`scaleY` back into canonical `w`/`h` on `transformEnd`.
  - `CollaboratorCursor.tsx`: Screen-space overlay layer rendering throttled (`requestAnimationFrame`) remote cursors and names.
  - `CanvasToolbar.tsx` & `CanvasContextMenu.tsx`: Tool selection, undo/redo controls, zoom controls, and contextual property editing.
- **Granular CRDT Model & Migration:** Migrated from plain objects in `notes` to `doc.getMap<Y.Map<unknown>>('objects')` with `Y.Text` for `text`. `migrateLegacyNotesToObjects` runs idempotently on IndexedDB/remote sync without deleting legacy `notes` records.
- **Undo/Redo:** `Y.UndoManager` scoped to `LOCAL_EDIT_ORIGIN` ensures remote updates never enter the local undo stack while undo/redo results synchronize to all peers.

## Performance Benchmark

- **Fixture:** 2,000 mixed objects (`sticky`, `rect`, `ellipse`, `text`, `frame`) created in `Y.Doc`, serialized with `Y.encodeStateAsUpdate`, applied to a fresh `Y.Doc`, parsed via `readCanvasObjects`, and bounded via `computeBoardBounds`.
- **Environment:** Windows, Node.js `v26.15.1`, Vitest `4.1.12`.
- **Measured Result:** `123.37ms` (well under the 2,000ms target). Note: live browser Konva canvas frame-rate at 2,000 objects should be profiled during Phase 7 hardening.

## Known Limitations

- Authentication, permissions enforcement, Evaluation API routes, comments, snapshot compaction, and AI facilitator are not yet implemented (Phases 3–6).
- Attached connectors (`startObjectId` or `endObjectId` set) follow their anchored shapes automatically and are intentionally not independently draggable; standalone connectors drag both endpoints together.

## Remediation 1 Updates

- **Sticky/Text Autofocus:** Creation auto-edit is deferred from `mouseDown` to `mouseUp` (`pendingEditIdRef`) with explicit `textarea.focus()` on mount so pointer release on `<canvas>` never steals focus (`stickyAutoFocus: true`, `textAutoFocus: true`).
- **Connector Layering, Routing & Drag:** Connectors render behind foreground shapes (`frames` -> `connectors` -> `shapes`), attach at shape perimeters (`clipPointToObjectEdge`) so lines do not cross centered shape labels and shapes remain selectable at their centers, and standalone connectors drag both endpoints together.
