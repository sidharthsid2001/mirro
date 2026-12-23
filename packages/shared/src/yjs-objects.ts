import * as Y from 'yjs';
import {
  CanvasObjectSchema,
  StickyNoteSchema,
  type AiClusterOutput,
  type AiDiagramOutput,
  type AiSummaryOutput,
  type BoardObjectType,
  type CanvasObject,
  type Point,
} from './schemas.js';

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
        const start = options.startPoint ?? { x: defaultX, y: defaultY };
        const end = options.endPoint ?? {
          x: defaultX + Math.max(12, options.w ?? 180),
          y: defaultY + (options.h ?? 0),
        };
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

export function updateCanvasObject(
  doc: Y.Doc,
  id: string,
  patch: CanvasObjectPatch,
  origin: unknown = LOCAL_EDIT_ORIGIN,
): boolean {
  const objectsMap = getObjectsMap(doc);
  const objMap = objectsMap.get(id);
  if (!(objMap instanceof Y.Map)) {
    return false;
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
    if (type === 'connector') {
      if (patch.startPoint !== undefined || patch.endPoint !== undefined) {
        const start = (objMap.get('startPoint') as Point | undefined) ?? { x: 0, y: 0 };
        const end = (objMap.get('endPoint') as Point | undefined) ?? { x: 100, y: 0 };
        const box = connectorBoundingBox(start, end);
        objMap.set('x', box.x);
        objMap.set('y', box.y);
        objMap.set('w', box.w);
        objMap.set('h', box.h);
      } else if (
        patch.x !== undefined ||
        patch.y !== undefined ||
        patch.w !== undefined ||
        patch.h !== undefined
      ) {
        const nx = Number(objMap.get('x') ?? 0);
        const ny = Number(objMap.get('y') ?? 0);
        const nw = Math.max(1, Number(objMap.get('w') ?? 100));
        const nh = Math.max(1, Number(objMap.get('h') ?? 1));
        objMap.set('startPoint', { x: nx, y: ny });
        objMap.set('endPoint', { x: nx + nw, y: ny + nh });
      }
    }

    objMap.set('updatedAt', Date.now());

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

  return true;
}

export function deleteCanvasObjects(
  doc: Y.Doc,
  ids: string[],
  origin: unknown = LOCAL_EDIT_ORIGIN,
): number {
  if (ids.length === 0) {
    return 0;
  }
  const idSet = new Set(ids);
  const objectsMap = getObjectsMap(doc);
  let deleted = 0;

  doc.transact(() => {
    for (const id of idSet) {
      if (objectsMap.has(id)) {
        objectsMap.delete(id);
        deleted += 1;
      }
    }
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

  return deleted;
}

/**
 * Replaces the live board's `objects` map with a validated list of historical objects
 * inside a single Yjs transaction, constructing fresh Y.Map and Y.Text instances so
 * all connected clients observe a clean collaborative state transition.
 */
export function replaceCanvasObjects(
  doc: Y.Doc,
  objects: CanvasObject[],
  origin: unknown = LOCAL_EDIT_ORIGIN,
): void {
  const objectsMap = getObjectsMap(doc);

  doc.transact(() => {
    for (const existingId of Array.from(objectsMap.keys())) {
      objectsMap.delete(existingId);
    }

    for (const obj of objects) {
      const objMap = new Y.Map<unknown>();
      objMap.set('id', obj.id);
      objMap.set('type', obj.type);
      objMap.set('x', obj.x);
      objMap.set('y', obj.y);
      objMap.set('w', obj.w);
      objMap.set('h', obj.h);
      objMap.set('text', new Y.Text(obj.text));
      objMap.set('rotation', obj.rotation);
      objMap.set('zIndex', obj.zIndex);
      objMap.set('updatedAt', obj.updatedAt);

      switch (obj.type) {
        case 'sticky':
          objMap.set('color', obj.color);
          objMap.set('fontSize', obj.fontSize);
          break;
        case 'rect':
        case 'ellipse':
          objMap.set('fill', obj.fill);
          objMap.set('stroke', obj.stroke);
          objMap.set('strokeWidth', obj.strokeWidth);
          break;
        case 'text':
          objMap.set('color', obj.color);
          objMap.set('fontSize', obj.fontSize);
          break;
        case 'connector':
          objMap.set('stroke', obj.stroke);
          objMap.set('strokeWidth', obj.strokeWidth);
          objMap.set('startPoint', obj.startPoint);
          objMap.set('endPoint', obj.endPoint);
          objMap.set('startObjectId', obj.startObjectId ?? null);
          objMap.set('endObjectId', obj.endObjectId ?? null);
          objMap.set('arrowEnd', obj.arrowEnd);
          break;
        case 'frame':
          objMap.set('title', obj.title);
          objMap.set('fill', obj.fill);
          objMap.set('stroke', obj.stroke);
          objMap.set('strokeWidth', obj.strokeWidth);
          break;
      }

      objectsMap.set(obj.id, objMap);
    }
  }, origin);
}

/**
 * Applies a validated AI cluster, diagram, or summary proposal to `doc`
 * inside a single Yjs transaction with the specified origin (e.g. LOCAL_EDIT_ORIGIN)
 * so all resulting objects are editable, synchronized, and undoable as one unit.
 */
export function applyAiProposalToDoc(
  doc: Y.Doc,
  proposal:
    | { type: 'cluster'; result: AiClusterOutput }
    | { type: 'diagram'; result: AiDiagramOutput }
    | { type: 'summary'; result: AiSummaryOutput },
  origin: unknown = LOCAL_EDIT_ORIGIN,
): string[] {
  const createdIds: string[] = [];

  doc.transact(() => {
    const existing = readCanvasObjects(doc);
    let baseY = 80;
    for (const obj of existing) {
      baseY = Math.max(baseY, obj.y + obj.h + 80);
    }

    if (proposal.type === 'cluster') {
      const objectsMap = getObjectsMap(doc);
      proposal.result.clusters.forEach((cluster, idx) => {
        const frameW = Math.max(460, cluster.noteIds.length * 230 + 40);
        const frameH = 260;
        const frameX = 80 + (idx % 2) * (frameW + 60);
        const frameY = baseY + Math.floor(idx / 2) * (frameH + 80);

        const frame = createCanvasObject(
          doc,
          {
            type: 'frame',
            title: cluster.title,
            x: frameX,
            y: frameY,
            w: frameW,
            h: frameH,
          },
          origin,
        );
        createdIds.push(frame.id);

        cluster.noteIds.forEach((noteId, nIdx) => {
          const noteMap = objectsMap.get(noteId);
          if (noteMap instanceof Y.Map) {
            noteMap.set('x', frameX + 24 + nIdx * 230);
            noteMap.set('y', frameY + 48);
            noteMap.set('updatedAt', Date.now());
          }
        });
      });
      return;
    }

    if (proposal.type === 'diagram') {
      const nodeMap = new Map<string, CanvasObject>();
      for (const node of proposal.result.nodes) {
        const x = 100 + node.col * 240;
        const y = baseY + node.row * 160;
        const created = createCanvasObject(
          doc,
          {
            type: node.type,
            x,
            y,
            w: node.type === 'text' ? 200 : 180,
            h: node.type === 'text' ? 48 : 100,
            text: node.label,
          },
          origin,
        );
        nodeMap.set(node.key, created);
        createdIds.push(created.id);
      }

      for (const edge of proposal.result.edges) {
        const fromObj = nodeMap.get(edge.from);
        const toObj = nodeMap.get(edge.to);
        if (!fromObj || !toObj) {
          continue;
        }
        const fromPt = clipPointToObjectEdge(computeObjectCenter(toObj), fromObj);
        const toPt = clipPointToObjectEdge(computeObjectCenter(fromObj), toObj);
        const conn = createCanvasObject(
          doc,
          {
            type: 'connector',
            startPoint: fromPt,
            endPoint: toPt,
            startObjectId: fromObj.id,
            endObjectId: toObj.id,
            text: edge.label ?? '',
          },
          origin,
        );
        createdIds.push(conn.id);
      }
      return;
    }

    if (proposal.type === 'summary') {
      const frame = createCanvasObject(
        doc,
        {
          type: 'frame',
          title: 'Board Summary & Action Items',
          x: 80,
          y: baseY,
          w: 720,
          h: 340,
        },
        origin,
      );
      createdIds.push(frame.id);

      const summaryNote = createCanvasObject(
        doc,
        {
          type: 'sticky',
          x: 110,
          y: baseY + 40,
          w: 310,
          h: 220,
          color: '#bfdbfe',
          text: [
            proposal.result.summary,
            proposal.result.themes.length > 0 ? `Themes: ${proposal.result.themes.join(', ')}` : '',
            proposal.result.decisions.length > 0
              ? `Decisions: ${proposal.result.decisions.join('; ')}`
              : '',
          ]
            .filter(Boolean)
            .join('\n\n'),
        },
        origin,
      );
      createdIds.push(summaryNote.id);

      const actionsText =
        proposal.result.actionItems.length > 0
          ? proposal.result.actionItems
              .map((a, i) => `${i + 1}. ${a.text}${a.owner ? ` (@${a.owner})` : ''}`)
              .join('\n')
          : 'No explicit action items identified.';

      const actionsNote = createCanvasObject(
        doc,
        {
          type: 'sticky',
          x: 450,
          y: baseY + 40,
          w: 310,
          h: 220,
          color: '#bbf7d0',
          text: `Action Items:\n${actionsText}`,
        },
        origin,
      );
      createdIds.push(actionsNote.id);
    }
  }, origin);

  return createdIds;
}
