import type Konva from 'konva';
import type { CanvasObject } from '@mirro/shared';
import { StickyNoteObject } from './StickyNoteObject';
import { RectangleObject } from './RectangleObject';
import { EllipseObjectView } from './EllipseObject';
import { TextObjectView } from './TextObject';
import { ConnectorObjectView } from './ConnectorObject';
import { FrameObjectView } from './FrameObject';
import { SelectionTransformer } from './SelectionTransformer';

interface CanvasObjectLayerProps {
  objects: CanvasObject[];
  selectedIds: string[];
  draggable: boolean;
  layerRef: React.RefObject<Konva.Layer | null>;
  onSelect: (id: string, additive: boolean) => void;
  onDragEnd: (id: string, x: number, y: number) => void;
  onDragConnectorEnd: (id: string, dx: number, dy: number) => void;
  onTransformEnd: (id: string, node: Konva.Node) => void;
  onStartEdit: (id: string) => void;
}

export function CanvasObjectLayer({
  objects,
  selectedIds,
  draggable,
  layerRef,
  onSelect,
  onDragEnd,
  onDragConnectorEnd,
  onTransformEnd,
  onStartEdit,
}: CanvasObjectLayerProps) {
  const selectedSet = new Set(selectedIds);

  // Render frames first, connectors behind shapes so connected shapes stay selectable at center,
  // and interactive shapes/text on top.
  const frames = objects.filter((o) => o.type === 'frame');
  const connectors = objects.filter((o) => o.type === 'connector');
  const foreground = objects.filter((o) => o.type !== 'frame' && o.type !== 'connector');

  const renderForegroundObject = (obj: CanvasObject) => {
    const isSelected = selectedSet.has(obj.id);
    switch (obj.type) {
      case 'rect':
        return (
          <RectangleObject
            key={obj.id}
            obj={obj}
            isSelected={isSelected}
            draggable={draggable}
            onSelect={onSelect}
            onDragEnd={onDragEnd}
            onTransformEnd={onTransformEnd}
            onStartEdit={onStartEdit}
          />
        );
      case 'ellipse':
        return (
          <EllipseObjectView
            key={obj.id}
            obj={obj}
            isSelected={isSelected}
            draggable={draggable}
            onSelect={onSelect}
            onDragEnd={onDragEnd}
            onTransformEnd={onTransformEnd}
            onStartEdit={onStartEdit}
          />
        );
      case 'sticky':
        return (
          <StickyNoteObject
            key={obj.id}
            obj={obj}
            isSelected={isSelected}
            draggable={draggable}
            onSelect={onSelect}
            onDragEnd={onDragEnd}
            onTransformEnd={onTransformEnd}
            onStartEdit={onStartEdit}
          />
        );
      case 'text':
        return (
          <TextObjectView
            key={obj.id}
            obj={obj}
            isSelected={isSelected}
            draggable={draggable}
            onSelect={onSelect}
            onDragEnd={onDragEnd}
            onTransformEnd={onTransformEnd}
            onStartEdit={onStartEdit}
          />
        );
      default:
        return null;
    }
  };

  return (
    <>
      {frames.map((obj) =>
        obj.type === 'frame' ? (
          <FrameObjectView
            key={obj.id}
            obj={obj}
            isSelected={selectedSet.has(obj.id)}
            draggable={draggable}
            onSelect={onSelect}
            onDragEnd={onDragEnd}
            onTransformEnd={onTransformEnd}
            onStartEdit={onStartEdit}
          />
        ) : null,
      )}
      {connectors.map((obj) =>
        obj.type === 'connector' ? (
          <ConnectorObjectView
            key={obj.id}
            obj={obj}
            isSelected={selectedSet.has(obj.id)}
            draggable={draggable}
            onSelect={onSelect}
            onDragEnd={onDragConnectorEnd}
          />
        ) : null,
      )}
      {foreground.map(renderForegroundObject)}
      <SelectionTransformer selectedIds={selectedIds} layerRef={layerRef} />
    </>
  );
}
