import Konva from 'konva';
import type {
  CanvasObject,
  ConnectorObject,
  EllipseObject,
  FrameObject,
  RectObject,
  StickyNote,
  TextObject,
} from '@mirro/shared';
import { getNormalizedObjectBounds } from './viewport';

export const DEFAULT_EXPORT_MARGIN = 48;
export const MAX_EXPORT_DIMENSION = 16384;
export const MAX_EXPORT_AREA = 64_000_000;
const SVG_FONT_FAMILY =
  "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";

export interface ExportBounds {
  minX: number;
  minY: number;
  width: number;
  height: number;
}

export class ExportLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExportLimitError';
  }
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function computeExportBounds(
  objects: readonly CanvasObject[],
  margin = DEFAULT_EXPORT_MARGIN,
): ExportBounds {
  if (objects.length === 0) {
    return { minX: 0, minY: 0, width: 800, height: 600 };
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < objects.length; i++) {
    const b = getNormalizedObjectBounds(objects[i]!);
    if (b.minX < minX) minX = b.minX;
    if (b.minY < minY) minY = b.minY;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
  }

  const paddedMinX = Math.floor(minX - margin);
  const paddedMinY = Math.floor(minY - margin);
  const paddedMaxX = Math.ceil(maxX + margin);
  const paddedMaxY = Math.ceil(maxY + margin);

  return {
    minX: paddedMinX,
    minY: paddedMinY,
    width: Math.max(1, paddedMaxX - paddedMinX),
    height: Math.max(1, paddedMaxY - paddedMinY),
  };
}

export function sortObjectsForExport(objects: readonly CanvasObject[]): CanvasObject[] {
  const rank = (obj: CanvasObject): number => {
    if (obj.type === 'frame') return 0;
    if (obj.type === 'connector') return 1;
    return 2;
  };
  return [...objects].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    return a.zIndex - b.zIndex;
  });
}

export function computeSafeExportScale(
  width: number,
  height: number,
  requestedScale = 2,
): { pixelRatio: number; clamped: boolean } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new ExportLimitError('Invalid board dimensions for raster export.');
  }
  if (
    width > MAX_EXPORT_DIMENSION ||
    height > MAX_EXPORT_DIMENSION ||
    width * height > MAX_EXPORT_AREA
  ) {
    throw new ExportLimitError(
      `Board bounds (${width}x${height}px) exceed browser canvas limits. Export as SVG instead.`,
    );
  }
  const maxByDim = Math.min(MAX_EXPORT_DIMENSION / width, MAX_EXPORT_DIMENSION / height);
  const maxByArea = Math.sqrt(MAX_EXPORT_AREA / (width * height));
  const safeScale = Math.max(1, Math.min(requestedScale, maxByDim, maxByArea));
  return {
    pixelRatio: safeScale,
    clamped: safeScale < requestedScale,
  };
}

function wrapTextLines(text: string, maxWidth: number, fontSize: number): string[] {
  if (!text) return [];
  const avgCharWidth = Math.max(5, fontSize * 0.56);
  const maxChars = Math.max(4, Math.floor(maxWidth / avgCharWidth));
  const paragraphs = text.split(/\r?\n/);
  const lines: string[] = [];

  for (const para of paragraphs) {
    if (!para) {
      lines.push('');
      continue;
    }
    const words = para.split(/\s+/);
    let current = '';
    for (const word of words) {
      if (!current) {
        current = word;
      } else if (current.length + 1 + word.length <= maxChars) {
        current += ` ${word}`;
      } else {
        lines.push(current);
        current = word;
      }
    }
    if (current) {
      lines.push(current);
    }
  }
  return lines;
}

function renderSvgTextBlock(params: {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  fontSize: number;
  fill: string;
  align?: 'left' | 'center';
  verticalAlign?: 'top' | 'middle';
}): string {
  const lines = wrapTextLines(params.text, params.width, params.fontSize);
  if (lines.length === 0) return '';

  const lineHeight = Math.round(params.fontSize * 1.3);
  const maxLines = Math.max(1, Math.floor(params.height / lineHeight));
  const visibleLines = lines.slice(0, maxLines);
  const totalTextHeight = visibleLines.length * lineHeight;

  const startY =
    params.verticalAlign === 'middle'
      ? params.y + Math.max(params.fontSize, (params.height - totalTextHeight) / 2 + params.fontSize * 0.85)
      : params.y + params.fontSize;

  const anchor = params.align === 'center' ? 'middle' : 'start';
  const textX = params.align === 'center' ? params.x + params.width / 2 : params.x;

  const tspans = visibleLines
    .map(
      (line, idx) =>
        `<tspan x="${textX}" y="${Math.round((startY + idx * lineHeight) * 100) / 100}">${escapeXml(line || ' ')}</tspan>`,
    )
    .join('');

  return `<text font-family="${SVG_FONT_FAMILY}" font-size="${params.fontSize}" fill="${escapeXml(params.fill)}" text-anchor="${anchor}">${tspans}</text>`;
}

