import { memo } from 'react';
import { Group, Rect, Text } from 'react-konva';
import type { TextObject } from '@mirro/shared';
import type { ObjectRenderProps } from './StickyNoteObject';

export const TextObjectView = memo(function TextObjectView({
  obj,
  isSelected,
  draggable,
  lod = 'full',
  onSelect,
  onDragEnd,
  onTransformEnd,
  onStartEdit,
}: ObjectRenderProps<TextObject>) {
  const compactOverview = lod === 'overview' && !isSelected;
  return (
    <Group
      id={obj.id}
      x={obj.x}
      y={obj.y}
      width={obj.w}
      height={obj.h}
      rotation={obj.rotation}
      draggable={draggable}
      onClick={(e) => {
        e.cancelBubble = true;
        onSelect(obj.id, e.evt.shiftKey);
      }}
      onTap={(e) => {
        e.cancelBubble = true;
        onSelect(obj.id, false);
      }}
      onDblClick={(e) => {
        e.cancelBubble = true;
        onStartEdit(obj.id);
      }}
      onDragEnd={(e) => onDragEnd(obj.id, e.target.x(), e.target.y())}
      onTransformEnd={(e) => onTransformEnd(obj.id, e.target)}
    >
      {isSelected && (
        <Rect
          width={obj.w}
          height={obj.h}
          stroke="#2563eb"
          strokeWidth={1}
          dash={[4, 4]}
          fill="rgba(37, 99, 235, 0.04)"
        />
      )}
      {compactOverview ? (
        <Rect
          x={4}
          y={Math.max(4, obj.h / 2 - 4)}
          width={Math.max(20, obj.w - 8)}
          height={8}
          fill={obj.color}
          opacity={0.45}
          cornerRadius={4}
          perfectDrawEnabled={false}
        />
      ) : (
        <Text
          x={4}
          y={4}
          width={Math.max(20, obj.w - 8)}
          height={Math.max(20, obj.h - 8)}
          text={obj.text || 'Text'}
          fontSize={obj.fontSize}
          fontFamily="system-ui, -apple-system, sans-serif"
          fill={obj.color}
          wrap="word"
        />
      )}
    </Group>
  );
});
