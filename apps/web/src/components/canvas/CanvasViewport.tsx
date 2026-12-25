import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type Konva from 'konva';
import type { CanvasObject, Point } from '@mirro/shared';
import type { CollaboratorPresence, MirroBoardProvider, UndoState } from '../../lib/board-provider';
import {
  clipPointToObjectEdge,
  computeBoardBounds,
  computeObjectCenter,
  createCanvasObject,
  deleteCanvasObjects,
  updateCanvasObject,
  type CanvasObjectPatch,
} from '../../lib/board-store';
import {
  DEFAULT_VIEWPORT,
  computeVisibleWorldBounds,
  cullObjectsForViewport,
  fitViewportToBounds,
  getCanvasLod,
  screenToWorld,
  worldToScreen,
  zoomAtPoint,
  type StageSize,
  type ViewportState,
} from '../../lib/viewport';
import { CanvasContextMenu } from './CanvasContextMenu';
import { CanvasStage, type ConnectorDraft, type MarqueeBox } from './CanvasStage';
import { CanvasToolbar, type ActiveTool } from './CanvasToolbar';

const EMPTY_COMMENT_COUNTS: Record<string, number> = {};

interface CanvasViewportProps {
  provider: MirroBoardProvider;
  objects: CanvasObject[];
  collaborators: CollaboratorPresence[];
  undoState: UndoState;
  commentCounts?: Record<string, number>;
  externalSelectedObjectId?: string | null;
  onExternalSelectionApplied?: () => void;
  onOpenComments?: (objectId: string) => void;
  onSelectionChange?: (ids: string[]) => void;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable;
}

function findObjectAtPoint(objects: CanvasObject[], worldPt: Point): CanvasObject | null {
  for (let i = objects.length - 1; i >= 0; i--) {
    const obj = objects[i]!;
    if (obj.type === 'connector') {
      continue;
    }
    if (
      worldPt.x >= obj.x &&
      worldPt.x <= obj.x + obj.w &&
      worldPt.y >= obj.y &&
      worldPt.y <= obj.y + obj.h
    ) {
      return obj;
    }
  }
  return null;
}

