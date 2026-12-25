import { memo } from 'react';
import { Circle, Group, Rect, Text } from 'react-konva';
import type { CanvasLod } from '../../lib/viewport';

interface CommentIndicatorBadgeProps {
  objectId: string;
  x: number;
  y: number;
  count: number;
  lod: CanvasLod;
  onOpenComments?: (objectId: string) => void;
}

export const CommentIndicatorBadge = memo(function CommentIndicatorBadge({
  objectId,
  x,
  y,
  count,
  lod,
  onOpenComments,
}: CommentIndicatorBadgeProps) {
  if (count <= 0) {
    return null;
  }

  const label = count > 99 ? '99+' : String(count);
  const pillWidth = Math.max(22, label.length * 7 + 14);

  return (
    <Group
      name="comment-indicator"
      x={x}
      y={y}
      onClick={(e) => {
        e.cancelBubble = true;
        onOpenComments?.(objectId);
      }}
      onTap={(e) => {
        e.cancelBubble = true;
        onOpenComments?.(objectId);
      }}
    >
      {lod === 'overview' ? (
        <Circle
          x={6}
          y={6}
          radius={7}
          fill="#2563eb"
          stroke="#ffffff"
          strokeWidth={1.5}
          perfectDrawEnabled={false}
        />
      ) : (
        <>
          <Rect
            x={-pillWidth / 2}
            y={-10}
            width={pillWidth}
            height={20}
            fill="#2563eb"
            stroke="#ffffff"
            strokeWidth={1.5}
            cornerRadius={10}
            perfectDrawEnabled={false}
          />
          <Text
            x={-pillWidth / 2}
            y={-6}
            width={pillWidth}
            height={14}
            text={label}
            fontSize={11}
            fontStyle="bold"
            fontFamily="system-ui, -apple-system, sans-serif"
            fill="#ffffff"
            align="center"
            listening={false}
          />
        </>
      )}
    </Group>
  );
});
