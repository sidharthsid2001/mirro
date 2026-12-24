import { memo } from 'react';
import { Ellipse, Group, Text } from 'react-konva';
import type { EllipseObject } from '@mirro/shared';
import type { ObjectRenderProps } from './StickyNoteObject';

export const EllipseObjectView = memo(function EllipseObjectView({
  obj,
  isSelected,
  draggable,
  lod = 'full',
  onSelect,
  onDragEnd,
  onTransformEnd,
  onStartEdit,
}: ObjectRenderProps<EllipseObject>) {
  const showText = Boolean(obj.text) && (lod !== 'overview' || isSelected);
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
      <Ellipse
        x={obj.w / 2}
        y={obj.h / 2}
        radiusX={Math.max(10, obj.w / 2)}
        radiusY={Math.max(10, obj.h / 2)}
        fill={obj.fill}
        stroke={isSelected ? '#2563eb' : obj.stroke}
        strokeWidth={obj.strokeWidth}
        perfectDrawEnabled={lod === 'full' || isSelected}
      />
      {showText && (
        <Text
          x={12}
          y={12}
          width={Math.max(20, obj.w - 24)}
          height={Math.max(20, obj.h - 24)}
          text={obj.text}
          fontSize={14}
          fontFamily="system-ui, -apple-system, sans-serif"
          fill="#0f172a"
          align="center"
          verticalAlign="middle"
          wrap="word"
          listening={false}
        />
      )}
    </Group>
  );
});
