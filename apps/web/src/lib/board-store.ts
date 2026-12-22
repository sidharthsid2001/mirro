import * as Y from 'yjs';
import {
  CanvasObjectSchema,
  StickyNoteSchema,
  type BoardObjectType,
  type CanvasObject,
  type ConnectorObject,
  type Point,
} from '@mirro/shared';
import type { WorldBounds } from './viewport';

export const OBJECTS_MAP_NAME = 'objects';
export const LEGACY_NOTES_MAP_NAME = 'notes';
export const LOCAL_EDIT_ORIGIN = 'local-edit';
export const MIGRATION_ORIGIN = 'migration';

export const STICKY_COLORS = ['#fef08a', '#bfdbfe', '#bbf7d0', '#fecdd3', '#ddd6fe'] as const;

export function getObjectsMap(doc: Y.Doc): Y.Map<Y.Map<unknown>> {
  return doc.getMap<Y.Map<unknown>>(OBJECTS_MAP_NAME);
}

export function getLegacyNotesMap(doc: Y.Doc): Y.Map<unknown> {
  return doc.getMap<unknown>(LEGACY_NOTES_MAP_NAME);
}

function readTextValue(raw: unknown): string {
  if (raw instanceof Y.Text) {
    return raw.toString();
  }
  return typeof raw === 'string' ? raw : '';
}

