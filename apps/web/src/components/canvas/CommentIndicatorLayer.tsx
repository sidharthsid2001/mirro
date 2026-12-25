import { memo, useMemo } from 'react';
import { Layer } from 'react-konva';
import type { CanvasObject, Point } from '@mirro/shared';
import type { CanvasLod, ViewportState } from '../../lib/viewport';
import { CommentIndicatorBadge } from './CommentIndicatorBadge';

interface CommentIndicatorLayerProps {
  objects: CanvasObject[];
  viewport: ViewportState;
  lod: CanvasLod;
  commentCounts: Record<string, number>;
  onOpenComments?: (objectId: string) => void;
}

export function getCommentBadgePosition(obj: CanvasObject): Point {
  if (obj.type === 'connector') {
    return {
      x: (obj.startPoint.x + obj.endPoint.x) / 2,
      y: (obj.startPoint.y + obj.endPoint.y) / 2 - 12,
    };
  }
  const rightX = Math.max(obj.x, obj.x + obj.w) - 6;
  const topY = Math.min(obj.y, obj.y + obj.h) + (obj.type === 'frame' ? -8 : -2);
  return { x: rightX, y: topY };
}

export const CommentIndicatorLayer = memo(function CommentIndicatorLayer({
  objects,
  viewport,
  lod,
  commentCounts,
  onOpenComments,
}: CommentIndicatorLayerProps) {
  const commentedEntries = useMemo(() => {
    const keys = Object.keys(commentCounts);
    if (keys.length === 0) {
      return [];
    }
    const entries: Array<{ obj: CanvasObject; count: number; pos: Point }> = [];
    for (let i = 0; i < objects.length; i++) {
      const obj = objects[i]!;
      const count = commentCounts[obj.id] ?? 0;
      if (count > 0) {
        entries.push({ obj, count, pos: getCommentBadgePosition(obj) });
      }
    }
    return entries;
  }, [objects, commentCounts]);

  if (commentedEntries.length === 0) {
    return null;
  }

  return (
    <Layer
      x={viewport.x}
      y={viewport.y}
      scaleX={viewport.zoom}
      scaleY={viewport.zoom}
      name="comment-indicator-layer"
    >
      {commentedEntries.map(({ obj, count, pos }) => (
        <CommentIndicatorBadge
          key={obj.id}
          objectId={obj.id}
          x={pos.x}
          y={pos.y}
          count={count}
          lod={lod}
          onOpenComments={onOpenComments}
        />
      ))}
    </Layer>
  );
});
