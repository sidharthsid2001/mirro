import { useEffect, useRef, useState } from 'react';
import { canPerformBoardAction, type BoardRole, type CanvasObject } from '@mirro/shared';
import type { MirroBoardProvider } from '../lib/board-provider';
import {
  exportBoardToPdfBlob,
  exportBoardToPngBlob,
  exportBoardToSvgBlob,
  triggerBlobDownload,
} from '../lib/export';
import {
  BOARD_TEMPLATES,
  insertTemplateIntoBoard,
  type BoardTemplateId,
} from '../lib/templates';

interface BoardActionMenusProps {
  provider: MirroBoardProvider | null;
  role: BoardRole | null;
  boardTitle: string;
  objects: readonly CanvasObject[];
}

function toSafeFilename(title: string, ext: 'png' | 'svg' | 'pdf'): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `${slug || 'mirro-board'}.${ext}`;
}

export function BoardActionMenus({
  provider,
  role,
  boardTitle,
  objects,
}: BoardActionMenusProps) {
  const [openMenu, setOpenMenu] = useState<'templates' | 'export' | null>(null);
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const actionLockRef = useRef(false);

  const canEdit = role !== null && canPerformBoardAction(role, 'edit');

  useEffect(() => {
    const handleOutsideClick = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpenMenu(null);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpenMenu(null);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  useEffect(() => {
    if (!statusMessage) return;
    const timer = window.setTimeout(() => setStatusMessage(null), 3500);
    return () => window.clearTimeout(timer);
  }, [statusMessage]);

  const handleInsertTemplate = (templateId: BoardTemplateId, label: string) => {
    if (!provider || !canEdit || actionLockRef.current) {
      return;
    }
    actionLockRef.current = true;
    setErrorMessage(null);
    setStatusMessage(null);
    setBusyLabel(`Inserting ${label}...`);
    try {
      provider.undoManager.stopCapturing();
      const created = insertTemplateIntoBoard(provider.doc, templateId, role);
      provider.undoManager.stopCapturing();
      setStatusMessage(`Inserted ${label} (${created.length} objects)`);
      setOpenMenu(null);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to insert template');
    } finally {
      setBusyLabel(null);
      actionLockRef.current = false;
    }
  };

  const handleExport = (format: 'png' | 'svg' | 'pdf') => {
    if (actionLockRef.current) {
      return;
    }
    actionLockRef.current = true;
    setErrorMessage(null);
    setStatusMessage(null);
    setBusyLabel(`Exporting ${format.toUpperCase()}...`);
    try {
      const filename = toSafeFilename(boardTitle, format);
      if (format === 'png') {
        const blob = exportBoardToPngBlob(objects, { pixelRatio: 2 });
        triggerBlobDownload(blob, filename);
      } else if (format === 'svg') {
        const blob = exportBoardToSvgBlob(objects, { title: boardTitle });
        triggerBlobDownload(blob, filename);
      } else {
        const blob = exportBoardToPdfBlob(objects, { pixelRatio: 2 });
        triggerBlobDownload(blob, filename);
      }
      setStatusMessage(`Exported ${format.toUpperCase()} (${objects.length} objects)`);
      setOpenMenu(null);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : `Failed to export ${format.toUpperCase()}`);
    } finally {
      setBusyLabel(null);
      actionLockRef.current = false;
    }
  };

  return (
    <div className="action-menus-group" ref={containerRef}>
      <div className="notifications-wrapper">
        <button
          type="button"
          className="btn-secondary"
          data-testid="templates-menu-btn"
          aria-expanded={openMenu === 'templates'}
          disabled={!provider || !canEdit || busyLabel !== null}
          title={
            canEdit
              ? 'Insert a collaborative board template'
              : 'Only owners and editors can insert templates'
          }
          onClick={() => setOpenMenu((prev) => (prev === 'templates' ? null : 'templates'))}
        >
          Templates
        </button>

        {openMenu === 'templates' && (
          <div
            className="action-dropdown"
            role="menu"
            aria-label="Board templates"
            data-testid="templates-dropdown"
          >
            <div className="action-dropdown-header">Insert Template</div>
            {BOARD_TEMPLATES.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                role="menuitem"
                className="action-dropdown-item"
                data-testid={`template-${tpl.id}-btn`}
                disabled={busyLabel !== null || !canEdit}
                onClick={() => handleInsertTemplate(tpl.id, tpl.label)}
              >
                <span className="action-dropdown-title">{tpl.label}</span>
                <span className="action-dropdown-desc">{tpl.description}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="notifications-wrapper">
        <button
          type="button"
          className="btn-secondary"
          data-testid="export-menu-btn"
          aria-expanded={openMenu === 'export'}
          disabled={busyLabel !== null}
          onClick={() => setOpenMenu((prev) => (prev === 'export' ? null : 'export'))}
        >
          Export
        </button>

        {openMenu === 'export' && (
          <div
            className="action-dropdown"
            role="menu"
            aria-label="Export board"
            data-testid="export-dropdown"
          >
            <div className="action-dropdown-header">Export Full Board</div>
            <button
              type="button"
              role="menuitem"
              className="action-dropdown-item"
              data-testid="export-png-btn"
              disabled={busyLabel !== null}
              onClick={() => handleExport('png')}
            >
              <span className="action-dropdown-title">Export PNG</span>
              <span className="action-dropdown-desc">High-resolution raster image (all objects)</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="action-dropdown-item"
              data-testid="export-svg-btn"
              disabled={busyLabel !== null}
              onClick={() => handleExport('svg')}
            >
              <span className="action-dropdown-title">Export SVG</span>
              <span className="action-dropdown-desc">Scalable vector graphic with full text</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="action-dropdown-item"
              data-testid="export-pdf-btn"
              disabled={busyLabel !== null}
              onClick={() => handleExport('pdf')}
            >
              <span className="action-dropdown-title">Export PDF</span>
              <span className="action-dropdown-desc">Auto-fitted portrait or landscape page</span>
            </button>
          </div>
        )}
      </div>

      {(busyLabel || statusMessage || errorMessage) && (
        <div
          className={errorMessage ? 'action-feedback action-feedback-error' : 'action-feedback'}
          role={errorMessage ? 'alert' : 'status'}
          data-testid="board-action-feedback"
        >
          <span>{busyLabel ?? errorMessage ?? statusMessage}</span>
          {errorMessage && (
            <button
              type="button"
              className="btn-link"
              onClick={() => setErrorMessage(null)}
            >
              Dismiss
            </button>
          )}
        </div>
      )}
    </div>
  );
}
