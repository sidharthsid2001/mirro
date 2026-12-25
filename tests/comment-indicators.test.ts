import { describe, expect, it } from 'vitest';
import type { CanvasObject } from '@mirro/shared';
import { getCommentBadgePosition } from '../apps/web/src/components/canvas/CommentIndicatorLayer';
import { computeVisibleWorldBounds, cullObjectsForViewport } from '../apps/web/src/lib/viewport';

function makeSticky(id: string, x: number, y: number, w = 200, h = 150): CanvasObject {
  return {
    id,
    type: 'sticky',
    x,
    y,
    w,
    h,
    rotation: 0,
    color: '#fef08a',
    fontSize: 16,
    text: 'Test',
    createdBy: 'test',
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('CommentIndicatorLayer positioning and culling', () => {
  it('computes top-right badge positions for shapes, frames, and connector midpoints', () => {
    const sticky = makeSticky('s1', 100, 120, 200, 150);
    expect(getCommentBadgePosition(sticky)).toEqual({ x: 294, y: 118 });

    // Negative dimensions normalize to top-right
    const negRect: CanvasObject = {
      id: 'r1',
      type: 'rect',
      x: 400,
      y: 300,
      w: -150,
      h: -100,
      rotation: 0,
      fill: '#dbeafe',
      stroke: '#2563eb',
      strokeWidth: 2,
      text: '',
      createdBy: 'test',
      createdAt: 1,
      updatedAt: 1,
    };
    expect(getCommentBadgePosition(negRect)).toEqual({ x: 394, y: 198 });

    const frame: CanvasObject = {
      id: 'f1',
      type: 'frame',
      x: 50,
      y: 80,
      w: 500,
      h: 400,
      rotation: 0,
      fill: 'rgba(241, 245, 249, 0.45)',
      stroke: '#94a3b8',
      strokeWidth: 2,
      title: 'Frame',
      createdBy: 'test',
      createdAt: 1,
      updatedAt: 1,
    };
    expect(getCommentBadgePosition(frame)).toEqual({ x: 544, y: 72 });

    const connector: CanvasObject = {
      id: 'c1',
      type: 'connector',
      x: 100,
      y: 100,
      w: 200,
      h: 100,
      rotation: 0,
      startPoint: { x: 100, y: 100 },
      endPoint: { x: 300, y: 200 },
      startObjectId: null,
      endObjectId: null,
      stroke: '#334155',
      strokeWidth: 2,
      arrowEnd: true,
      createdBy: 'test',
      createdAt: 1,
      updatedAt: 1,
    };
    expect(getCommentBadgePosition(connector)).toEqual({ x: 200, y: 138 });
  });

  it('culls off-screen commented objects and associates counts only with commented visible objects', () => {
    const onScreenCommented = makeSticky('vis-1', 100, 100);
    const onScreenUncommented = makeSticky('vis-2', 350, 100);
    const offScreenCommented = makeSticky('off-1', 5000, 5000);

    const bounds = computeVisibleWorldBounds(
      { x: 0, y: 0, zoom: 1 },
      { width: 1000, height: 600 },
      100,
    );
    const visible = cullObjectsForViewport(
      [onScreenCommented, onScreenUncommented, offScreenCommented],
      bounds,
    );
    const commentCounts: Record<string, number> = {
      'vis-1': 3,
      'off-1': 5,
    };

    const activeBadges = visible
      .filter((o) => (commentCounts[o.id] ?? 0) > 0)
      .map((o) => ({ id: o.id, count: commentCounts[o.id]! }));

    expect(activeBadges).toEqual([{ id: 'vis-1', count: 3 }]);
  });
});
