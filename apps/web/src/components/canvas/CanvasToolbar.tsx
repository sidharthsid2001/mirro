import type { BoardObjectType } from '@mirro/shared';

export type ActiveTool = 'select' | 'pan' | BoardObjectType;

interface CanvasToolbarProps {
  activeTool: ActiveTool;
  onSelectTool: (tool: ActiveTool) => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  zoom: number;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onResetViewport: () => void;
  onFitToContent: () => void;
}

const TOOL_ITEMS: ReadonlyArray<{ id: ActiveTool; label: string; shortcut: string }> = [
  { id: 'select', label: 'Select', shortcut: 'V' },
  { id: 'pan', label: 'Pan', shortcut: 'H' },
  { id: 'sticky', label: 'Sticky', shortcut: 'S' },
  { id: 'rect', label: 'Rect', shortcut: 'R' },
  { id: 'ellipse', label: 'Ellipse', shortcut: 'E' },
  { id: 'text', label: 'Text', shortcut: 'T' },
  { id: 'connector', label: 'Connector', shortcut: 'C' },
  { id: 'frame', label: 'Frame', shortcut: 'F' },
];

export function CanvasToolbar({
  activeTool,
  onSelectTool,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  zoom,
  onZoomIn,
  onZoomOut,
  onResetViewport,
  onFitToContent,
}: CanvasToolbarProps) {
  return (
    <div className="canvas-toolbar" role="toolbar" aria-label="Whiteboard tools">
      <div className="tool-group">
        {TOOL_ITEMS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={activeTool === item.id ? 'tool-btn tool-btn-active' : 'tool-btn'}
            onClick={() => onSelectTool(item.id)}
            title={`${item.label} (${item.shortcut})`}
            aria-pressed={activeTool === item.id}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div className="tool-divider" aria-hidden="true" />

      <div className="tool-group">
        <button
          type="button"
          className="tool-btn"
          onClick={onUndo}
          disabled={!canUndo}
          title="Undo (Ctrl+Z)"
          aria-label="Undo"
        >
          Undo
        </button>
        <button
          type="button"
          className="tool-btn"
          onClick={onRedo}
          disabled={!canRedo}
          title="Redo (Ctrl+Shift+Z)"
          aria-label="Redo"
        >
          Redo
        </button>
      </div>

      <div className="tool-divider" aria-hidden="true" />

      <div className="tool-group" aria-label="Zoom controls">
        <button type="button" className="tool-btn" onClick={onZoomOut} aria-label="Zoom out">
          −
        </button>
        <button
          type="button"
          className="tool-btn zoom-readout"
          onClick={onResetViewport}
          title="Reset viewport (100%)"
        >
          {Math.round(zoom * 100)}%
        </button>
        <button type="button" className="tool-btn" onClick={onZoomIn} aria-label="Zoom in">
          +
        </button>
        <button type="button" className="tool-btn" onClick={onFitToContent} title="Fit to content">
          Fit
        </button>
      </div>
    </div>
  );
}
