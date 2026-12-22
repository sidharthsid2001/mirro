import type { CanvasObject } from '@mirro/shared';
import { STICKY_COLORS, type CanvasObjectPatch } from '../../lib/board-store';

interface CanvasContextMenuProps {
  selectedObjects: CanvasObject[];
  onUpdate: (id: string, patch: CanvasObjectPatch) => void;
  onDeleteSelected: () => void;
  onStartEdit: (id: string) => void;
}

const SHAPE_FILLS = ['#dbeafe', '#dcfce7', '#fef08a', '#fecdd3', '#f1f5f9', '#ffffff'] as const;
const STROKE_COLORS = ['#2563eb', '#16a34a', '#dc2626', '#9333ea', '#334155', '#0f172a'] as const;

export function CanvasContextMenu({
  selectedObjects,
  onUpdate,
  onDeleteSelected,
  onStartEdit,
}: CanvasContextMenuProps) {
  if (selectedObjects.length === 0) {
    return null;
  }

  const primary = selectedObjects[0]!;
  const isSingle = selectedObjects.length === 1;

  return (
    <aside className="context-menu" aria-label="Selection properties">
      <span className="context-label">
        {isSingle ? `${primary.type}` : `${selectedObjects.length} selected`}
      </span>

      {isSingle &&
        (primary.type === 'sticky' ||
          primary.type === 'text' ||
          primary.type === 'rect' ||
          primary.type === 'ellipse' ||
          primary.type === 'frame') && (
          <button type="button" className="tool-btn" onClick={() => onStartEdit(primary.id)}>
            {primary.type === 'frame' ? 'Rename' : 'Edit text'}
          </button>
        )}

      {isSingle && primary.type === 'sticky' && (
        <div className="swatch-row" aria-label="Sticky color">
          {STICKY_COLORS.map((color) => (
            <button
              key={color}
              type="button"
              className="swatch-btn"
              style={{ backgroundColor: color }}
              aria-label={`Set sticky color ${color}`}
              onClick={() => onUpdate(primary.id, { color })}
            />
          ))}
        </div>
      )}

      {isSingle &&
        (primary.type === 'rect' || primary.type === 'ellipse' || primary.type === 'frame') && (
          <>
            <div className="swatch-row" aria-label="Fill color">
              {SHAPE_FILLS.map((fill) => (
                <button
                  key={fill}
                  type="button"
                  className="swatch-btn"
                  style={{ backgroundColor: fill }}
                  aria-label={`Set fill ${fill}`}
                  onClick={() => onUpdate(primary.id, { fill })}
                />
              ))}
            </div>
            <div className="swatch-row" aria-label="Border color">
              {STROKE_COLORS.map((stroke) => (
                <button
                  key={stroke}
                  type="button"
                  className="swatch-btn swatch-stroke"
                  style={{ borderColor: stroke, backgroundColor: '#ffffff' }}
                  aria-label={`Set border ${stroke}`}
                  onClick={() => onUpdate(primary.id, { stroke })}
                />
              ))}
            </div>
          </>
        )}

      {isSingle && primary.type === 'connector' && (
        <div className="swatch-row" aria-label="Connector color">
          {STROKE_COLORS.map((stroke) => (
            <button
              key={stroke}
              type="button"
              className="swatch-btn"
              style={{ backgroundColor: stroke }}
              aria-label={`Set connector color ${stroke}`}
              onClick={() => onUpdate(primary.id, { stroke })}
            />
          ))}
        </div>
      )}

      {isSingle && (primary.type === 'text' || primary.type === 'sticky') && (
        <div className="tool-group">
          <button
            type="button"
            className="tool-btn"
            aria-label="Decrease font size"
            onClick={() => onUpdate(primary.id, { fontSize: Math.max(10, primary.fontSize - 2) })}
          >
            A-
          </button>
          <button
            type="button"
            className="tool-btn"
            aria-label="Increase font size"
            onClick={() => onUpdate(primary.id, { fontSize: Math.min(72, primary.fontSize + 2) })}
          >
            A+
          </button>
        </div>
      )}

      <button
        type="button"
        className="tool-btn tool-btn-danger"
        onClick={onDeleteSelected}
        aria-label="Delete selected"
      >
        Delete
      </button>
    </aside>
  );
}
