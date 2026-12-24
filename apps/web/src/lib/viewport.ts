import type { CanvasObject, Point } from '@mirro/shared';

export interface ViewportState {
  x: number;
  y: number;
  zoom: number;
}

export interface StageSize {
  width: number;
  height: number;
}

export interface WorldBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 4;
export const DEFAULT_VIEWPORT: ViewportState = { x: 0, y: 0, zoom: 1 };
export const DEFAULT_VIEWPORT_OVERSCAN_PX = 200;

export type CanvasLod = 'full' | 'simplified' | 'overview';
export const LOD_SIMPLIFIED_ZOOM_THRESHOLD = 0.45;
export const LOD_OVERVIEW_ZOOM_THRESHOLD = 0.25;

export function getCanvasLod(zoom: number): CanvasLod {
  if (zoom < LOD_OVERVIEW_ZOOM_THRESHOLD) {
    return 'overview';
  }
  if (zoom < LOD_SIMPLIFIED_ZOOM_THRESHOLD) {
    return 'simplified';
  }
  return 'full';
}

export function clampZoom(zoom: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

export function screenToWorld(screen: Point, viewport: ViewportState): Point {
  return {
    x: (screen.x - viewport.x) / viewport.zoom,
    y: (screen.y - viewport.y) / viewport.zoom,
  };
}

export function worldToScreen(world: Point, viewport: ViewportState): Point {
  return {
    x: world.x * viewport.zoom + viewport.x,
    y: world.y * viewport.zoom + viewport.y,
  };
}

/**
 * Computes the visible world-space rectangle for the stage, expanded by `overscanPx` screen pixels
 * to prevent objects from popping in at viewport edges during panning and zooming.
 */
export function computeVisibleWorldBounds(
  viewport: ViewportState,
  stage: StageSize,
  overscanPx = DEFAULT_VIEWPORT_OVERSCAN_PX,
): WorldBounds {
  const safeZoom = clampZoom(viewport.zoom);
  const safeViewport: ViewportState = { x: viewport.x, y: viewport.y, zoom: safeZoom };
  const topLeft = screenToWorld({ x: -overscanPx, y: -overscanPx }, safeViewport);
  const bottomRight = screenToWorld(
    { x: stage.width + overscanPx, y: stage.height + overscanPx },
    safeViewport,
  );
  return {
    minX: Math.min(topLeft.x, bottomRight.x),
    minY: Math.min(topLeft.y, bottomRight.y),
    maxX: Math.max(topLeft.x, bottomRight.x),
    maxY: Math.max(topLeft.y, bottomRight.y),
  };
}

/**
 * Returns normalized world-space bounds for any canvas object, accounting for negative dimensions,
 * connector endpoints, frame title tabs, and non-zero rotation.
 */
export function getNormalizedObjectBounds(obj: CanvasObject): WorldBounds {
  if (obj.type === 'connector') {
    const pad = Math.max(12, obj.strokeWidth + 8);
    return {
      minX: Math.min(obj.startPoint.x, obj.endPoint.x) - pad,
      minY: Math.min(obj.startPoint.y, obj.endPoint.y) - pad,
      maxX: Math.max(obj.startPoint.x, obj.endPoint.x) + pad,
      maxY: Math.max(obj.startPoint.y, obj.endPoint.y) + pad,
    };
  }

  let minX = Math.min(obj.x, obj.x + obj.w);
  let maxX = Math.max(obj.x, obj.x + obj.w);
  let minY = Math.min(obj.y, obj.y + obj.h);
  let maxY = Math.max(obj.y, obj.y + obj.h);

  // Frame title tab renders 28px above the frame box
  if (obj.type === 'frame') {
    minY -= 32;
  }

  if (obj.rotation % 360 !== 0) {
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const halfDiag = Math.hypot(maxX - minX, maxY - minY) / 2;
    minX = cx - halfDiag;
    maxX = cx + halfDiag;
    minY = cy - halfDiag;
    maxY = cy + halfDiag;
  }

  return { minX, minY, maxX, maxY };
}

export function boundsIntersect(a: WorldBounds, b: WorldBounds): boolean {
  return a.maxX >= b.minX && a.minX <= b.maxX && a.maxY >= b.minY && a.minY <= b.maxY;
}

/**
 * Pure rendering filter: returns only objects intersecting `visibleBounds` or explicitly pinned
 * (selected, actively edited, or dragged). Never mutates the underlying Yjs/store collection.
 */
export function cullObjectsForViewport(
  objects: readonly CanvasObject[],
  visibleBounds: WorldBounds,
  pinnedIds?: ReadonlySet<string>,
): CanvasObject[] {
  const result: CanvasObject[] = [];
  for (let i = 0; i < objects.length; i++) {
    const obj = objects[i]!;
    if (pinnedIds?.has(obj.id) || boundsIntersect(getNormalizedObjectBounds(obj), visibleBounds)) {
      result.push(obj);
    }
  }
  return result;
}

/**
 * Zooms smoothly while keeping the world point under `anchorScreen` stationary on screen.
 */
export function zoomAtPoint(
  viewport: ViewportState,
  anchorScreen: Point,
  nextZoomRaw: number,
): ViewportState {
  const nextZoom = clampZoom(nextZoomRaw);
  const worldAnchor = screenToWorld(anchorScreen, viewport);
  return {
    zoom: nextZoom,
    x: anchorScreen.x - worldAnchor.x * nextZoom,
    y: anchorScreen.y - worldAnchor.y * nextZoom,
  };
}

/**
 * Computes a viewport that centers and fits `bounds` within `stage` with padding.
 */
export function fitViewportToBounds(
  bounds: WorldBounds | null,
  stage: StageSize,
  padding = 64,
): ViewportState {
  if (!bounds || stage.width <= 0 || stage.height <= 0) {
    return DEFAULT_VIEWPORT;
  }
  const contentW = Math.max(1, bounds.maxX - bounds.minX);
  const contentH = Math.max(1, bounds.maxY - bounds.minY);
  const availW = Math.max(1, stage.width - padding * 2);
  const availH = Math.max(1, stage.height - padding * 2);
  const zoom = clampZoom(Math.min(availW / contentW, availH / contentH, 1.5));
  const centerX = (bounds.minX + bounds.maxX) / 2;
  const centerY = (bounds.minY + bounds.maxY) / 2;

  return {
    zoom,
    x: stage.width / 2 - centerX * zoom,
    y: stage.height / 2 - centerY * zoom,
  };
}
