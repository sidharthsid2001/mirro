import * as Y from 'yjs';
import {
  AiApplicationMarkerSchema,
  CanvasObjectSchema,
  StickyNoteSchema,
  type AiApplicationMarker,
  type AiClusterOutput,
  type AiDiagramOutput,
  type AiSummaryOutput,
  type BoardObjectType,
  type CanvasObject,
  type Point,
} from './schemas.js';

export const OBJECTS_MAP_NAME = 'objects';
export const LEGACY_NOTES_MAP_NAME = 'notes';
export const AI_APPLICATIONS_MAP_NAME = 'aiApplications';
export const LOCAL_EDIT_ORIGIN = 'local-edit';
export const MIGRATION_ORIGIN = 'migration';

export const STICKY_COLORS = ['#fef08a', '#bfdbfe', '#bbf7d0', '#fecdd3', '#ddd6fe'] as const;

export function getObjectsMap(doc: Y.Doc): Y.Map<Y.Map<unknown>> {
  return doc.getMap<Y.Map<unknown>>(OBJECTS_MAP_NAME);
}

export function getLegacyNotesMap(doc: Y.Doc): Y.Map<unknown> {
  return doc.getMap<unknown>(LEGACY_NOTES_MAP_NAME);
}

export function getAiApplicationsMap(doc: Y.Doc): Y.Map<unknown> {
  return doc.getMap<unknown>(AI_APPLICATIONS_MAP_NAME);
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

export type AiProposalInput =
  | { type: 'cluster'; result: AiClusterOutput }
  | { type: 'diagram'; result: AiDiagramOutput }
  | { type: 'summary'; result: AiSummaryOutput };

export interface AiApplyOptions {
  jobId?: string;
  fencingToken?: number;
  baseY?: number;
  appliedAt?: number;
}

export interface AiManifestNotePatch {
  noteId: string;
  targetX: number;
  targetY: number;
}

export interface AiProposalManifest {
  schemaVersion: 1;
  jobId: string;
  proposalType: 'cluster' | 'diagram' | 'summary';
  baseY: number;
  createdSpecs: CreateObjectOptions[];
  repositionedNotes: AiManifestNotePatch[];
  manifestHash: string;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256SyncHex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 =
        ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^
        ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^
        (w[i - 15]! >>> 3);
      const s1 =
        ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^
        ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^
        (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, '0'))
    .join('');
}

export function deriveAiObjectId(jobId: string, kind: string, stableKey: string): string {
  const shortJob = jobId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'job';
  const digest = sha256SyncHex(`${jobId}:${kind}:${stableKey}`).slice(0, 20);
  return `ai-${shortJob}-${kind}-${digest}`;
}

export function computeAiBaseY(objects: readonly CanvasObject[]): number {
  let baseY = 80;
  for (const obj of objects) {
    baseY = Math.max(baseY, obj.y + obj.h + 80);
  }
  return baseY;
}

function canonicalSortJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalSortJson(item));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        out[key] = canonicalSortJson(v);
      }
    }
    return out;
  }
  return value;
}

function normalizeSpecForManifest(spec: CreateObjectOptions): Record<string, unknown> {
  const base: Record<string, unknown> = {
    id: spec.id,
    type: spec.type,
    x: spec.x ?? 0,
    y: spec.y ?? 0,
    w: spec.w ?? 0,
    h: spec.h ?? 0,
    rotation: 0,
    text: spec.text ?? (spec.type === 'text' ? 'Double-click to edit' : ''),
  };
  switch (spec.type) {
    case 'sticky':
      base.color = spec.color ?? '#fef08a';
      base.fontSize = spec.fontSize ?? 15;
      break;
    case 'rect':
      base.fill = spec.fill ?? '#dbeafe';
      base.stroke = spec.stroke ?? '#2563eb';
      base.strokeWidth = spec.strokeWidth ?? 2;
      break;
    case 'ellipse':
      base.fill = spec.fill ?? '#dcfce7';
      base.stroke = spec.stroke ?? '#16a34a';
      base.strokeWidth = spec.strokeWidth ?? 2;
      break;
    case 'text':
      base.color = spec.color ?? '#0f172a';
      base.fontSize = spec.fontSize ?? 20;
      break;
    case 'frame':
      base.title = spec.title ?? 'Frame';
      base.fill = spec.fill ?? '#f8fafc';
      base.stroke = spec.stroke ?? '#94a3b8';
      base.strokeWidth = spec.strokeWidth ?? 2;
      break;
    case 'connector':
      base.startPoint = spec.startPoint ?? { x: 0, y: 0 };
      base.endPoint = spec.endPoint ?? { x: 180, y: 0 };
      base.startObjectId = spec.startObjectId ?? null;
      base.endObjectId = spec.endObjectId ?? null;
      base.stroke = spec.stroke ?? '#334155';
      base.strokeWidth = spec.strokeWidth ?? 2.5;
      base.arrowEnd = spec.arrowEnd ?? true;
      break;
  }
  return base;
}