function serializeConnectorSvg(obj: ConnectorObject): string {
  const { startPoint, endPoint, stroke, strokeWidth, arrowEnd } = obj;
  const line = `<line x1="${startPoint.x}" y1="${startPoint.y}" x2="${endPoint.x}" y2="${endPoint.y}" stroke="${escapeXml(stroke)}" stroke-width="${strokeWidth}" stroke-linecap="round" />`;
  if (!arrowEnd) {
    return line;
  }
  const dx = endPoint.x - startPoint.x;
  const dy = endPoint.y - startPoint.y;
  const len = Math.hypot(dx, dy);
  if (len < 1) {
    return line;
  }
  const ux = dx / len;
  const uy = dy / len;
  const arrowLen = 10;
  const arrowHalfW = 5;
  const baseX = endPoint.x - ux * arrowLen;
  const baseY = endPoint.y - uy * arrowLen;
  const leftX = baseX - uy * arrowHalfW;
  const leftY = baseY + ux * arrowHalfW;
  const rightX = baseX + uy * arrowHalfW;
  const rightY = baseY - ux * arrowHalfW;
  const pts = `${endPoint.x},${endPoint.y} ${leftX.toFixed(2)},${leftY.toFixed(2)} ${rightX.toFixed(2)},${rightY.toFixed(2)}`;
  return `<g>${line}<polygon points="${pts}" fill="${escapeXml(stroke)}" /></g>`;
}

function serializeObjectSvg(obj: CanvasObject): string {
  if (obj.type === 'connector') {
    return serializeConnectorSvg(obj);
  }

  let inner = '';
  switch (obj.type) {
    case 'frame': {
      const tabW = Math.min(obj.w, Math.max(120, obj.title.length * 9 + 24));
      inner = [
        `<rect x="${obj.x}" y="${obj.y}" width="${obj.w}" height="${obj.h}" rx="8" ry="8" fill="${escapeXml(obj.fill)}" stroke="${escapeXml(obj.stroke)}" stroke-width="${obj.strokeWidth}" stroke-dasharray="6 4" />`,
        `<rect x="${obj.x}" y="${obj.y - 28}" width="${tabW}" height="24" rx="6" ry="6" fill="#475569" />`,
        `<text x="${obj.x + 10}" y="${obj.y - 12}" font-family="${SVG_FONT_FAMILY}" font-size="13" font-weight="700" fill="#ffffff">${escapeXml(obj.title || 'Frame')}</text>`,
      ].join('');
      break;
    }
    case 'sticky': {
      inner = [
        `<rect x="${obj.x}" y="${obj.y}" width="${obj.w}" height="${obj.h}" rx="8" ry="8" fill="${escapeXml(obj.color)}" stroke="rgba(15, 23, 42, 0.16)" stroke-width="1" />`,
        obj.text
          ? renderSvgTextBlock({
              text: obj.text,
              x: obj.x + 12,
              y: obj.y + 12,
              width: Math.max(20, obj.w - 24),
              height: Math.max(20, obj.h - 24),
              fontSize: obj.fontSize,
              fill: '#0f172a',
              align: 'left',
              verticalAlign: 'top',
            })
          : '',
      ].join('');
      break;
    }
    case 'rect': {
      inner = [
        `<rect x="${obj.x}" y="${obj.y}" width="${obj.w}" height="${obj.h}" rx="6" ry="6" fill="${escapeXml(obj.fill)}" stroke="${escapeXml(obj.stroke)}" stroke-width="${obj.strokeWidth}" />`,
        obj.text
          ? renderSvgTextBlock({
              text: obj.text,
              x: obj.x + 10,
              y: obj.y + 10,
              width: Math.max(20, obj.w - 20),
              height: Math.max(20, obj.h - 20),
              fontSize: 14,
              fill: '#0f172a',
              align: 'center',
              verticalAlign: 'middle',
            })
          : '',
      ].join('');
      break;
    }
    case 'ellipse': {
      const rx = Math.max(10, obj.w / 2);
      const ry = Math.max(10, obj.h / 2);
      inner = [
        `<ellipse cx="${obj.x + obj.w / 2}" cy="${obj.y + obj.h / 2}" rx="${rx}" ry="${ry}" fill="${escapeXml(obj.fill)}" stroke="${escapeXml(obj.stroke)}" stroke-width="${obj.strokeWidth}" />`,
        obj.text
          ? renderSvgTextBlock({
              text: obj.text,
              x: obj.x + 12,
              y: obj.y + 12,
              width: Math.max(20, obj.w - 24),
              height: Math.max(20, obj.h - 24),
              fontSize: 14,
              fill: '#0f172a',
              align: 'center',
              verticalAlign: 'middle',
            })
          : '',
      ].join('');
      break;
    }
    case 'text': {
      inner = renderSvgTextBlock({
        text: obj.text || 'Text',
        x: obj.x + 4,
        y: obj.y + 4,
        width: Math.max(20, obj.w - 8),
        height: Math.max(20, obj.h - 8),
        fontSize: obj.fontSize,
        fill: obj.color,
        align: 'left',
        verticalAlign: 'top',
      });
      break;
    }
  }

  if (obj.rotation % 360 !== 0) {
    return `<g transform="rotate(${obj.rotation} ${obj.x} ${obj.y})">${inner}</g>`;
  }
  return inner;
}

