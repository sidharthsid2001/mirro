import { Group, Layer, Rect, Ring, Text } from 'react-konva';
import type { CollaboratorPresence } from '../../lib/board-provider';
import { worldToScreen, type ViewportState } from '../../lib/viewport';

interface CollaboratorCursorLayerProps {
  collaborators: CollaboratorPresence[];
  viewport: ViewportState;
}

export function CollaboratorCursorLayer({ collaborators, viewport }: CollaboratorCursorLayerProps) {
  const remoteCursors = collaborators.filter((c) => !c.isLocal && c.user.cursor);

  return (
    <Layer listening={false}>
      {remoteCursors.map((c) => {
        const cursor = c.user.cursor!;
        const screen = worldToScreen(cursor, viewport);
        const labelWidth = Math.max(44, c.user.name.length * 7.5 + 16);
        return (
          <Group key={c.clientId} x={screen.x} y={screen.y}>
            <Ring
              innerRadius={0}
              outerRadius={5}
              fill={c.user.color}
              stroke="#ffffff"
              strokeWidth={1.5}
            />
            <Rect x={8} y={8} width={labelWidth} height={20} fill={c.user.color} cornerRadius={4} />
            <Text
              x={14}
              y={12}
              text={c.user.name}
              fontSize={11}
              fontStyle="bold"
              fontFamily="system-ui, -apple-system, sans-serif"
              fill="#ffffff"
            />
          </Group>
        );
      })}
    </Layer>
  );
}
