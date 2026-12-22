import { memo } from 'react';
import { Arrow, Circle, Group, Line } from 'react-konva';
import type { ConnectorObject } from '@mirro/shared';

interface ConnectorObjectProps {
  obj: ConnectorObject;
  isSelected: boolean;
  onSelect: (id: string, additive: boolean) => void;
}

export const ConnectorObjectView = memo(function ConnectorObjectView({
  obj,
  isSelected,
  onSelect,
}: ConnectorObjectProps) {
  const points = [obj.startPoint.x, obj.startPoint.y, obj.endPoint.x, obj.endPoint.y];
  const stroke = isSelected ? '#2563eb' : obj.stroke;

  return (
    <Group
      id={obj.id}
      name="connector"
      onClick={(e) => {
        e.cancelBubble = true;
        onSelect(obj.id, e.evt.shiftKey);
      }}
      onTap={(e) => {
        e.cancelBubble = true;
        onSelect(obj.id, false);
      }}
    >
      {obj.arrowEnd ? (
        <Arrow
          points={points}
          stroke={stroke}
          fill={stroke}
          strokeWidth={obj.strokeWidth}
          pointerLength={10}
          pointerWidth={10}
          hitStrokeWidth={16}
        />
      ) : (
        <Line points={points} stroke={stroke} strokeWidth={obj.strokeWidth} hitStrokeWidth={16} />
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
