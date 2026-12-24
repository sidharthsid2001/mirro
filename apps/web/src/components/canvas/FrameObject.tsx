import { memo } from 'react';
import { Group, Rect, Text } from 'react-konva';
import type { FrameObject } from '@mirro/shared';
import type { ObjectRenderProps } from './StickyNoteObject';

export const FrameObjectView = memo(function FrameObjectView({
  obj,
  isSelected,
  draggable,
  lod = 'full',
  onSelect,
  onDragEnd,
  onTransformEnd,
  onStartEdit,
}: ObjectRenderProps<FrameObject>) {
  const showHeader = lod !== 'overview' || isSelected;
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
        dash={lod === 'overview' && !isSelected ? undefined : [6, 4]}
        cornerRadius={lod === 'overview' && !isSelected ? 2 : 8}
        perfectDrawEnabled={lod === 'full' || isSelected}
      />
      {showHeader && (
        <>
          <Rect
            x={0}
            y={-28}
            width={Math.min(obj.w, Math.max(120, obj.title.length * 9 + 24))}
            height={24}
            fill={isSelected ? '#2563eb' : '#475569'}
            cornerRadius={[6, 6, 0, 0]}
            perfectDrawEnabled={lod === 'full' || isSelected}
          />
          <Text
            x={10}
            y={-23}
            text={obj.title || 'Frame'}
            fontSize={13}
            fontStyle="bold"
            fontFamily="system-ui, -apple-system, sans-serif"
            fill="#ffffff"
            listening={false}
          />
        </>
      )}
    </Group>
  );
});