export function CanvasViewport({
  provider,
  objects,
  collaborators,
  undoState,
  commentCounts = EMPTY_COMMENT_COUNTS,
  externalSelectedObjectId,
  onExternalSelectionApplied,
  onOpenComments,
  onSelectionChange,
}: CanvasViewportProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<Konva.Stage | null>(null);

  const [size, setSize] = useState<StageSize>({ width: 960, height: 600 });
  const [viewport, setViewport] = useState<ViewportState>(DEFAULT_VIEWPORT);
  const [activeTool, setActiveTool] = useState<ActiveTool>('select');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [spacePressed, setSpacePressed] = useState<boolean>(false);
  const [marquee, setMarquee] = useState<MarqueeBox | null>(null);
  const [connectorDraft, setConnectorDraft] = useState<ConnectorDraft | null>(null);

  const panStateRef = useRef<{ startScreen: Point; origViewport: ViewportState } | null>(null);
  const connectorStartIdRef = useRef<string | null>(null);
  const pendingEditIdRef = useRef<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Responsive canvas sizing
  useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }
    const updateSize = () => {
      const rect = container.getBoundingClientRect();
      setSize({
        width: Math.max(300, Math.floor(rect.width)),
        height: Math.max(300, Math.floor(rect.height)),
      });
    };
    updateSize();
    const observer = new ResizeObserver(updateSize);
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  // Sync local selection to Awareness and parent shell
  useEffect(() => {
    provider.setLocalSelection(selectedIds);
    onSelectionChange?.(selectedIds);
  }, [provider, selectedIds, onSelectionChange]);

  // Apply external object selection (e.g. from notification navigation or comment badge click)
  useEffect(() => {
    if (!externalSelectedObjectId) {
      return;
    }
    setSelectedIds([externalSelectedObjectId]);
    onExternalSelectionApplied?.();
  }, [externalSelectedObjectId, onExternalSelectionApplied]);

  // Prune deleted IDs from selection
  useEffect(() => {
    const validIds = new Set(objects.map((o) => o.id));
    setSelectedIds((prev) => {
      const next = prev.filter((id) => validIds.has(id));
      return next.length === prev.length ? prev : next;
    });
    if (editingId && !validIds.has(editingId)) {
      setEditingId(null);
    }
  }, [objects, editingId]);

  const handleDeleteSelected = useCallback(() => {
    if (selectedIds.length === 0) {
      return;
    }
    provider.stopCapturing();
    deleteCanvasObjects(provider.doc, selectedIds);
    provider.stopCapturing();
    setSelectedIds([]);
  }, [provider, selectedIds]);

  // Keyboard shortcuts (ignoring inputs/textareas)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableElement(e.target)) {
        if (e.key === 'Escape') {
          setEditingId(null);
        }
        return;
      }

      if (e.code === 'Space') {
        e.preventDefault();
        setSpacePressed(true);
        return;
      }

      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) {
          provider.redo();
        } else {
          provider.undo();
        }
        return;
      }
      if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        provider.redo();
        return;
      }

      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        handleDeleteSelected();
        return;
      }

      if (e.key === 'Escape') {
        setSelectedIds([]);
        setEditingId(null);
        setActiveTool('select');
        return;
      }

      if (!mod && !e.altKey) {
        const keyMap: Record<string, ActiveTool> = {
          v: 'select',
          h: 'pan',
          s: 'sticky',
          r: 'rect',
          e: 'ellipse',
          t: 'text',
          c: 'connector',
          f: 'frame',
        };
        const tool = keyMap[e.key.toLowerCase()];
        if (tool) {
          setActiveTool(tool);
        }
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        setSpacePressed(false);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [provider, handleDeleteSelected]);

  const isPanMode = activeTool === 'pan' || spacePressed;

  const handleWheel = useCallback((e: Konva.KonvaEventObject<WheelEvent>) => {
    e.evt.preventDefault();
    const stage = stageRef.current;
    const pointer = stage?.getPointerPosition();
    if (!pointer) {
      return;
    }
    const scaleBy = e.evt.deltaY < 0 ? 1.1 : 1 / 1.1;
    setViewport((prev) => zoomAtPoint(prev, pointer, prev.zoom * scaleBy));
  }, []);

  const handleMouseDown = useCallback(
    (e: Konva.KonvaEventObject<MouseEvent>) => {
      const stage = stageRef.current;
      const pointer = stage?.getPointerPosition();
      if (!pointer) {
        return;
      }
      const worldPt = screenToWorld(pointer, viewport);

      if (isPanMode) {
        panStateRef.current = { startScreen: pointer, origViewport: viewport };
        return;
      }

      if (activeTool === 'connector') {
        const startObj = findObjectAtPoint(objects, worldPt);
        const startPt = startObj ? computeObjectCenter(startObj) : worldPt;
        connectorStartIdRef.current = startObj?.id ?? null;
        setConnectorDraft({ start: startPt, end: startPt });
        return;
      }

      setEditingId(null);

      if (activeTool === 'select') {
        if (e.target !== stage) {
          return;
        }
        if (e.evt.shiftKey) {
          setMarquee({ start: worldPt, end: worldPt });
        } else {
          setSelectedIds([]);
          panStateRef.current = { startScreen: pointer, origViewport: viewport };
        }
        return;
      }

      // Create object at clicked world coordinates
      provider.stopCapturing();
      const created = createCanvasObject(provider.doc, {
        type: activeTool,
        x: Math.round(worldPt.x),
        y: Math.round(worldPt.y),
      });
      provider.stopCapturing();
      setSelectedIds([created.id]);
      setActiveTool('select');
      if (created.type === 'sticky' || created.type === 'text') {
        // Defer opening the textarea until mouseUp so canvas pointer-release cannot steal focus.
        pendingEditIdRef.current = created.id;
      }
    },
    [activeTool, isPanMode, objects, provider, viewport],
  );

  const handleMouseMove = useCallback(() => {
    const stage = stageRef.current;
    const pointer = stage?.getPointerPosition();
    if (!pointer) {
      return;
    }

    const worldPt = screenToWorld(pointer, viewport);
    provider.setLocalCursor(worldPt);

    if (panStateRef.current) {
      const { startScreen, origViewport } = panStateRef.current;
      setViewport({
        ...origViewport,
        x: origViewport.x + (pointer.x - startScreen.x),
        y: origViewport.y + (pointer.y - startScreen.y),
      });
      return;
    }

    if (marquee) {
      setMarquee((prev) => (prev ? { ...prev, end: worldPt } : null));
      return;
    }

    if (connectorDraft) {
      setConnectorDraft((prev) => (prev ? { ...prev, end: worldPt } : null));
    }
  }, [connectorDraft, marquee, provider, viewport]);

  const handleMouseUp = useCallback(() => {
    panStateRef.current = null;

    if (pendingEditIdRef.current) {
      const idToEdit = pendingEditIdRef.current;
      pendingEditIdRef.current = null;
      setEditingId(idToEdit);
    }

    if (marquee) {
      const minX = Math.min(marquee.start.x, marquee.end.x);
      const maxX = Math.max(marquee.start.x, marquee.end.x);
      const minY = Math.min(marquee.start.y, marquee.end.y);
      const maxY = Math.max(marquee.start.y, marquee.end.y);
      const hitIds = objects
        .filter(
          (obj) => obj.x + obj.w >= minX && obj.x <= maxX && obj.y + obj.h >= minY && obj.y <= maxY,
        )
        .map((obj) => obj.id);
      setSelectedIds(hitIds);
      setMarquee(null);
      return;
    }

    if (connectorDraft) {
      const startObj = connectorStartIdRef.current
        ? (objects.find((o) => o.id === connectorStartIdRef.current) ?? null)
        : null;
      const endObj = findObjectAtPoint(objects, connectorDraft.end);
      const endAnchorRef = endObj ? computeObjectCenter(endObj) : connectorDraft.end;
      const startAnchorRef = startObj ? computeObjectCenter(startObj) : connectorDraft.start;

      const startPt = startObj
        ? clipPointToObjectEdge(endAnchorRef, startObj)
        : connectorDraft.start;
      const endPt = endObj ? clipPointToObjectEdge(startAnchorRef, endObj) : connectorDraft.end;
      const dist = Math.hypot(endPt.x - startPt.x, endPt.y - startPt.y);
      if (dist > 12) {
        provider.stopCapturing();
        const created = createCanvasObject(provider.doc, {
          type: 'connector',
          startPoint: startPt,
          endPoint: endPt,
          startObjectId: startObj?.id ?? null,
          endObjectId: endObj?.id ?? null,
        });
        provider.stopCapturing();
        setSelectedIds([created.id]);
      }
      connectorStartIdRef.current = null;
      setConnectorDraft(null);
      setActiveTool('select');
    }
  }, [connectorDraft, marquee, objects, provider]);

  const handleMouseLeave = useCallback(() => {
    panStateRef.current = null;
    provider.setLocalCursor(null);
  }, [provider]);

  const handleSelectObject = useCallback(
    (id: string, additive: boolean) => {
      if (activeTool !== 'select' || isPanMode) {
        return;
      }
      setEditingId(null);
      setSelectedIds((prev) => {
        if (!additive) {
          return [id];
        }
        return prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id];
      });
    },
    [activeTool, isPanMode],
  );

  const handleDragObjectEnd = useCallback(
    (id: string, x: number, y: number) => {
      provider.stopCapturing();
      updateCanvasObject(provider.doc, id, { x: Math.round(x), y: Math.round(y) });
      provider.stopCapturing();
    },
    [provider],
  );

  const handleDragConnectorEnd = useCallback(
    (id: string, dx: number, dy: number) => {
      const target = objects.find((o) => o.id === id);
      if (!target || target.type !== 'connector') {
        return;
      }
      provider.stopCapturing();
      updateCanvasObject(provider.doc, id, {
        startPoint: { x: target.startPoint.x + dx, y: target.startPoint.y + dy },
        endPoint: { x: target.endPoint.x + dx, y: target.endPoint.y + dy },
      });
      provider.stopCapturing();
    },
    [objects, provider],
  );

  const handleTransformObjectEnd = useCallback(
    (id: string, node: Konva.Node) => {
      const target = objects.find((o) => o.id === id);
      if (!target) {
        return;
      }
      const scaleX = node.scaleX();
      const scaleY = node.scaleY();
      node.scaleX(1);
      node.scaleY(1);

      provider.stopCapturing();
      updateCanvasObject(provider.doc, id, {
        x: Math.round(node.x()),
        y: Math.round(node.y()),
        w: Math.max(24, Math.round(target.w * scaleX)),
        h: Math.max(24, Math.round(target.h * scaleY)),
        rotation: Math.round(node.rotation()),
      });
      provider.stopCapturing();
    },
    [objects, provider],
  );

  const handleUpdateObject = useCallback(
    (id: string, patch: CanvasObjectPatch) => {
      updateCanvasObject(provider.doc, id, patch);
    },
    [provider],
  );

  const selectedObjects = useMemo(() => {
    const set = new Set(selectedIds);
    return objects.filter((o) => set.has(o.id));
  }, [objects, selectedIds]);

  const editingObject = useMemo(
    () => (editingId ? (objects.find((o) => o.id === editingId) ?? null) : null),
    [objects, editingId],
  );

  const pinnedIds = useMemo(() => {
    const set = new Set<string>(selectedIds);
    if (editingId) {
      set.add(editingId);
    }
    return set;
  }, [selectedIds, editingId]);

  const prevVisibleObjectsRef = useRef<CanvasObject[]>([]);

  const visibleBounds = useMemo(() => computeVisibleWorldBounds(viewport, size), [viewport, size]);

  const visibleObjects = useMemo(() => {
    const next = cullObjectsForViewport(objects, visibleBounds, pinnedIds);
    const prev = prevVisibleObjectsRef.current;
    if (prev.length === next.length && next.every((item, idx) => item === prev[idx])) {
      return prev;
    }
    prevVisibleObjectsRef.current = next;
    return next;
  }, [objects, visibleBounds, pinnedIds]);

  const lod = getCanvasLod(viewport.zoom);

  useEffect(() => {
    if (!editingId) {
      return;
    }
    const el = textareaRef.current;
    if (el) {
      el.focus({ preventScroll: true });
      if (el.value === 'Double-click to edit') {
        el.select();
      }
    }
  }, [editingId]);

  const gridStep = 24 * viewport.zoom;
  const gridStyle = {
    backgroundSize: `${gridStep}px ${gridStep}px`,
    backgroundPosition: `${viewport.x}px ${viewport.y}px`,
    cursor: isPanMode ? 'grab' : activeTool === 'select' ? 'default' : 'crosshair',
  };

  const editingScreenPos = editingObject
    ? worldToScreen({ x: editingObject.x, y: editingObject.y }, viewport)
    : null;

  return (
    <div className="workspace-body">
      <CanvasToolbar
        activeTool={activeTool}
        onSelectTool={setActiveTool}
        canUndo={undoState.canUndo}
        canRedo={undoState.canRedo}
        onUndo={() => provider.undo()}
        onRedo={() => provider.redo()}
        zoom={viewport.zoom}
        onZoomIn={() =>
          setViewport((prev) =>
            zoomAtPoint(prev, { x: size.width / 2, y: size.height / 2 }, prev.zoom * 1.2),
          )
        }
        onZoomOut={() =>
          setViewport((prev) =>
            zoomAtPoint(prev, { x: size.width / 2, y: size.height / 2 }, prev.zoom / 1.2),
          )
        }
        onResetViewport={() => setViewport(DEFAULT_VIEWPORT)}
        onFitToContent={() => setViewport(fitViewportToBounds(computeBoardBounds(objects), size))}
      />

      <div
        ref={containerRef}
        className="canvas-viewport"
        style={gridStyle}
        data-visible-objects={visibleObjects.length}
        data-total-objects={objects.length}
      >
        <CanvasStage
          stageRef={stageRef}
          size={size}
          viewport={viewport}
          lod={lod}
          objects={visibleObjects}
          selectedIds={selectedIds}
          draggable={activeTool === 'select' && !isPanMode}
          commentCounts={commentCounts}
          collaborators={collaborators}
          marquee={marquee}
          connectorDraft={connectorDraft}
          onWheel={handleWheel}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={handleMouseLeave}
          onSelectObject={handleSelectObject}
          onDragObjectEnd={handleDragObjectEnd}
          onDragConnectorEnd={handleDragConnectorEnd}
          onTransformObjectEnd={handleTransformObjectEnd}
          onStartEdit={setEditingId}
          onOpenComments={onOpenComments}
        />

        <CanvasContextMenu
          selectedObjects={selectedObjects}
          onUpdate={handleUpdateObject}
          onDeleteSelected={handleDeleteSelected}
          onStartEdit={setEditingId}
        />

        {editingObject && editingScreenPos && editingObject.type !== 'connector' && (
          <textarea
            ref={textareaRef}
            autoFocus
            className="canvas-text-editor"
            aria-label="Edit object text"
            value={editingObject.type === 'frame' ? editingObject.title : editingObject.text}
            style={{
              left: `${editingScreenPos.x}px`,
              top: `${editingScreenPos.y}px`,
              width: `${Math.max(140, editingObject.w * viewport.zoom)}px`,
              height: `${Math.max(44, (editingObject.type === 'frame' ? 32 : editingObject.h) * viewport.zoom)}px`,
              fontSize: `${
                (editingObject.type === 'sticky' || editingObject.type === 'text'
                  ? editingObject.fontSize
                  : 14) * viewport.zoom
              }px`,
            }}
            onChange={(e) => {
              if (editingObject.type === 'frame') {
                handleUpdateObject(editingObject.id, { title: e.target.value });
              } else {
                handleUpdateObject(editingObject.id, { text: e.target.value });
              }
            }}
            onBlur={() => {
              provider.stopCapturing();
              setEditingId(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                provider.stopCapturing();
                setEditingId(null);
              }
            }}
          />
        )}
      </div>
    </div>
  );
}
