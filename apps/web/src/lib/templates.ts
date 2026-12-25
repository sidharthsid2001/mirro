import * as Y from 'yjs';
import {
  canPerformBoardAction,
  createCanvasObject,
  readCanvasObjects,
  type BoardRole,
  type CanvasObject,
  type CreateObjectOptions,
} from '@mirro/shared';
import { LOCAL_EDIT_ORIGIN } from './board-store';
import { getNormalizedObjectBounds } from './viewport';

export type BoardTemplateId = 'retrospective' | 'user-journey';

export interface BoardTemplateDefinition {
  id: BoardTemplateId;
  label: string;
  description: string;
}

export const BOARD_TEMPLATES: readonly BoardTemplateDefinition[] = [
  {
    id: 'retrospective',
    label: 'Retrospective',
    description: 'Three-column board: What went well, What to improve, Action items',
  },
  {
    id: 'user-journey',
    label: 'User Journey',
    description: 'Five-stage journey map across actions, thoughts, pain points, and opportunities',
  },
];

export const RETROSPECTIVE_COLUMNS = [
  {
    title: 'What went well',
    fill: '#f0fdf4',
    stroke: '#86efac',
    stickyColor: '#bbf7d0',
    prompts: ['Highlight a win from this sprint', 'What helped the team move fast?'],
  },
  {
    title: 'What to improve',
    fill: '#fefce8',
    stroke: '#fde047',
    stickyColor: '#fef08a',
    prompts: ['Where did we hit friction?', 'What slowed down delivery?'],
  },
  {
    title: 'Action items',
    fill: '#eff6ff',
    stroke: '#93c5fd',
    stickyColor: '#bfdbfe',
    prompts: ['Concrete next step + owner', 'Follow-up experiment to try'],
  },
] as const;

export const USER_JOURNEY_STAGES = [
  'Awareness',
  'Consideration',
  'Onboarding',
  'First value',
  'Retention',
] as const;

export const USER_JOURNEY_ROWS = [
  { label: 'User actions', stickyColor: '#dbeafe' },
  { label: 'Thoughts and feelings', stickyColor: '#fef08a' },
  { label: 'Pain points', stickyColor: '#fecaca' },
  { label: 'Opportunities', stickyColor: '#bbf7d0' },
] as const;

export function computeTemplateOrigin(existingObjects: readonly CanvasObject[]): {
  x: number;
  y: number;
} {
  if (existingObjects.length === 0) {
    return { x: 80, y: 100 };
  }
  let minY = Infinity;
  let maxX = -Infinity;
  for (let i = 0; i < existingObjects.length; i++) {
    const bounds = getNormalizedObjectBounds(existingObjects[i]!);
    if (bounds.maxX > maxX) maxX = bounds.maxX;
    if (bounds.minY < minY) minY = bounds.minY;
  }
  return {
    x: Math.round(maxX + 100),
    y: Math.max(80, Math.round(minY + 32)),
  };
}

export function buildTemplateObjectSpecs(
  templateId: BoardTemplateId,
  origin: { x: number; y: number },
): CreateObjectOptions[] {
  const specs: CreateObjectOptions[] = [];

  if (templateId === 'retrospective') {
    const colWidth = 300;
    const colHeight = 460;
    const colGap = 32;

    RETROSPECTIVE_COLUMNS.forEach((col, colIdx) => {
      const colX = origin.x + colIdx * (colWidth + colGap);
      const colY = origin.y;

      specs.push({
        type: 'frame',
        x: colX,
        y: colY,
        w: colWidth,
        h: colHeight,
        title: col.title,
        fill: col.fill,
        stroke: col.stroke,
        strokeWidth: 2,
      });

      col.prompts.forEach((prompt, rowIdx) => {
        specs.push({
          type: 'sticky',
          x: colX + 24,
          y: colY + 28 + rowIdx * 184,
          w: 252,
          h: 156,
          text: prompt,
          color: col.stickyColor,
          fontSize: 15,
        });
      });
    });

    return specs;
  }

  // User Journey template
  const rowLabelWidth = 190;
  const stageWidth = 220;
  const colGap = 24;
  const headerHeight = 56;
  const rowHeight = 148;
  const rowGap = 20;
  const padX = 28;
  const padY = 28;

  const totalWidth =
    padX * 2 + rowLabelWidth + colGap + USER_JOURNEY_STAGES.length * stageWidth + (USER_JOURNEY_STAGES.length - 1) * colGap;
  const totalHeight =
    padY * 2 + headerHeight + rowGap + USER_JOURNEY_ROWS.length * rowHeight + (USER_JOURNEY_ROWS.length - 1) * rowGap;

  specs.push({
    type: 'frame',
    x: origin.x,
    y: origin.y,
    w: totalWidth,
    h: totalHeight,
    title: 'User Journey Map',
    fill: '#f8fafc',
    stroke: '#94a3b8',
    strokeWidth: 2,
  });

  const gridStartX = origin.x + padX + rowLabelWidth + colGap;
  const headerY = origin.y + padY;

  USER_JOURNEY_STAGES.forEach((stageName, stageIdx) => {
    const sx = gridStartX + stageIdx * (stageWidth + colGap);
    specs.push({
      type: 'rect',
      x: sx,
      y: headerY,
      w: stageWidth,
      h: headerHeight,
      text: stageName,
      fill: '#e2e8f0',
      stroke: '#475569',
      strokeWidth: 1.5,
    });

    if (stageIdx < USER_JOURNEY_STAGES.length - 1) {
      const nextX = gridStartX + (stageIdx + 1) * (stageWidth + colGap);
      specs.push({
        type: 'connector',
        startPoint: { x: sx + stageWidth + 2, y: headerY + headerHeight / 2 },
        endPoint: { x: nextX - 2, y: headerY + headerHeight / 2 },
        stroke: '#475569',
        strokeWidth: 2,
        arrowEnd: true,
      });
    }
  });

  USER_JOURNEY_ROWS.forEach((row, rowIdx) => {
    const ry = headerY + headerHeight + rowGap + rowIdx * (rowHeight + rowGap);
    specs.push({
      type: 'rect',
      x: origin.x + padX,
      y: ry,
      w: rowLabelWidth,
      h: rowHeight,
      text: row.label,
      fill: '#f1f5f9',
      stroke: '#64748b',
      strokeWidth: 1.5,
    });

    USER_JOURNEY_STAGES.forEach((stageName, stageIdx) => {
      const sx = gridStartX + stageIdx * (stageWidth + colGap);
      specs.push({
        type: 'sticky',
        x: sx + 8,
        y: ry + 8,
        w: stageWidth - 16,
        h: rowHeight - 16,
        text: `${stageName}: ${row.label}`,
        color: row.stickyColor,
        fontSize: 13,
      });
    });
  });

  return specs;
}

export function insertTemplateIntoBoard(
  doc: Y.Doc,
  templateId: BoardTemplateId,
  role: BoardRole | null,
  originTag: unknown = LOCAL_EDIT_ORIGIN,
): CanvasObject[] {
  if (!role || !canPerformBoardAction(role, 'edit')) {
    throw new Error('Only board owners and editors can insert templates.');
  }

  const existing = readCanvasObjects(doc);
  const origin = computeTemplateOrigin(existing);
  const specs = buildTemplateObjectSpecs(templateId, origin);
  const created: CanvasObject[] = [];

  doc.transact(() => {
    for (const spec of specs) {
      created.push(createCanvasObject(doc, spec, originTag));
    }
  }, originTag);

  return created;
}
