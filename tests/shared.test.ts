import { describe, expect, it } from 'vitest';
import { BoardObjectSchema, EvalSessionResponseSchema, canPerformBoardAction } from '@mirro/shared';

describe('@mirro/shared schemas and permissions', () => {
  it('validates a canonical sticky board object', () => {
    const parsed = BoardObjectSchema.parse({
      id: 'obj-1',
      type: 'sticky',
      x: 100,
      y: 200,
      w: 200,
      h: 120,
      text: 'Hello Mirro',
    });

    expect(parsed.type).toBe('sticky');
    expect(parsed.text).toBe('Hello Mirro');
  });

  it('rejects invalid object types and non-positive dimensions', () => {
    expect(() =>
      BoardObjectSchema.parse({
        id: 'obj-2',
        type: 'triangle',
        x: 0,
        y: 0,
        w: 100,
        h: 100,
        text: '',
      }),
    ).toThrow();

    expect(() =>
      BoardObjectSchema.parse({
        id: 'obj-3',
        type: 'rect',
        x: 0,
        y: 0,
        w: 0,
        h: 50,
        text: '',
      }),
    ).toThrow();
  });

  it('validates the evaluation session response shape', () => {
    const parsed = EvalSessionResponseSchema.parse({
      board_id: 'board-123',
      owner_token: 'tok-owner',
      editor_token: 'tok-editor',
      commenter_token: 'tok-commenter',
      viewer_token: 'tok-viewer',
    });

    expect(parsed.board_id).toBe('board-123');
  });

  it('enforces the role permission matrix', () => {
    expect(canPerformBoardAction('owner', 'manage')).toBe(true);
    expect(canPerformBoardAction('editor', 'edit')).toBe(true);
    expect(canPerformBoardAction('editor', 'manage')).toBe(false);
    expect(canPerformBoardAction('commenter', 'comment')).toBe(true);
    expect(canPerformBoardAction('commenter', 'edit')).toBe(false);
    expect(canPerformBoardAction('viewer', 'read')).toBe(true);
    expect(canPerformBoardAction('viewer', 'comment')).toBe(false);
    expect(canPerformBoardAction('viewer', 'edit')).toBe(false);
  });
});
