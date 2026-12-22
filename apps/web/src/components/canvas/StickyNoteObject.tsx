import { memo } from 'react';
import { Group, Rect, Text } from 'react-konva';
import type Konva from 'konva';
import type { StickyNote } from '@mirro/shared';

export interface ObjectRenderProps<T> {
  obj: T;
  isSelected: boolean;
  draggable: boolean;
  onSelect: (id: string, additive: boolean) => void;
  onDragEnd: (id: string, x: number, y: number) => void;
  onTransformEnd: (id: string, node: Konva.Node) => void;
  onStartEdit: (id: string) => void;
}

export const StickyNoteObject = memo(function StickyNoteObject({
  obj,
  isSelected,
  draggable,
  onSelect,
  onDragEnd,
  onTransformEnd,
  onStartEdit,
}: ObjectRenderProps<StickyNote>) {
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
        fill={obj.color}
        cornerRadius={8}
        stroke={isSelected ? '#2563eb' : 'rgba(15, 23, 42, 0.16)'}
        strokeWidth={isSelected ? 2 : 1}
        shadowColor="rgba(15, 23, 42, 0.14)"
        shadowBlur={10}
        shadowOffsetY={4}
      />
      <Text
        x={12}
        y={12}
        width={Math.max(20, obj.w - 24)}
        height={Math.max(20, obj.h - 24)}
        text={obj.text || 'Double-click to write...'}
        fontSize={obj.fontSize}
        fontFamily="system-ui, -apple-system, sans-serif"
        fill={obj.text ? '#0f172a' : '#64748b'}
        wrap="word"
        ellipsis
      />
    </Group>
  );
});
