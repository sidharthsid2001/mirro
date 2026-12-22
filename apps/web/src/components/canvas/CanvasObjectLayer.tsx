import { Layer } from 'react-konva';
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
  onTransformEnd,
  onStartEdit,
}: CanvasObjectLayerProps) {
  const selectedSet = new Set(selectedIds);

  return (
    <Layer ref={layerRef}>
      {objects.map((obj) => {
        const isSelected = selectedSet.has(obj.id);
        switch (obj.type) {
          case 'frame':
            return (
              <FrameObjectView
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
          case 'connector':
            return (
              <ConnectorObjectView
                key={obj.id}
                obj={obj}
                isSelected={isSelected}
                onSelect={onSelect}
              />
            );
        }
      })}
      <SelectionTransformer selectedIds={selectedIds} layerRef={layerRef} />
    </Layer>
  );
}
