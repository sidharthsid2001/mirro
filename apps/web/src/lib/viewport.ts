import type { Point } from '@mirro/shared';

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
