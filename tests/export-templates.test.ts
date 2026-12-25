import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  createCanvasObject,
  readCanvasObjects,
  type CanvasObject,
} from '@mirro/shared';
import { getObjectsMap, LOCAL_EDIT_ORIGIN } from '../apps/web/src/lib/board-store';
import {
  buildPdfFromJpeg,
  computeExportBounds,
  computeSafeExportScale,
  escapeXml,
  ExportLimitError,
  serializeBoardToSvg,
} from '../apps/web/src/lib/export';
import {
  computeTemplateOrigin,
  insertTemplateIntoBoard,
  RETROSPECTIVE_COLUMNS,
  USER_JOURNEY_ROWS,
  USER_JOURNEY_STAGES,
} from '../apps/web/src/lib/templates';

function makeAllSixObjects(): CanvasObject[] {
  const now = Date.now();
  return [
    {
      id: 'frame-1',
      type: 'frame',
      x: 50,
      y: 80,
      w: 500,
      h: 400,
      text: '',
      title: 'Sprint <Board> & "Notes"',
      fill: '#f8fafc',
      stroke: '#94a3b8',
      strokeWidth: 2,
      rotation: 0,
      zIndex: -10,
      updatedAt: now,
    },
    {
      id: 'sticky-1',
      type: 'sticky',
      x: 100,
      y: 130,
      w: 200,
      h: 140,
      text: 'Hello & <world> "test" \'ok\'',
      color: '#fef08a',
      fontSize: 15,
      rotation: 15,
      zIndex: 1,
      updatedAt: now,
    },
    {
      id: 'rect-1',
      type: 'rect',
      x: 340,
      y: 130,
      w: 180,
      h: 110,
      text: 'Box',
      fill: '#dbeafe',
      stroke: '#2563eb',
      strokeWidth: 2,
      rotation: 0,
      zIndex: 2,
      updatedAt: now,
    },
    {
      id: 'ellipse-1',
      type: 'ellipse',
      x: 100,
      y: 310,
      w: 160,
      h: 100,
      text: 'Oval',
      fill: '#dcfce7',
      stroke: '#16a34a',
      strokeWidth: 2,
      rotation: 0,
      zIndex: 3,
      updatedAt: now,
    },
    {
      id: 'text-1',
      type: 'text',
      x: 340,
      y: 310,
      w: 180,
      h: 80,
      text: 'Heading > Subheading',
      color: '#0f172a',
      fontSize: 20,
      rotation: 0,
      zIndex: 4,
      updatedAt: now,
    },
    {
      id: 'conn-1',
      type: 'connector',
      x: 300,
      y: 185,
      w: 40,
      h: 10,
      text: '',
      startPoint: { x: 300, y: 185 },
      endPoint: { x: 340, y: 185 },
      startObjectId: 'sticky-1',
      endObjectId: 'rect-1',
      stroke: '#334155',
      strokeWidth: 2.5,
      arrowEnd: true,
      rotation: 0,
      zIndex: 5,
      updatedAt: now,
    },
  ];
}

describe('G1 Export (SVG, Bounds, Limits, PDF)', () => {
  it('computes export bounds including off-screen objects and frame headers', () => {
    const objs = makeAllSixObjects();
    objs.push({
      id: 'offscreen-sticky',
      type: 'sticky',
      x: 4200,
      y: 3100,
      w: 200,
      h: 150,
      text: 'Far away',
      color: '#fef08a',
      fontSize: 15,
      rotation: 0,
      zIndex: 6,
      updatedAt: Date.now(),
    });

    const bounds = computeExportBounds(objs, 48);
    expect(bounds.minX).toBeLessThanOrEqual(50 - 48);
    expect(bounds.minY).toBeLessThanOrEqual(80 - 32 - 48);
    expect(bounds.minX + bounds.width).toBeGreaterThanOrEqual(4400 + 48);
    expect(bounds.minY + bounds.height).toBeGreaterThanOrEqual(3250 + 48);
  });

  it('serializes all six object types to valid SVG with XML escaping, rotation, and connectors', () => {
    const objs = makeAllSixObjects();
    const svg = serializeBoardToSvg(objs, { title: 'QA & <Board>' });

    expect(svg.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(svg).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain('<title>QA &amp; &lt;Board&gt;</title>');
    expect(svg).toContain('Sprint &lt;Board&gt; &amp; &quot;Notes&quot;');
    expect(svg).toContain('Hello &amp; &lt;world&gt;');
    expect(svg).toContain('&quot;test&quot; &apos;ok&apos;');
    expect(svg).toContain('Heading &gt;');
    expect(svg).toContain('Subheading');
    expect(svg).toContain('transform="rotate(15 100 130)"');
    expect(svg).toContain('<ellipse ');
    expect(svg).toContain('<line x1="300" y1="185" x2="340" y2="185"');
    expect(svg).toContain('<polygon points="');
    expect(svg).toContain('stroke-dasharray="6 4"');
  });

  it('escapes all XML special characters safely', () => {
    expect(escapeXml(`a&b<c>d"e'f`)).toBe('a&amp;b&lt;c&gt;d&quot;e&apos;f');
  });

  it('enforces safe raster export limits and throws ExportLimitError for oversized boards', () => {
    const clamped = computeSafeExportScale(10000, 5000, 2);
    expect(clamped.pixelRatio).toBeLessThan(2);
    expect(clamped.clamped).toBe(true);

    expect(() => computeSafeExportScale(20000, 1000, 1)).toThrow(ExportLimitError);
  });

  it('builds valid PDF 1.4 documents in landscape and portrait orientations', () => {
    const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);

    const landscapePdf = buildPdfFromJpeg(fakeJpeg, 1600, 900);
    const landscapeText = new TextDecoder().decode(landscapePdf);
    expect(landscapeText.startsWith('%PDF-1.4')).toBe(true);
    expect(landscapeText).toContain('/MediaBox [0 0 841.89 595.28]');
    expect(landscapeText).toContain('/Filter /DCTDecode');
    expect(landscapeText).toContain('xref');
    expect(landscapeText.trim().endsWith('%%EOF')).toBe(true);

    const portraitPdf = buildPdfFromJpeg(fakeJpeg, 800, 1400);
    const portraitText = new TextDecoder().decode(portraitPdf);
    expect(portraitText).toContain('/MediaBox [0 0 595.28 841.89]');
  });
});

