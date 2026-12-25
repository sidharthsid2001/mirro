import { useRef } from 'react';
import { Arrow, Layer, Rect, Stage } from 'react-konva';
import type Konva from 'konva';
import type { CanvasObject, Point } from '@mirro/shared';
import type { CollaboratorPresence } from '../../lib/board-provider';
import type { CanvasLod, StageSize, ViewportState } from '../../lib/viewport';
import { CanvasObjectLayer } from './CanvasObjectLayer';
import { CollaboratorCursorLayer } from './CollaboratorCursor';
import { CommentIndicatorLayer } from './CommentIndicatorLayer';

export interface MarqueeBox {
  start: Point;
  end: Point;
}

export interface ConnectorDraft {
  start: Point;
  end: Point;
}

interface CanvasStageProps {
  stageRef: React.RefObject<Konva.Stage | null>;
  size: StageSize;
  viewport: ViewportState;
  lod: CanvasLod;
  objects: CanvasObject[];
  selectedIds: string[];
  draggable: boolean;
  commentCounts: Record<string, number>;
  collaborators: CollaboratorPresence[];
  marquee: MarqueeBox | null;
  connectorDraft: ConnectorDraft | null;
  onWheel: (e: Konva.KonvaEventObject<WheelEvent>) => void;
  onMouseDown: (e: Konva.KonvaEventObject<MouseEvent>) => void;
  onMouseMove: (e: Konva.KonvaEventObject<MouseEvent>) => void;
  onMouseUp: (e: Konva.KonvaEventObject<MouseEvent>) => void;
  onMouseLeave: () => void;
  onSelectObject: (id: string, additive: boolean) => void;
  onDragObjectEnd: (id: string, x: number, y: number) => void;
  onDragConnectorEnd: (id: string, dx: number, dy: number) => void;
  onTransformObjectEnd: (id: string, node: Konva.Node) => void;
  onStartEdit: (id: string) => void;
  onOpenComments?: (id: string) => void;
}

export function CanvasStage({
  stageRef,
  size,
  viewport,
  lod,
  objects,
  selectedIds,
  draggable,
  commentCounts,
  collaborators,
  marquee,
  connectorDraft,
  onWheel,
  onMouseDown,
  onMouseMove,
  onMouseUp,
  onMouseLeave,
  onSelectObject,
  onDragObjectEnd,
  onDragConnectorEnd,
  onTransformObjectEnd,
  onStartEdit,
  onOpenComments,
}: CanvasStageProps) {
  const objectLayerRef = useRef<Konva.Layer | null>(null);

  return (
    <Stage
      ref={stageRef}
      width={size.width}
      height={size.height}
      onWheel={onWheel}
      onMouseDown={onMouseDown}
      onMouseMove={onMouseMove}
      onMouseUp={onMouseUp}
      onMouseLeave={onMouseLeave}
    >
      {/* Interactive world-transformed object layer */}
      <Layer
        ref={objectLayerRef}
        x={viewport.x}
        y={viewport.y}
        scaleX={viewport.zoom}
        scaleY={viewport.zoom}
      >
        <CanvasObjectLayer
          objects={objects}
          selectedIds={selectedIds}
          draggable={draggable}
          lod={lod}
          layerRef={objectLayerRef}
          onSelect={onSelectObject}
          onDragEnd={onDragObjectEnd}
          onDragConnectorEnd={onDragConnectorEnd}
          onTransformEnd={onTransformObjectEnd}
          onStartEdit={onStartEdit}
        />

        {marquee && (
          <Rect
            x={Math.min(marquee.start.x, marquee.end.x)}
            y={Math.min(marquee.start.y, marquee.end.y)}
            width={Math.abs(marquee.end.x - marquee.start.x)}
            height={Math.abs(marquee.end.y - marquee.start.y)}
            fill="rgba(37, 99, 235, 0.1)"
            stroke="#2563eb"
            strokeWidth={1 / viewport.zoom}
            dash={[4 / viewport.zoom, 4 / viewport.zoom]}
            listening={false}
          />
        )}

        {connectorDraft && (
          <Arrow
            points={[
              connectorDraft.start.x,
              connectorDraft.start.y,
              connectorDraft.end.x,
              connectorDraft.end.y,
            ]}
            stroke="#2563eb"
            fill="#2563eb"
            strokeWidth={2.5}
            pointerLength={10}
            pointerWidth={10}
            listening={false}
          />
        )}
      </Layer>

      {/* Separate lightweight layer for object comment indicator badges */}
      <CommentIndicatorLayer
        objects={objects}
        viewport={viewport}
        lod={lod}
        commentCounts={commentCounts}
        onOpenComments={onOpenComments}
      />

      {/* Ephemeral collaborator cursors rendered in screen space */}
      <CollaboratorCursorLayer collaborators={collaborators} viewport={viewport} />
    </Stage>
  );
}
