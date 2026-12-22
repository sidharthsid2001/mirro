import type * as Y from 'yjs';
import type { CanvasObject, ConnectorObject } from '@mirro/shared';
import type { WorldBounds } from './viewport';

export {
  LEGACY_NOTES_MAP_NAME,
  LOCAL_EDIT_ORIGIN,
  MIGRATION_ORIGIN,
  OBJECTS_MAP_NAME,
  STICKY_COLORS,
  clipPointToObjectEdge,
  computeObjectCenter,
  createCanvasObject,
  deleteCanvasObjects,
  getLegacyNotesMap,
  getObjectsMap,
  migrateLegacyNotesToObjects,
  readCanvasObject,
  readCanvasObjects,
  updateCanvasObject,
  type CanvasObjectPatch,
  type CreateObjectOptions,
} from '@mirro/shared';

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

export type { Y };
