import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { CanvasObjectSchema, type StickyNote } from '@mirro/shared';
import {
  LOCAL_EDIT_ORIGIN,
  computeBoardBounds,
  createCanvasObject,
  deleteCanvasObjects,
  getLegacyNotesMap,
  getObjectsMap,
  migrateLegacyNotesToObjects,
  readCanvasObjects,
  updateCanvasObject,
} from '../apps/web/src/lib/board-store';
import {
  fitViewportToBounds,
  screenToWorld,
  worldToScreen,
  zoomAtPoint,
} from '../apps/web/src/lib/viewport';

function syncDocs(a: Y.Doc, b: Y.Doc): void {
  const uA = Y.encodeStateAsUpdate(a);
  const uB = Y.encodeStateAsUpdate(b);
  Y.applyUpdate(b, uA, 'remote-ws');
  Y.applyUpdate(a, uB, 'remote-ws');
}

describe('Phase 2 object model, migration, CRDT, and viewport', () => {
  it('creates, validates, updates, and deletes all six object types', () => {
    const doc = new Y.Doc();
    const types = ['sticky', 'rect', 'ellipse', 'text', 'connector', 'frame'] as const;

    const created = types.map((type) => createCanvasObject(doc, { type, text: `Sample ${type}` }));
    const objects = readCanvasObjects(doc);

    expect(objects).toHaveLength(6);
    for (const obj of objects) {
      expect(() => CanvasObjectSchema.parse(obj)).not.toThrow();
    }

    // Update properties
    const rect = created[1]!;
    updateCanvasObject(doc, rect.id, { x: 400, y: 250, w: 220, h: 140, rotation: 15 });
    const updatedRect = readCanvasObjects(doc).find((o) => o.id === rect.id);
    expect(updatedRect).toMatchObject({ x: 400, y: 250, w: 220, h: 140, rotation: 15 });

    // Reject malformed object
    expect(() =>
      CanvasObjectSchema.parse({
        id: 'bad',
        type: 'rect',
        x: 0,
        y: 0,
        w: -10,
        h: 50,
        text: '',
        updatedAt: Date.now(),
      }),
    ).toThrow();

    deleteCanvasObjects(doc, [rect.id]);
    expect(readCanvasObjects(doc).find((o) => o.id === rect.id)).toBeUndefined();
  });

  it('migrates Phase 1 legacy notes idempotently without losing data or duplicating', () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();

    const legacyNote: StickyNote = {
      id: 'legacy-1',
      type: 'sticky',
      x: 50,
      y: 60,
      w: 210,
      h: 150,
      text: 'Phase 1 Note',
      color: '#fef08a',
      fontSize: 15,
      rotation: 0,
      zIndex: 0,
      updatedAt: 1000,
    };

    getLegacyNotesMap(docA).set('legacy-1', legacyNote);
    syncDocs(docA, docB);

    // Both clients run migration concurrently
    expect(migrateLegacyNotesToObjects(docA)).toBe(1);
    expect(migrateLegacyNotesToObjects(docB)).toBe(1);
    syncDocs(docA, docB);

    // Idempotent second run
    expect(migrateLegacyNotesToObjects(docA)).toBe(0);

    const objsA = readCanvasObjects(docA);
    const objsB = readCanvasObjects(docB);
    expect(objsA).toHaveLength(1);
    expect(objsB).toHaveLength(1);
    expect(objsA[0]).toMatchObject({ id: 'legacy-1', type: 'sticky', text: 'Phase 1 Note' });
    // Legacy map preserved
    expect(getLegacyNotesMap(docA).has('legacy-1')).toBe(true);
  });

  it('merges concurrent property updates on the same object without overwriting', () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();

    const sticky = createCanvasObject(docA, { type: 'sticky', x: 100, y: 100, text: 'Initial' });
    syncDocs(docA, docB);

    // Client A moves position; Client B changes color and text concurrently
    updateCanvasObject(docA, sticky.id, { x: 320, y: 240 });
    updateCanvasObject(docB, sticky.id, { color: '#bfdbfe', text: 'Updated concurrently' });

    syncDocs(docA, docB);

    const mergedA = readCanvasObjects(docA)[0]!;
    const mergedB = readCanvasObjects(docB)[0]!;
    expect(mergedA).toMatchObject({
      x: 320,
      y: 240,
      color: '#bfdbfe',
      text: 'Updated concurrently',
    });
    expect(mergedB).toEqual(mergedA);
  });

  it('keeps connected connector endpoints synchronized when shapes move and detaches on delete', () => {
    const doc = new Y.Doc();
    const box1 = createCanvasObject(doc, { type: 'rect', x: 0, y: 0, w: 100, h: 100 });
    const box2 = createCanvasObject(doc, { type: 'rect', x: 300, y: 0, w: 100, h: 100 });
    const conn = createCanvasObject(doc, {
      type: 'connector',
      startPoint: { x: 50, y: 50 },
      endPoint: { x: 350, y: 50 },
      startObjectId: box1.id,
      endObjectId: box2.id,
    });

    updateCanvasObject(doc, box2.id, { x: 500, y: 200 });
    const updatedConn = readCanvasObjects(doc).find((o) => o.id === conn.id);
    expect(updatedConn?.type).toBe('connector');
    if (updatedConn?.type === 'connector') {
      // Edge-clipped to box2's perimeter (x: 500..600, y: 200..300) rather than center (550, 250).
      expect(updatedConn.endPoint.x).toBeGreaterThanOrEqual(500);
      expect(updatedConn.endPoint.x).toBeLessThanOrEqual(600);
      expect(updatedConn.endPoint.y).toBeGreaterThanOrEqual(200);
      expect(updatedConn.endPoint.y).toBeLessThanOrEqual(300);
      expect(
        updatedConn.endPoint.x === 500 ||
          updatedConn.endPoint.x === 600 ||
          updatedConn.endPoint.y === 200 ||
          updatedConn.endPoint.y === 300,
      ).toBe(true);
    }

    deleteCanvasObjects(doc, [box2.id]);
    const detachedConn = readCanvasObjects(doc).find((o) => o.id === conn.id);
    if (detachedConn?.type === 'connector') {
      expect(detachedConn.endObjectId).toBeNull();
    }
  });

  it('isolates per-user UndoManager from remote edits and propagates undo/redo', () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const undoA = new Y.UndoManager(getObjectsMap(docA), {
      trackedOrigins: new Set([LOCAL_EDIT_ORIGIN]),
      captureTimeout: 0,
    });

    const localObj = createCanvasObject(docA, { type: 'rect', x: 10, y: 10 });
    syncDocs(docA, docB);

    // Remote client creates an object; should NOT enter A's undo stack
    const remoteObj = createCanvasObject(docB, { type: 'ellipse', x: 200, y: 200 });
    syncDocs(docA, docB);

    expect(readCanvasObjects(docA)).toHaveLength(2);
    expect(undoA.canUndo()).toBe(true);

    undoA.undo();
    syncDocs(docA, docB);

    // Only localObj is undone; remoteObj stays!
    const remaining = readCanvasObjects(docB);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.id).toBe(remoteObj.id);

    undoA.redo();
    syncDocs(docA, docB);
    expect(readCanvasObjects(docB).some((o) => o.id === localObj.id)).toBe(true);

    undoA.destroy();
  });

  it('transforms viewport coordinates accurately around pointer zoom and fit-to-content', () => {
    const vp = { x: 120, y: -40, zoom: 1.5 };
    const screen = { x: 450, y: 310 };
    const world = screenToWorld(screen, vp);
    expect(worldToScreen(world, vp)).toEqual(screen);

    const zoomed = zoomAtPoint(vp, screen, 2.5);
    const worldAfterZoom = screenToWorld(screen, zoomed);
    expect(worldAfterZoom.x).toBeCloseTo(world.x, 6);
    expect(worldAfterZoom.y).toBeCloseTo(world.y, 6);

    const fitted = fitViewportToBounds(
      { minX: 0, minY: 0, maxX: 1000, maxY: 500 },
      { width: 800, height: 600 },
      50,
    );
    expect(fitted.zoom).toBeCloseTo(0.7, 5);
  });

  it('loads and parses a 2,000-object board fixture in well under 2 seconds', () => {
    const sourceDoc = new Y.Doc();
    const types = ['sticky', 'rect', 'ellipse', 'text', 'frame'] as const;

    sourceDoc.transact(() => {
      for (let i = 0; i < 2000; i++) {
        createCanvasObject(sourceDoc, {
          id: `perf-${i}`,
          type: types[i % types.length]!,
          x: (i % 50) * 240,
          y: Math.floor(i / 50) * 180,
          text: `Item ${i}`,
        });
      }
    }, LOCAL_EDIT_ORIGIN);

    const encoded = Y.encodeStateAsUpdate(sourceDoc);

    const startMs = performance.now();
    const targetDoc = new Y.Doc();
    Y.applyUpdate(targetDoc, encoded, 'remote-ws');
    const objects = readCanvasObjects(targetDoc);
    const bounds = computeBoardBounds(objects);
    const elapsedMs = performance.now() - startMs;

    expect(objects).toHaveLength(2000);
    expect(bounds).not.toBeNull();
    expect(elapsedMs).toBeLessThan(2000);
    console.info(
      `[Benchmark] 2,000-object Y.Doc apply + parse + bounds: ${elapsedMs.toFixed(2)}ms`,
    );
  });

  it('persists and syncs edited text/title across all editable object types', () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();

    const rect = createCanvasObject(docA, { type: 'rect' });
    const sticky = createCanvasObject(docA, { type: 'sticky' });
    const ellipse = createCanvasObject(docA, { type: 'ellipse' });
    const textObj = createCanvasObject(docA, { type: 'text' });
    const frame = createCanvasObject(docA, { type: 'frame' });

    expect(textObj.text).toBe('Double-click to edit');

    updateCanvasObject(docA, rect.id, { text: 'Mirro collaborative whiteboard' });
    updateCanvasObject(docA, sticky.id, { text: 'Sticky updated' });
    updateCanvasObject(docA, ellipse.id, { text: 'Ellipse updated' });
    updateCanvasObject(docA, textObj.id, { text: 'Standalone updated' });
    updateCanvasObject(docA, frame.id, { title: 'Updated Frame' });

    syncDocs(docA, docB);

    const objsA = readCanvasObjects(docA);
    const objsB = readCanvasObjects(docB);
    expect(objsA.find((o) => o.id === rect.id)?.text).toBe('Mirro collaborative whiteboard');
    expect(objsB.find((o) => o.id === rect.id)?.text).toBe('Mirro collaborative whiteboard');
    expect(objsB.find((o) => o.id === sticky.id)?.text).toBe('Sticky updated');
    expect(objsB.find((o) => o.id === ellipse.id)?.text).toBe('Ellipse updated');
    expect(objsB.find((o) => o.id === textObj.id)?.text).toBe('Standalone updated');
    const syncedFrame = objsB.find((o) => o.id === frame.id);
    expect(syncedFrame?.type === 'frame' ? syncedFrame.title : '').toBe('Updated Frame');
  });
});