export function serializeBoardToSvg(
  objects: readonly CanvasObject[],
  options?: { margin?: number; title?: string },
): string {
  const bounds = computeExportBounds(objects, options?.margin ?? DEFAULT_EXPORT_MARGIN);
  const sorted = sortObjectsForExport(objects);
  const safeTitle = options?.title ? `<title>${escapeXml(options.title)}</title>` : '';
  const body = sorted.map((obj) => serializeObjectSvg(obj)).join('');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg xmlns="http://www.w3.org/2000/svg" width="${bounds.width}" height="${bounds.height}" viewBox="${bounds.minX} ${bounds.minY} ${bounds.width} ${bounds.height}">`,
    safeTitle,
    `<rect x="${bounds.minX}" y="${bounds.minY}" width="${bounds.width}" height="${bounds.height}" fill="#ffffff" />`,
    body,
    '</svg>',
  ].join('');
}

function addKonvaObject(parent: Konva.Group, obj: CanvasObject): void {
  if (obj.type === 'connector') {
    const points = [obj.startPoint.x, obj.startPoint.y, obj.endPoint.x, obj.endPoint.y];
    if (obj.arrowEnd) {
      parent.add(
        new Konva.Arrow({
          points,
          stroke: obj.stroke,
          fill: obj.stroke,
          strokeWidth: obj.strokeWidth,
          pointerLength: 10,
          pointerWidth: 10,
        }),
      );
    } else {
      parent.add(
        new Konva.Line({
          points,
          stroke: obj.stroke,
          strokeWidth: obj.strokeWidth,
        }),
      );
    }
    return;
  }

  const group = new Konva.Group({
    x: obj.x,
    y: obj.y,
    width: obj.w,
    height: obj.h,
    rotation: obj.rotation,
  });

  switch (obj.type) {
    case 'frame': {
      const frame = obj as FrameObject;
      group.add(
        new Konva.Rect({
          width: frame.w,
          height: frame.h,
          fill: frame.fill,
          stroke: frame.stroke,
          strokeWidth: frame.strokeWidth,
          dash: [6, 4],
          cornerRadius: 8,
        }),
      );
      group.add(
        new Konva.Rect({
          x: 0,
          y: -28,
          width: Math.min(frame.w, Math.max(120, frame.title.length * 9 + 24)),
          height: 24,
          fill: '#475569',
          cornerRadius: [6, 6, 0, 0],
        }),
      );
      group.add(
        new Konva.Text({
          x: 10,
          y: -23,
          text: frame.title || 'Frame',
          fontSize: 13,
          fontStyle: 'bold',
          fontFamily: SVG_FONT_FAMILY,
          fill: '#ffffff',
        }),
      );
      break;
    }
    case 'sticky': {
      const sticky = obj as StickyNote;
      group.add(
        new Konva.Rect({
          width: sticky.w,
          height: sticky.h,
          fill: sticky.color,
          cornerRadius: 8,
          stroke: 'rgba(15, 23, 42, 0.16)',
          strokeWidth: 1,
          shadowEnabled: true,
          shadowColor: 'rgba(15, 23, 42, 0.14)',
          shadowBlur: 10,
          shadowOffsetY: 4,
        }),
      );
      if (sticky.text) {
        group.add(
          new Konva.Text({
            x: 12,
            y: 12,
            width: Math.max(20, sticky.w - 24),
            height: Math.max(20, sticky.h - 24),
            text: sticky.text,
            fontSize: sticky.fontSize,
            fontFamily: SVG_FONT_FAMILY,
            fill: '#0f172a',
            wrap: 'word',
            ellipsis: true,
          }),
        );
      }
      break;
    }
    case 'rect': {
      const rect = obj as RectObject;
      group.add(
        new Konva.Rect({
          width: rect.w,
          height: rect.h,
          fill: rect.fill,
          stroke: rect.stroke,
          strokeWidth: rect.strokeWidth,
          cornerRadius: 6,
        }),
      );
      if (rect.text) {
        group.add(
          new Konva.Text({
            x: 10,
            y: 10,
            width: Math.max(20, rect.w - 20),
            height: Math.max(20, rect.h - 20),
            text: rect.text,
            fontSize: 14,
            fontFamily: SVG_FONT_FAMILY,
            fill: '#0f172a',
            align: 'center',
            verticalAlign: 'middle',
            wrap: 'word',
          }),
        );
      }
      break;
    }
    case 'ellipse': {
      const el = obj as EllipseObject;
      group.add(
        new Konva.Ellipse({
          x: el.w / 2,
          y: el.h / 2,
          radiusX: Math.max(10, el.w / 2),
          radiusY: Math.max(10, el.h / 2),
          fill: el.fill,
          stroke: el.stroke,
          strokeWidth: el.strokeWidth,
        }),
      );
      if (el.text) {
        group.add(
          new Konva.Text({
            x: 12,
            y: 12,
            width: Math.max(20, el.w - 24),
            height: Math.max(20, el.h - 24),
            text: el.text,
            fontSize: 14,
            fontFamily: SVG_FONT_FAMILY,
            fill: '#0f172a',
            align: 'center',
            verticalAlign: 'middle',
            wrap: 'word',
          }),
        );
      }
      break;
    }
    case 'text': {
      const txt = obj as TextObject;
      group.add(
        new Konva.Text({
          x: 4,
          y: 4,
          width: Math.max(20, txt.w - 8),
          height: Math.max(20, txt.h - 8),
          text: txt.text || 'Text',
          fontSize: txt.fontSize,
          fontFamily: SVG_FONT_FAMILY,
          fill: txt.color,
          wrap: 'word',
        }),
      );
      break;
    }
  }

  parent.add(group);
}

export function renderBoardToDataUrl(
  objects: readonly CanvasObject[],
  options?: {
    mimeType?: 'image/png' | 'image/jpeg';
    quality?: number;
    margin?: number;
    pixelRatio?: number;
  },
): {
  dataUrl: string;
  bounds: ExportBounds;
  pixelRatio: number;
  widthPx: number;
  heightPx: number;
} {
  const bounds = computeExportBounds(objects, options?.margin ?? DEFAULT_EXPORT_MARGIN);
  const { pixelRatio } = computeSafeExportScale(
    bounds.width,
    bounds.height,
    options?.pixelRatio ?? 2,
  );
  const mimeType = options?.mimeType ?? 'image/png';
  const container = document.createElement('div');
  const stage = new Konva.Stage({
    container,
    width: bounds.width,
    height: bounds.height,
  });

  try {
    const layer = new Konva.Layer();
    layer.add(
      new Konva.Rect({
        x: 0,
        y: 0,
        width: bounds.width,
        height: bounds.height,
        fill: '#ffffff',
      }),
    );

    const worldGroup = new Konva.Group({
      x: -bounds.minX,
      y: -bounds.minY,
    });
    const sorted = sortObjectsForExport(objects);
    for (let i = 0; i < sorted.length; i++) {
      addKonvaObject(worldGroup, sorted[i]!);
    }
    layer.add(worldGroup);
    stage.add(layer);
    layer.draw();

    const dataUrl = stage.toDataURL({
      mimeType,
      quality: options?.quality ?? 0.92,
      pixelRatio,
    });
    if (!dataUrl || dataUrl === 'data:,') {
      throw new ExportLimitError('Browser failed to allocate export canvas.');
    }

    return {
      dataUrl,
      bounds,
      pixelRatio,
      widthPx: Math.round(bounds.width * pixelRatio),
      heightPx: Math.round(bounds.height * pixelRatio),
    };
  } finally {
    stage.destroy();
  }
}

export function dataUrlToBytes(dataUrl: string): Uint8Array {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx < 0) {
    throw new Error('Invalid data URL');
  }
  const base64 = dataUrl.slice(commaIdx + 1);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Builds a spec-compliant PDF 1.4 document embedding a single JPEG image fitted
 * to an A4 Portrait or Landscape page with 36pt (0.5in) margins.
 */
export function buildPdfFromJpeg(
  jpegBytes: Uint8Array,
  imgWidth: number,
  imgHeight: number,
): Uint8Array {
  const isLandscape = imgWidth >= imgHeight;
  const pageW = isLandscape ? 841.89 : 595.28;
  const pageH = isLandscape ? 595.28 : 841.89;
  const margin = 36;
  const availW = pageW - margin * 2;
  const availH = pageH - margin * 2;
  const scale = Math.min(availW / imgWidth, availH / imgHeight);
  const drawW = imgWidth * scale;
  const drawH = imgHeight * scale;
  const offsetX = (pageW - drawW) / 2;
  const offsetY = (pageH - drawH) / 2;

  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [];
  let cursor = 0;

  const pushBytes = (bytes: Uint8Array) => {
    chunks.push(bytes);
    cursor += bytes.length;
  };
  const pushStr = (str: string) => pushBytes(encoder.encode(str));

  pushBytes(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xff, 0xff, 0xff, 0xff, 0x0a]));

  offsets.push(cursor);
  pushStr('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  offsets.push(cursor);
  pushStr('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n');

  offsets.push(cursor);
  pushStr(
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW.toFixed(2)} ${pageH.toFixed(2)}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>\nendobj\n`,
  );

  offsets.push(cursor);
  pushStr(
    `4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${imgWidth} /Height ${imgHeight} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`,
  );
  pushBytes(jpegBytes);
  pushStr('\nendstream\nendobj\n');

  const contentStream = `q\n${drawW.toFixed(2)} 0 0 ${drawH.toFixed(2)} ${offsetX.toFixed(2)} ${offsetY.toFixed(2)} cm\n/Im0 Do\nQ\n`;
  offsets.push(cursor);
  pushStr(`5 0 obj\n<< /Length ${contentStream.length} >>\nstream\n${contentStream}endstream\nendobj\n`);

  const xrefStart = cursor;
  pushStr(`xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`);
  for (const off of offsets) {
    pushStr(`${String(off).padStart(10, '0')} 00000 n \n`);
  }
  pushStr(`trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);

  const out = new Uint8Array(cursor);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}

export function exportBoardToPngBlob(
  objects: readonly CanvasObject[],
  options?: { margin?: number; pixelRatio?: number },
): Blob {
  const { dataUrl } = renderBoardToDataUrl(objects, {
    mimeType: 'image/png',
    margin: options?.margin,
    pixelRatio: options?.pixelRatio ?? 2,
  });
  return new Blob([dataUrlToBytes(dataUrl) as BlobPart], { type: 'image/png' });
}

export function exportBoardToSvgBlob(
  objects: readonly CanvasObject[],
  options?: { margin?: number; title?: string },
): Blob {
  const svg = serializeBoardToSvg(objects, options);
  return new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
}

export function exportBoardToPdfBlob(
  objects: readonly CanvasObject[],
  options?: { margin?: number; pixelRatio?: number },
): Blob {
  const { dataUrl, widthPx, heightPx } = renderBoardToDataUrl(objects, {
    mimeType: 'image/jpeg',
    quality: 0.92,
    margin: options?.margin,
    pixelRatio: options?.pixelRatio ?? 2,
  });
  const pdfBytes = buildPdfFromJpeg(dataUrlToBytes(dataUrl), widthPx, heightPx);
  return new Blob([pdfBytes as BlobPart], { type: 'application/pdf' });
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
