import { memo, useMemo } from 'react';
import type Konva from 'konva';
import type { CanvasObject } from '@mirro/shared';
import type { CanvasLod } from '../../lib/viewport';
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
  lod: CanvasLod;
  layerRef: React.RefObject<Konva.Layer | null>;
  onSelect: (id: string, additive: boolean) => void;
  onDragEnd: (id: string, x: number, y: number) => void;
  onDragConnectorEnd: (id: string, dx: number, dy: number) => void;
  onTransformEnd: (id: string, node: Konva.Node) => void;
  onStartEdit: (id: string) => void;
}

export const CanvasObjectLayer = memo(function CanvasObjectLayer({
  objects,
  selectedIds,
  draggable,
  lod,
  layerRef,
  onSelect,
  onDragEnd,
  onDragConnectorEnd,
  onTransformEnd,
  onStartEdit,
}: CanvasObjectLayerProps) {
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  // Render frames first, connectors behind shapes so connected shapes stay selectable at center,
  // and interactive shapes/text on top.
  const { frames, connectors, foreground } = useMemo(() => {
    const nextFrames: CanvasObject[] = [];
    const nextConnectors: CanvasObject[] = [];
    const nextForeground: CanvasObject[] = [];
    for (let i = 0; i < objects.length; i++) {
      const obj = objects[i]!;
      if (obj.type === 'frame') {
        nextFrames.push(obj);
      } else if (obj.type === 'connector') {
        nextConnectors.push(obj);
      } else {
        nextForeground.push(obj);
      }
    }
    return { frames: nextFrames, connectors: nextConnectors, foreground: nextForeground };
  }, [objects]);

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
            lod={lod}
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
            lod={lod}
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
            lod={lod}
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
            lod={lod}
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
            lod={lod}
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
            lod={lod}
            onSelect={onSelect}
            onDragEnd={onDragConnectorEnd}
          />
        ) : null,
      )}
      {foreground.map(renderForegroundObject)}
      <SelectionTransformer selectedIds={selectedIds} layerRef={layerRef} />
    </>
  );
});
