import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { CanvasObject } from '@mirro/shared';
import { createCanvasObject, readCanvasObjects } from '../apps/web/src/lib/board-store';
import {
  LOD_OVERVIEW_ZOOM_THRESHOLD,
  LOD_SIMPLIFIED_ZOOM_THRESHOLD,
  computeVisibleWorldBounds,
  cullObjectsForViewport,
  getCanvasLod,
  getNormalizedObjectBounds,
  screenToWorld,
  worldToScreen,
  zoomAtPoint,
} from '../apps/web/src/lib/viewport';

function makeRect(id: string, x: number, y: number, w: number, h: number): CanvasObject {
  return {
    id,
    type: 'rect',
    x,
    y,
    w,
    h,
    rotation: 0,
    fill: '#dbeafe',
    stroke: '#2563eb',
    strokeWidth: 2,
    text: '',
    createdBy: 'test',
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeConnector(id: string, x1: number, y1: number, x2: number, y2: number): CanvasObject {
  return {
    id,
    type: 'connector',
    x: Math.min(x1, x2),
    y: Math.min(y1, y2),
    w: Math.max(1, Math.abs(x2 - x1)),
    h: Math.max(1, Math.abs(y2 - y1)),
    rotation: 0,
    startPoint: { x: x1, y: y1 },
    endPoint: { x: x2, y: y2 },
    startObjectId: null,
    endObjectId: null,
    stroke: '#334155',
    strokeWidth: 2,
    arrowEnd: true,
    createdBy: 'test',
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('G2 Viewport Culling & Coordinate Transforms', () => {
  it('converts screen/world coordinates accurately under pan and zoom', () => {
    const vp = { x: 200, y: -100, zoom: 2 };
    const world = screenToWorld({ x: 300, y: 100 }, vp);
    expect(world).toEqual({ x: 50, y: 100 });
    expect(worldToScreen(world, vp)).toEqual({ x: 300, y: 100 });

    const zoomed = zoomAtPoint(vp, { x: 400, y: 300 }, 3);
    const anchorBefore = screenToWorld({ x: 400, y: 300 }, vp);
    const anchorAfter = screenToWorld({ x: 400, y: 300 }, zoomed);
    expect(anchorAfter.x).toBeCloseTo(anchorBefore.x, 6);
    expect(anchorAfter.y).toBeCloseTo(anchorBefore.y, 6);
  });

  it('includes intersecting objects, overscan margin objects, and excludes far off-screen objects', () => {
    const viewport = { x: 0, y: 0, zoom: 1 };
    const stage = { width: 1000, height: 600 };
    const bounds = computeVisibleWorldBounds(viewport, stage, 200);
    expect(bounds).toEqual({ minX: -200, minY: -200, maxX: 1200, maxY: 800 });

    const inside = makeRect('inside', 100, 100, 150, 100);
    const inOverscan = makeRect('overscan', -180, 100, 50, 50);
    const edgeTouch = makeRect('edge', 1200, 300, 100, 100);
    const farOutside = makeRect('outside', 1500, 1500, 200, 150);

    const visible = cullObjectsForViewport([inside, inOverscan, edgeTouch, farOutside], bounds);
    expect(visible.map((o) => o.id)).toEqual(['inside', 'overscan', 'edge']);
  });

  it('normalizes negative widths/heights and keeps connectors crossing the viewport', () => {
    const negRect = makeRect('neg', 500, 500, -150, -100);
    expect(getNormalizedObjectBounds(negRect)).toEqual({
      minX: 350,
      minY: 400,
      maxX: 500,
      maxY: 500,
    });

    const bounds = computeVisibleWorldBounds(
      { x: 0, y: 0, zoom: 1 },
      { width: 800, height: 600 },
      0,
    );
    const crossingConnector = makeConnector('conn-cross', -500, 300, 1200, 300);
    const outsideConnector = makeConnector('conn-out', -500, -200, 1200, -200);

    const visible = cullObjectsForViewport([negRect, crossingConnector, outsideConnector], bounds);
    expect(visible.map((o) => o.id)).toEqual(['neg', 'conn-cross']);
  });

  it('always keeps pinned/selected off-screen objects and never removes off-screen objects from Y.Doc', () => {
    const doc = new Y.Doc();
    const onScreen = createCanvasObject(doc, { type: 'sticky', x: 100, y: 100, text: 'Visible' });
    const offScreen = createCanvasObject(doc, {
      type: 'sticky',
      x: 5000,
      y: 5000,
      text: 'Offscreen',
    });

    const allObjects = readCanvasObjects(doc);
    expect(allObjects).toHaveLength(2);

    const bounds = computeVisibleWorldBounds(
      { x: 0, y: 0, zoom: 1 },
      { width: 800, height: 600 },
      50,
    );
    expect(cullObjectsForViewport(allObjects, bounds).map((o) => o.id)).toEqual([onScreen.id]);

    // Pinned (selected/edited) off-screen object stays rendered
    const pinned = new Set([offScreen.id]);
    expect(cullObjectsForViewport(allObjects, bounds, pinned).map((o) => o.id)).toEqual([
      onScreen.id,
      offScreen.id,
    ]);

    // Underlying Y.Doc still retains both objects
    expect(readCanvasObjects(doc).map((o) => o.id)).toEqual([onScreen.id, offScreen.id]);
  });

  it('selects zoom-aware LOD levels around explicit thresholds', () => {
    expect(getCanvasLod(1)).toBe('full');
    expect(getCanvasLod(LOD_SIMPLIFIED_ZOOM_THRESHOLD)).toBe('full');
    expect(getCanvasLod(LOD_SIMPLIFIED_ZOOM_THRESHOLD - 0.01)).toBe('simplified');
    expect(getCanvasLod(LOD_OVERVIEW_ZOOM_THRESHOLD)).toBe('simplified');
    expect(getCanvasLod(LOD_OVERVIEW_ZOOM_THRESHOLD - 0.01)).toBe('overview');
    expect(getCanvasLod(0.1)).toBe('overview');
  });
});
