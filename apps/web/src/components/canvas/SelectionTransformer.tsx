import { useEffect, useRef } from 'react';
import { Transformer } from 'react-konva';
import type Konva from 'konva';

interface SelectionTransformerProps {
  selectedIds: string[];
  layerRef: React.RefObject<Konva.Layer | null>;
}

export function SelectionTransformer({ selectedIds, layerRef }: SelectionTransformerProps) {
  const transformerRef = useRef<Konva.Transformer | null>(null);

  useEffect(() => {
    const transformer = transformerRef.current;
    const layer = layerRef.current;
    if (!transformer || !layer) {
      return;
    }

    const nodes: Konva.Node[] = [];
    for (const id of selectedIds) {
      const node = layer.findOne(`#${id}`);
      if (node && node.name() !== 'connector') {
        nodes.push(node);
      }
    }

    transformer.nodes(nodes);
    transformer.getLayer()?.batchDraw();
  }, [selectedIds, layerRef]);

  return (
    <Transformer
      ref={transformerRef}
      rotateEnabled
      keepRatio={false}
      boundBoxFunc={(oldBox, newBox) => {
        if (newBox.width < 20 || newBox.height < 20) {
          return oldBox;
        }
        return newBox;
      }}
    />
  );
}
