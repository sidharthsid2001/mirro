import { memo } from 'react';
import { Group, Rect, Text } from 'react-konva';
import type { RectObject } from '@mirro/shared';
import type { ObjectRenderProps } from './StickyNoteObject';

export const RectangleObject = memo(function RectangleObject({
  obj,
  isSelected,
  draggable,
  onSelect,
  onDragEnd,
  onTransformEnd,
  onStartEdit,
}: ObjectRenderProps<RectObject>) {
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
      <Rect
        width={obj.w}
        height={obj.h}
        fill={obj.fill}
        stroke={isSelected ? '#2563eb' : obj.stroke}
        strokeWidth={obj.strokeWidth}
        cornerRadius={6}
      />
      {obj.text && (
        <Text
          x={10}
          y={10}
          width={Math.max(20, obj.w - 20)}
          height={Math.max(20, obj.h - 20)}
          text={obj.text}
          fontSize={14}
          fontFamily="system-ui, -apple-system, sans-serif"
          fill="#0f172a"
          align="center"
          verticalAlign="middle"
          wrap="word"
        />
      )}
    </Group>
  );
});