function setYTextValue(yText: Y.Text, nextText: string): void {
  const current = yText.toString();
  if (current === nextText) {
    return;
  }
  // Find common prefix and suffix for minimal CRDT edit operations.
  let prefix = 0;
  const minLen = Math.min(current.length, nextText.length);
  while (prefix < minLen && current[prefix] === nextText[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    current[current.length - 1 - suffix] === nextText[nextText.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const deleteLen = current.length - prefix - suffix;
  const insertStr = nextText.slice(prefix, nextText.length - suffix);
  if (deleteLen > 0) {
    yText.delete(prefix, deleteLen);
  }
  if (insertStr.length > 0) {
    yText.insert(prefix, insertStr);
  }
}

/**
 * Idempotent, backwards-compatible migration from Phase 1 `notes` map
 * into the granular Phase 2 `objects` map (Y.Map per object + Y.Text).
 * Preserves legacy entries so concurrent Phase 1/Phase 2 clients never lose data.
 */
export function migrateLegacyNotesToObjects(
  doc: Y.Doc,
  origin: unknown = MIGRATION_ORIGIN,
): number {
  const legacyNotes = getLegacyNotesMap(doc);
  if (legacyNotes.size === 0) {
    return 0;
  }

  const objectsMap = getObjectsMap(doc);
  let migrated = 0;

  doc.transact(() => {
    for (const [id, rawNote] of legacyNotes.entries()) {
      if (objectsMap.has(id)) {
        continue;
      }
      const parsed = StickyNoteSchema.safeParse(rawNote);
      if (!parsed.success) {
        continue;
      }
      const note = parsed.data;
      const objMap = new Y.Map<unknown>();
      objMap.set('id', note.id);
      objMap.set('type', 'sticky');
      objMap.set('x', note.x);
      objMap.set('y', note.y);
      objMap.set('w', note.w);
      objMap.set('h', note.h);
      objMap.set('text', new Y.Text(note.text));
      objMap.set('color', note.color);
      objMap.set('fontSize', note.fontSize);
      objMap.set('rotation', note.rotation);
      objMap.set('zIndex', note.zIndex);
      objMap.set('updatedAt', note.updatedAt);
      objectsMap.set(id, objMap);
      migrated += 1;
    }
  }, origin);

  return migrated;
}

export function readCanvasObject(objMap: Y.Map<unknown>): CanvasObject | null {
  const plain: Record<string, unknown> = {};
  for (const [key, value] of objMap.entries()) {
    plain[key] = key === 'text' ? readTextValue(value) : value;
  }
  const parsed = CanvasObjectSchema.safeParse(plain);
  return parsed.success ? parsed.data : null;
}

export function readCanvasObjects(doc: Y.Doc): CanvasObject[] {
  const objectsMap = getObjectsMap(doc);
  const objects: CanvasObject[] = [];
  for (const objMap of objectsMap.values()) {
    if (!(objMap instanceof Y.Map)) {
      continue;
    }
    const parsed = readCanvasObject(objMap);
    if (parsed) {
      objects.push(parsed);
    }
  }
  return objects.sort(
    (a, b) => a.zIndex - b.zIndex || a.updatedAt - b.updatedAt || a.id.localeCompare(b.id),
  );
}

export function computeObjectCenter(obj: Pick<CanvasObject, 'x' | 'y' | 'w' | 'h'>): Point {
  return {
    x: obj.x + obj.w / 2,
    y: obj.y + obj.h / 2,
  };
}

/**
 * Computes the perimeter intersection point on `obj` along the ray from its center
 * toward `towards`, so attached connectors terminate cleanly at shape edges.
 */
export function clipPointToObjectEdge(
  towards: Point,
  obj: Pick<CanvasObject, 'type' | 'x' | 'y' | 'w' | 'h'>,
): Point {
  const cx = obj.x + obj.w / 2;
  const cy = obj.y + obj.h / 2;
  const dx = towards.x - cx;
  const dy = towards.y - cy;
  if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) {
    return { x: cx, y: cy };
  }
  const rx = Math.max(1, obj.w / 2);
  const ry = Math.max(1, obj.h / 2);

  if (obj.type === 'ellipse') {
    const scale = 1 / Math.hypot(dx / rx, dy / ry);
    return { x: Math.round(cx + dx * scale), y: Math.round(cy + dy * scale) };
  }

  const tx = Math.abs(dx) > 0.001 ? rx / Math.abs(dx) : Infinity;
  const ty = Math.abs(dy) > 0.001 ? ry / Math.abs(dy) : Infinity;
  const t = Math.min(tx, ty);
  return { x: Math.round(cx + dx * t), y: Math.round(cy + dy * t) };
}

function connectorBoundingBox(
  start: Point,
  end: Point,
): { x: number; y: number; w: number; h: number } {
  return {
    x: Math.min(start.x, end.x),
    y: Math.min(start.y, end.y),
    w: Math.max(1, Math.abs(end.x - start.x)),
    h: Math.max(1, Math.abs(end.y - start.y)),
  };
}

export interface CreateObjectOptions {
  id?: string;
  type: BoardObjectType;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  text?: string;
  color?: string;
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  fontSize?: number;
  title?: string;
  startPoint?: Point;
  endPoint?: Point;
  startObjectId?: string | null;
  endObjectId?: string | null;
  arrowEnd?: boolean;
}

export function createCanvasObject(
  doc: Y.Doc,
  options: CreateObjectOptions,
  origin: unknown = LOCAL_EDIT_ORIGIN,
): CanvasObject {
  const objectsMap = getObjectsMap(doc);
  const id = options.id ?? crypto.randomUUID();
  const count = objectsMap.size;
  const now = Date.now();
  const defaultX = options.x ?? 80 + (count % 4) * 240;
  const defaultY = options.y ?? 80 + Math.floor(count / 4) * 190;

  let objMap!: Y.Map<unknown>;
  doc.transact(() => {
    objMap = new Y.Map<unknown>();
    objMap.set('id', id);
    objMap.set('type', options.type);
    objMap.set('rotation', 0);
    objMap.set('zIndex', options.type === 'frame' ? -10 : count + 1);
    objMap.set('updatedAt', now);
    const initialText = options.text ?? (options.type === 'text' ? 'Double-click to edit' : '');
    objMap.set('text', new Y.Text(initialText));

    switch (options.type) {
      case 'sticky': {
        objMap.set('x', defaultX);
        objMap.set('y', defaultY);
        objMap.set('w', Math.max(80, options.w ?? 210));
        objMap.set('h', Math.max(80, options.h ?? 150));
        objMap.set(
          'color',
          options.color ?? STICKY_COLORS[count % STICKY_COLORS.length] ?? '#fef08a',
        );
        objMap.set('fontSize', options.fontSize ?? 15);
        break;
      }
      case 'rect': {
        objMap.set('x', defaultX);
        objMap.set('y', defaultY);
        objMap.set('w', Math.max(24, options.w ?? 180));
        objMap.set('h', Math.max(24, options.h ?? 120));
        objMap.set('fill', options.fill ?? '#dbeafe');
        objMap.set('stroke', options.stroke ?? '#2563eb');
        objMap.set('strokeWidth', options.strokeWidth ?? 2);
        break;
      }
      case 'ellipse': {
        objMap.set('x', defaultX);
        objMap.set('y', defaultY);
        objMap.set('w', Math.max(24, options.w ?? 160));
        objMap.set('h', Math.max(24, options.h ?? 120));
        objMap.set('fill', options.fill ?? '#dcfce7');
        objMap.set('stroke', options.stroke ?? '#16a34a');
        objMap.set('strokeWidth', options.strokeWidth ?? 2);
        break;
      }
      case 'text': {
        objMap.set('x', defaultX);
        objMap.set('y', defaultY);
        objMap.set('w', Math.max(60, options.w ?? 220));
        objMap.set('h', Math.max(32, options.h ?? 52));
        objMap.set('color', options.color ?? '#0f172a');
        objMap.set('fontSize', options.fontSize ?? 20);
        break;
      }
      case 'connector': {
        const start = options.startPoint ?? { x: defaultX, y: defaultY + 40 };
        const end = options.endPoint ?? { x: defaultX + 180, y: defaultY + 40 };
        const box = connectorBoundingBox(start, end);
        objMap.set('x', box.x);
        objMap.set('y', box.y);
        objMap.set('w', box.w);
        objMap.set('h', box.h);
        objMap.set('startPoint', start);
        objMap.set('endPoint', end);
        objMap.set('startObjectId', options.startObjectId ?? null);
        objMap.set('endObjectId', options.endObjectId ?? null);
        objMap.set('stroke', options.stroke ?? '#334155');
        objMap.set('strokeWidth', options.strokeWidth ?? 2.5);
        objMap.set('arrowEnd', options.arrowEnd ?? true);
        break;
      }
      case 'frame': {
        objMap.set('x', defaultX);
        objMap.set('y', defaultY);
        objMap.set('w', Math.max(160, options.w ?? 420));
        objMap.set('h', Math.max(120, options.h ?? 300));
        objMap.set('title', options.title ?? `Frame ${count + 1}`);
        objMap.set('fill', options.fill ?? '#f8fafc');
        objMap.set('stroke', options.stroke ?? '#94a3b8');
        objMap.set('strokeWidth', options.strokeWidth ?? 2);
        break;
      }
    }

    objectsMap.set(id, objMap);
  }, origin);

  const created = readCanvasObject(objMap);
  if (!created) {
    throw new Error(`Failed to construct valid ${options.type} object`);
  }
  return created;
}

export type CanvasObjectPatch = Partial<{
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  rotation: number;
  zIndex: number;
  color: string;
  fill: string;
  stroke: string;
  strokeWidth: number;
  fontSize: number;
  title: string;
  startPoint: Point;
  endPoint: Point;
  startObjectId: string | null;
  endObjectId: string | null;
  arrowEnd: boolean;
}>;

/**
 * Updates only the specified fields of a board object inside a Yjs transaction,
 * and keeps attached connector endpoints synchronized when a target object moves/resizes.
 */
export function updateCanvasObject(
  doc: Y.Doc,
  id: string,
  patch: CanvasObjectPatch,
  origin: unknown = LOCAL_EDIT_ORIGIN,
): void {
  const objectsMap = getObjectsMap(doc);
  const objMap = objectsMap.get(id);
  if (!(objMap instanceof Y.Map)) {
    return;
  }

  doc.transact(() => {
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) {
        continue;
      }
      if (key === 'text') {
        const existingText = objMap.get('text');
        if (existingText instanceof Y.Text) {
          setYTextValue(existingText, String(value));
        } else {
          objMap.set('text', new Y.Text(String(value)));
        }
        continue;
      }
      if (key === 'w' || key === 'h') {
        objMap.set(key, Math.max(12, Number(value)));
        continue;
      }
      objMap.set(key, value);
    }

    const type = objMap.get('type');
    if (type === 'connector' && (patch.startPoint !== undefined || patch.endPoint !== undefined)) {
      const start = (objMap.get('startPoint') as Point | undefined) ?? { x: 0, y: 0 };
      const end = (objMap.get('endPoint') as Point | undefined) ?? { x: 100, y: 0 };
      const box = connectorBoundingBox(start, end);
      objMap.set('x', box.x);
      objMap.set('y', box.y);
      objMap.set('w', box.w);
      objMap.set('h', box.h);
    }

    objMap.set('updatedAt', Date.now());

    // Keep any connectors anchored to this object in sync.
    if (
      type !== 'connector' &&
      (patch.x !== undefined ||
        patch.y !== undefined ||
        patch.w !== undefined ||
        patch.h !== undefined)
    ) {
      const updatedTarget = readCanvasObject(objMap);
      if (updatedTarget) {
        const targetCenter = computeObjectCenter(updatedTarget);
        for (const candidate of objectsMap.values()) {
          if (!(candidate instanceof Y.Map) || candidate.get('type') !== 'connector') {
            continue;
          }
          const startId = candidate.get('startObjectId');
          const endId = candidate.get('endObjectId');
          if (startId !== id && endId !== id) {
            continue;
          }
          const rawStart = (candidate.get('startPoint') as Point | undefined) ?? { x: 0, y: 0 };
          const rawEnd = (candidate.get('endPoint') as Point | undefined) ?? { x: 0, y: 0 };
          const startMap = typeof startId === 'string' ? objectsMap.get(startId) : undefined;
          const endMap = typeof endId === 'string' ? objectsMap.get(endId) : undefined;
          const startObj = startMap instanceof Y.Map ? readCanvasObject(startMap) : null;
          const endObj = endMap instanceof Y.Map ? readCanvasObject(endMap) : null;

          const startAnchorRef = endObj ? computeObjectCenter(endObj) : rawEnd;
          const endAnchorRef = startObj ? computeObjectCenter(startObj) : rawStart;

          const startPt = startObj
            ? clipPointToObjectEdge(startId === id ? startAnchorRef : targetCenter, startObj)
            : rawStart;
          const endPt = endObj
            ? clipPointToObjectEdge(endId === id ? endAnchorRef : targetCenter, endObj)
            : rawEnd;
          const box = connectorBoundingBox(startPt, endPt);
          if (startObj) {
            candidate.set('startPoint', startPt);
          }
          if (endObj) {
            candidate.set('endPoint', endPt);
          }
          candidate.set('x', box.x);
          candidate.set('y', box.y);
          candidate.set('w', box.w);
          candidate.set('h', box.h);
          candidate.set('updatedAt', Date.now());
        }
      }
    }
  }, origin);
}