export function buildAiProposalManifest(
  jobId: string,
  proposal: AiProposalInput,
  baseY: number,
): AiProposalManifest {
  const createdSpecs: CreateObjectOptions[] = [];
  const repositionedNotes: AiManifestNotePatch[] = [];

  if (proposal.type === 'cluster') {
    proposal.result.clusters.forEach((cluster, idx) => {
      const frameW = Math.max(460, cluster.noteIds.length * 230 + 40);
      const frameH = 260;
      const frameX = 80 + (idx % 2) * (frameW + 60);
      const frameY = baseY + Math.floor(idx / 2) * (frameH + 80);

      createdSpecs.push({
        id: deriveAiObjectId(jobId, 'frame', `${idx}:${cluster.title}`),
        type: 'frame',
        title: cluster.title,
        x: frameX,
        y: frameY,
        w: frameW,
        h: frameH,
        fill: '#f8fafc',
        stroke: '#94a3b8',
        strokeWidth: 2,
      });

      cluster.noteIds.forEach((noteId, nIdx) => {
        repositionedNotes.push({
          noteId,
          targetX: frameX + 24 + nIdx * 230,
          targetY: frameY + 48,
        });
      });
    });
  } else if (proposal.type === 'diagram') {
    const nodeObjects = new Map<string, CanvasObject>();
    for (const node of proposal.result.nodes) {
      const id = deriveAiObjectId(jobId, 'node', node.key);
      const x = 100 + node.col * 240;
      const y = baseY + node.row * 160;
      const w = node.type === 'text' ? 200 : 180;
      const h = node.type === 'text' ? 48 : 100;
      const spec: CreateObjectOptions = {
        id,
        type: node.type,
        x,
        y,
        w,
        h,
        text: node.label,
        ...(node.type === 'rect' ? { fill: '#dbeafe', stroke: '#2563eb', strokeWidth: 2 } : {}),
        ...(node.type === 'ellipse' ? { fill: '#dcfce7', stroke: '#16a34a', strokeWidth: 2 } : {}),
        ...(node.type === 'text' ? { color: '#0f172a', fontSize: 20 } : {}),
      };
      createdSpecs.push(spec);
      nodeObjects.set(node.key, {
        id,
        type: node.type,
        x,
        y,
        w,
        h,
        text: node.label,
        rotation: 0,
        zIndex: 1,
        updatedAt: 0,
      } as CanvasObject);
    }

    proposal.result.edges.forEach((edge, idx) => {
      const fromObj = nodeObjects.get(edge.from);
      const toObj = nodeObjects.get(edge.to);
      if (!fromObj || !toObj) {
        return;
      }
      const startPoint = clipPointToObjectEdge(computeObjectCenter(toObj), fromObj);
      const endPoint = clipPointToObjectEdge(computeObjectCenter(fromObj), toObj);
      const box = connectorBoundingBox(startPoint, endPoint);
      createdSpecs.push({
        id: deriveAiObjectId(jobId, 'edge', `${idx}:${edge.from}:${edge.to}`),
        type: 'connector',
        x: box.x,
        y: box.y,
        w: box.w,
        h: box.h,
        startPoint,
        endPoint,
        startObjectId: fromObj.id,
        endObjectId: toObj.id,
        text: edge.label ?? '',
        stroke: '#334155',
        strokeWidth: 2.5,
        arrowEnd: true,
      });
    });
  } else if (proposal.type === 'summary') {
    createdSpecs.push({
      id: deriveAiObjectId(jobId, 'summary', 'frame'),
      type: 'frame',
      title: 'Board Summary & Action Items',
      x: 80,
      y: baseY,
      w: 720,
      h: 340,
      fill: '#f8fafc',
      stroke: '#94a3b8',
      strokeWidth: 2,
    });

    createdSpecs.push({
      id: deriveAiObjectId(jobId, 'summary', 'notes'),
      type: 'sticky',
      x: 110,
      y: baseY + 40,
      w: 310,
      h: 220,
      color: '#bfdbfe',
      fontSize: 15,
      text: [
        proposal.result.summary,
        proposal.result.themes.length > 0 ? `Themes: ${proposal.result.themes.join(', ')}` : '',
        proposal.result.decisions.length > 0
          ? `Decisions: ${proposal.result.decisions.join('; ')}`
          : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
    });

    const actionsText =
      proposal.result.actionItems.length > 0
        ? proposal.result.actionItems
            .map((a, i) => `${i + 1}. ${a.text}${a.owner ? ` (@${a.owner})` : ''}`)
            .join('\n')
        : 'No explicit action items identified.';

    createdSpecs.push({
      id: deriveAiObjectId(jobId, 'summary', 'actions'),
      type: 'sticky',
      x: 450,
      y: baseY + 40,
      w: 310,
      h: 220,
      color: '#bbf7d0',
      fontSize: 15,
      text: `Action Items:\n${actionsText}`,
    });
  }

  const canonical = canonicalSortJson({
    schemaVersion: 1,
    jobId,
    proposalType: proposal.type,
    baseY,
    createdItems: createdSpecs
      .map(normalizeSpecForManifest)
      .sort((a, b) => String(a.id).localeCompare(String(b.id))),
    repositionedNotes: [...repositionedNotes].sort((a, b) => a.noteId.localeCompare(b.noteId)),
  });
  const manifestHash = sha256SyncHex(JSON.stringify(canonical));

  return {
    schemaVersion: 1,
    jobId,
    proposalType: proposal.type,
    baseY,
    createdSpecs,
    repositionedNotes,
    manifestHash,
  };
}

function objectMatchesSpec(obj: CanvasObject, spec: CreateObjectOptions): boolean {
  const expected = normalizeSpecForManifest(spec);
  if (obj.id !== expected.id || obj.type !== expected.type) return false;
  if (obj.x !== expected.x || obj.y !== expected.y || obj.w !== expected.w || obj.h !== expected.h) {
    return false;
  }
  if (obj.rotation !== expected.rotation || obj.text !== expected.text) return false;

  switch (obj.type) {
    case 'sticky':
      return obj.color === expected.color && obj.fontSize === expected.fontSize;
    case 'rect':
    case 'ellipse':
      return (
        obj.fill === expected.fill &&
        obj.stroke === expected.stroke &&
        obj.strokeWidth === expected.strokeWidth
      );
    case 'text':
      return obj.color === expected.color && obj.fontSize === expected.fontSize;
    case 'frame':
      return (
        obj.title === expected.title &&
        obj.fill === expected.fill &&
        obj.stroke === expected.stroke &&
        obj.strokeWidth === expected.strokeWidth
      );
    case 'connector': {
      const sp = expected.startPoint as Point;
      const ep = expected.endPoint as Point;
      return (
        obj.startPoint.x === sp.x &&
        obj.startPoint.y === sp.y &&
        obj.endPoint.x === ep.x &&
        obj.endPoint.y === ep.y &&
        (obj.startObjectId ?? null) === (expected.startObjectId ?? null) &&
        (obj.endObjectId ?? null) === (expected.endObjectId ?? null) &&
        obj.stroke === expected.stroke &&
        obj.strokeWidth === expected.strokeWidth &&
        obj.arrowEnd === expected.arrowEnd
      );
    }
  }
}

function objectsEqualExceptPosition(a: CanvasObject, b: CanvasObject): boolean {
  if (
    a.id !== b.id ||
    a.type !== b.type ||
    a.w !== b.w ||
    a.h !== b.h ||
    a.rotation !== b.rotation ||
    a.text !== b.text ||
    a.zIndex !== b.zIndex
  ) {
    return false;
  }
  if (a.type === 'sticky' && b.type === 'sticky') {
    return a.color === b.color && a.fontSize === b.fontSize;
  }
  return false;
}

/**
 * Validates a candidate Y.Doc against the authoritative `beforeDoc` and trusted `manifest`.
 * Returns `null` when the mutation is valid, or an error string describing any violation.
 */
export function validateAiCandidateTransition(
  beforeDoc: Y.Doc,
  candidateDoc: Y.Doc,
  manifest: AiProposalManifest,
  expectedFencingToken: number,
): string | null {
  const beforeObjs = new Map(readCanvasObjects(beforeDoc).map((o) => [o.id, o]));
  const afterObjs = new Map(readCanvasObjects(candidateDoc).map((o) => [o.id, o]));

  const expectedCreatedMap = new Map(manifest.createdSpecs.map((s) => [s.id!, s]));
  const expectedPatchesMap = new Map(manifest.repositionedNotes.map((p) => [p.noteId, p]));

  // 1. Ensure no existing objects were deleted and only expected patches occurred
  for (const [id, prev] of beforeObjs) {
    const next = afterObjs.get(id);
    if (!next) {
      return `Unexpected deletion of object ${id}`;
    }
    const patch = expectedPatchesMap.get(id);
    if (patch) {
      if (next.x !== patch.targetX || next.y !== patch.targetY) {
        return `Cluster note ${id} moved to unexpected coordinates`;
      }
      if (!objectsEqualExceptPosition(prev, next)) {
        return `Cluster note ${id} modified forbidden properties`;
      }
    } else if (JSON.stringify(prev) !== JSON.stringify(next)) {
      return `Unexpected modification of unrelated object ${id}`;
    }
  }

  // 2. Ensure every newly added object matches the exact canonical manifest
  let addedCount = 0;
  for (const [id, next] of afterObjs) {
    if (beforeObjs.has(id)) {
      continue;
    }
    addedCount += 1;
    const spec = expectedCreatedMap.get(id);
    if (!spec) {
      return `Unexpected added object ${id}`;
    }
    if (!objectMatchesSpec(next, spec)) {
      return `Generated object ${id} does not match canonical manifest`;
    }
  }
  if (addedCount !== expectedCreatedMap.size) {
    return `Expected ${expectedCreatedMap.size} created objects, found ${addedCount}`;
  }

  // 3. Ensure existing aiApplications markers are untouched and exactly one valid marker was added
  const beforeMarkers = getAiApplicationsMap(beforeDoc);
  const afterMarkers = getAiApplicationsMap(candidateDoc);
  for (const key of beforeMarkers.keys()) {
    if (JSON.stringify(beforeMarkers.get(key)) !== JSON.stringify(afterMarkers.get(key))) {
      return `Unexpected modification of existing application marker ${key}`;
    }
  }
  if (afterMarkers.size !== beforeMarkers.size + 1) {
    return 'Expected exactly one new application marker';
  }
  const parsedMarker = AiApplicationMarkerSchema.safeParse(afterMarkers.get(manifest.jobId));
  if (!parsedMarker.success) {
    return 'Missing or malformed application marker';
  }
  const marker: AiApplicationMarker = parsedMarker.data;
  if (
    marker.jobId !== manifest.jobId ||
    marker.proposalType !== manifest.proposalType ||
    marker.manifestHash !== manifest.manifestHash ||
    marker.fencingToken !== expectedFencingToken ||
    JSON.stringify(marker.createdIds) !== JSON.stringify(manifest.createdSpecs.map((s) => s.id)) ||
    JSON.stringify(marker.repositionedNoteIds) !==
      JSON.stringify(manifest.repositionedNotes.map((p) => p.noteId))
  ) {
    return 'Application marker metadata mismatch';
  }

  return null;
}

/**
 * Applies a validated AI cluster, diagram, or summary proposal to `doc`
 * inside a single Yjs transaction with the specified origin (e.g. LOCAL_EDIT_ORIGIN)
 * so all resulting objects are editable, synchronized, and undoable as one unit.
 */
export function applyAiProposalToDoc(
  doc: Y.Doc,
  proposal: AiProposalInput,
  origin: unknown = LOCAL_EDIT_ORIGIN,
  options?: AiApplyOptions,
): string[] {
  const createdIds: string[] = [];
  const jobId = options?.jobId ?? crypto.randomUUID();
  const fencingToken = options?.fencingToken ?? 1;
  const appliedAt = options?.appliedAt ?? Date.now();

  doc.transact(() => {
    const objectsMap = getObjectsMap(doc);
    const markersMap = getAiApplicationsMap(doc);
    const existing = readCanvasObjects(doc);
    const baseY = options?.baseY ?? computeAiBaseY(existing);
    const manifest = buildAiProposalManifest(jobId, proposal, baseY);

    for (const spec of manifest.createdSpecs) {
      if (spec.id && objectsMap.has(spec.id)) {
        createdIds.push(spec.id);
        continue;
      }
      const created = createCanvasObject(doc, spec, origin);
      createdIds.push(created.id);
    }

    for (const patch of manifest.repositionedNotes) {
      const noteMap = objectsMap.get(patch.noteId);
      if (noteMap instanceof Y.Map) {
        noteMap.set('x', patch.targetX);
        noteMap.set('y', patch.targetY);
        noteMap.set('updatedAt', appliedAt);
      }
    }

    const marker: AiApplicationMarker = {
      schemaVersion: 1,
      jobId,
      proposalType: manifest.proposalType,
      manifestHash: manifest.manifestHash,
      fencingToken,
      createdIds: manifest.createdSpecs.map((s) => s.id!),
      repositionedNoteIds: manifest.repositionedNotes.map((p) => p.noteId),
      appliedAt,
    };
    markersMap.set(jobId, marker);
  }, origin);

  return createdIds;
}