describe('G1 Templates (Retrospective & User Journey)', () => {
  it('inserts Retrospective template with 3 columns, unique IDs, one-step undo/redo, and Yjs sync', () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    docA.on('update', (update) => Y.applyUpdate(docB, update));

    const undoManager = new Y.UndoManager(getObjectsMap(docA), {
      trackedOrigins: new Set([LOCAL_EDIT_ORIGIN]),
      captureTimeout: 450,
    });

    const existing = createCanvasObject(docA, {
      type: 'sticky',
      x: 50,
      y: 100,
      w: 180,
      h: 120,
      text: 'Pre-existing note',
    });
    undoManager.stopCapturing();

    const created = insertTemplateIntoBoard(docA, 'retrospective', 'editor');
    expect(created).toHaveLength(9);

    const allIds = new Set(created.map((o) => o.id));
    expect(allIds.size).toBe(9);
    expect(allIds.has(existing.id)).toBe(false);

    const frames = created.filter((o) => o.type === 'frame');
    expect(frames.map((f) => (f.type === 'frame' ? f.title : ''))).toEqual(
      RETROSPECTIVE_COLUMNS.map((c) => c.title),
    );
    expect(frames[0]!.x).toBeGreaterThan(existing.x + existing.w);

    const syncedObjects = readCanvasObjects(docB);
    expect(syncedObjects).toHaveLength(10);

    // One-step undo removes entire template while keeping pre-existing note
    undoManager.undo();
    expect(readCanvasObjects(docA)).toHaveLength(1);
    expect(readCanvasObjects(docA)[0]!.id).toBe(existing.id);
    expect(readCanvasObjects(docB)).toHaveLength(1);

    // One-step redo restores entire template
    undoManager.redo();
    expect(readCanvasObjects(docA)).toHaveLength(10);
    expect(readCanvasObjects(docB)).toHaveLength(10);
  });

  it('inserts User Journey template with 5 stages, 4 rows, connectors, and non-overlapping positioning', () => {
    const doc = new Y.Doc();
    const created = insertTemplateIntoBoard(doc, 'user-journey', 'owner');

    // 1 frame + 5 stage rects + 4 row rects + 20 stickies + 4 connectors = 34
    expect(created).toHaveLength(34);

    const texts = new Set(created.map((o) => o.text));
    for (const stage of USER_JOURNEY_STAGES) {
      expect(texts.has(stage)).toBe(true);
    }
    for (const row of USER_JOURNEY_ROWS) {
      expect(texts.has(row.label)).toBe(true);
    }

    const secondOrigin = computeTemplateOrigin(readCanvasObjects(doc));
    const maxRight = Math.max(...created.map((o) => o.x + o.w));
    expect(secondOrigin.x).toBeGreaterThan(maxRight);
  });

  it('blocks Commenter and Viewer from inserting templates', () => {
    const doc = new Y.Doc();
    expect(() => insertTemplateIntoBoard(doc, 'retrospective', 'commenter')).toThrow(/owners and editors/i);
    expect(() => insertTemplateIntoBoard(doc, 'user-journey', 'viewer')).toThrow(/owners and editors/i);
    expect(() => insertTemplateIntoBoard(doc, 'retrospective', null)).toThrow(/owners and editors/i);
    expect(readCanvasObjects(doc)).toHaveLength(0);
  });
});
