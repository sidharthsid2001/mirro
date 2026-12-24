import { memo } from 'react';
import { Arrow, Circle, Group, Line } from 'react-konva';
import type { ConnectorObject } from '@mirro/shared';
import type { CanvasLod } from '../../lib/viewport';

interface ConnectorObjectProps {
  obj: ConnectorObject;
  isSelected: boolean;
  draggable: boolean;
  lod?: CanvasLod;
  onSelect: (id: string, additive: boolean) => void;
  onDragEnd: (id: string, dx: number, dy: number) => void;
}

export const ConnectorObjectView = memo(function ConnectorObjectView({
  obj,
  isSelected,
  draggable,
  lod = 'full',
  onSelect,
  onDragEnd,
}: ConnectorObjectProps) {
  const points = [obj.startPoint.x, obj.startPoint.y, obj.endPoint.x, obj.endPoint.y];
  const stroke = isSelected ? '#2563eb' : obj.stroke;
  // Standalone connectors can be dragged; attached connectors follow their anchored shapes.
  const canDrag = draggable && !obj.startObjectId && !obj.endObjectId;
  const simplified = lod === 'overview' && !isSelected;

  return (
    <Group
      id={obj.id}
      name="connector"
      draggable={canDrag}
      onClick={(e) => {
        e.cancelBubble = true;
        onSelect(obj.id, e.evt.shiftKey);
      }}
      onTap={(e) => {
        e.cancelBubble = true;
        onSelect(obj.id, false);
      }}
      onDragEnd={(e) => {
        const node = e.target;
        const dx = Math.round(node.x());
        const dy = Math.round(node.y());
        node.position({ x: 0, y: 0 });
        if (dx !== 0 || dy !== 0) {
          onDragEnd(obj.id, dx, dy);
        }
      }}
    >
      {obj.arrowEnd && !simplified ? (
        <Arrow
          points={points}
          stroke={stroke}
          fill={stroke}
          strokeWidth={obj.strokeWidth}
          pointerLength={10}
          pointerWidth={10}
          hitStrokeWidth={16}
          perfectDrawEnabled={lod === 'full' || isSelected}
        />
      ) : (
        <Line
          points={points}
          stroke={stroke}
          strokeWidth={obj.strokeWidth}
          hitStrokeWidth={simplified ? 4 : 16}
          perfectDrawEnabled={lod === 'full' || isSelected}
        />
      )}
      {isSelected && (
        <>
          <Circle x={obj.startPoint.x} y={obj.startPoint.y} radius={5} fill="#2563eb" />
          <Circle x={obj.endPoint.x} y={obj.endPoint.y} radius={5} fill="#2563eb" />
        </>
      )}
    </Group>
  );
});
