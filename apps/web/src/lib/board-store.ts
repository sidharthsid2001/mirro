import type * as Y from 'yjs';
import { StickyNoteSchema, type StickyNote } from '@mirro/shared';

const NOTES_MAP_NAME = 'notes';

export const STICKY_COLORS = ['#fef08a', '#bfdbfe', '#bbf7d0', '#fecdd3', '#ddd6fe'] as const;

export function getNotesMap(doc: Y.Doc): Y.Map<StickyNote> {
  return doc.getMap<StickyNote>(NOTES_MAP_NAME);
}

export function readStickyNotes(doc: Y.Doc): StickyNote[] {
  const map = getNotesMap(doc);
  const notes: StickyNote[] = [];
  for (const value of map.values()) {
    const parsed = StickyNoteSchema.safeParse(value);
    if (parsed.success) {
      notes.push(parsed.data);
    }
  }
  return notes.sort((a, b) => a.updatedAt - b.updatedAt || a.id.localeCompare(b.id));
}

export function createStickyNote(
  doc: Y.Doc,
  input?: Partial<Pick<StickyNote, 'x' | 'y' | 'text' | 'color'>>,
): StickyNote {
  const map = getNotesMap(doc);
  const count = map.size;
  const note: StickyNote = {
    id: crypto.randomUUID(),
    type: 'sticky',
    x: input?.x ?? 48 + (count % 4) * 230,
    y: input?.y ?? 48 + Math.floor(count / 4) * 180,
    w: 210,
    h: 150,
    text: input?.text ?? '',
    color: input?.color ?? STICKY_COLORS[count % STICKY_COLORS.length] ?? '#fef08a',
    updatedAt: Date.now(),
  };
  map.set(note.id, note);
  return note;
}

export function updateStickyNote(
  doc: Y.Doc,
  id: string,
  patch: Partial<Pick<StickyNote, 'x' | 'y' | 'text' | 'color'>>,
): void {
  const map = getNotesMap(doc);
  const existing = map.get(id);
  if (!existing) {
    return;
  }
  map.set(id, {
    ...existing,
    ...patch,
    updatedAt: Date.now(),
  });
}

export function deleteStickyNote(doc: Y.Doc, id: string): void {
  getNotesMap(doc).delete(id);
}