export function deleteCanvasObjects(
  doc: Y.Doc,
  ids: string[],
  origin: unknown = LOCAL_EDIT_ORIGIN,
): void {
  if (ids.length === 0) {
    return;
  }
  const idSet = new Set(ids);
  const objectsMap = getObjectsMap(doc);

  doc.transact(() => {
    for (const id of idSet) {
      objectsMap.delete(id);
    }
    // Detach connectors that pointed to deleted objects.
    for (const candidate of objectsMap.values()) {
      if (!(candidate instanceof Y.Map) || candidate.get('type') !== 'connector') {
        continue;
      }
      const startId = candidate.get('startObjectId');
      const endId = candidate.get('endObjectId');
      if (typeof startId === 'string' && idSet.has(startId)) {
        candidate.set('startObjectId', null);
      }
      if (typeof endId === 'string' && idSet.has(endId)) {
        candidate.set('endObjectId', null);
      }
    }
  }, origin);
}

export function computeBoardBounds(objects: CanvasObject[]): WorldBounds | null {
  if (objects.length === 0) {
    return null;
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const obj of objects) {
    if (obj.type === 'connector') {
      const c = obj as ConnectorObject;
      minX = Math.min(minX, c.startPoint.x, c.endPoint.x);
      minY = Math.min(minY, c.startPoint.y, c.endPoint.y);
      maxX = Math.max(maxX, c.startPoint.x, c.endPoint.x);
      maxY = Math.max(maxY, c.startPoint.y, c.endPoint.y);
    } else {
      minX = Math.min(minX, obj.x);
      minY = Math.min(minY, obj.y);
      maxX = Math.max(maxX, obj.x + obj.w);
      maxY = Math.max(maxY, obj.y + obj.h);
    }
  }

  return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
}
