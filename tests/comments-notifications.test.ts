import { beforeAll, describe, expect, it } from 'vitest';
import { applyD1Migrations, env, SELF, type D1Migration } from 'cloudflare:test';
import {
  CommentRecordSchema,
  EvalSessionResponseSchema,
  NotificationRecordSchema,
} from '@mirro/shared';

interface TestEnv {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;

async function createEvalBoard() {
  const res = await SELF.fetch('https://example.com/api/eval/session', { method: 'POST' });
  expect(res.status).toBe(200);
  return EvalSessionResponseSchema.parse(await res.json());
}

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

describe('Phase 5: Comments, Mentions & Notifications', () => {
  it('enforces comment permissions, object validation, replies, and edit/delete ownership', async () => {
    const s = await createEvalBoard();

    // Create an object on the board
    const objRes = await SELF.fetch(`https://example.com/api/boards/${s.board_id}/objects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'sticky', x: 10, y: 20, w: 200, h: 120, text: 'Discuss me' }),
    });
    const { id: objectId } = (await objRes.json()) as { id: string };

    // Viewer cannot create comments
    const viewerComment = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/objects/${objectId}/comments`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.viewer_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: 'Viewer cannot post' }),
      },
    );
    expect(viewerComment.status).toBe(403);

    // Commenter CAN create comments
    const createRes = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/objects/${objectId}/comments`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${s.commenter_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ body: 'Looks great!' }),
      },
    );
    expect(createRes.status).toBe(201);
    const { comment } = (await createRes.json()) as { comment: unknown };
    const parsedComment = CommentRecordSchema.parse(comment);

    // Missing object returns 404
    const missingObjRes = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/objects/nonexistent-obj/comments`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: 'Orphan' }),
      },
    );
    expect(missingObjRes.status).toBe(404);

    // Editor replies to commenter's comment
    const replyRes = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/comments/${parsedComment.id}/replies`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: 'Thanks!' }),
      },
    );
    expect(replyRes.status).toBe(201);

    // Editor cannot edit commenter's comment (not author and not owner)
    const forbiddenEdit = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/comments/${parsedComment.id}`,
      {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${s.editor_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: 'Tampered' }),
      },
    );
    expect(forbiddenEdit.status).toBe(403);

    // Author (commenter) can edit own comment
    const authorEdit = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/comments/${parsedComment.id}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${s.commenter_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ body: 'Looks even better!' }),
      },
    );
    expect(authorEdit.status).toBe(200);

    // Owner can delete any comment
    const ownerDelete = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/comments/${parsedComment.id}`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${s.owner_token}` } },
    );
    expect(ownerDelete.status).toBe(200);

    // Retrieval excludes soft-deleted comment
    const listRes = await SELF.fetch(
      `https://example.com/api/boards/${s.board_id}/objects/${objectId}/comments`,
      { headers: { Authorization: `Bearer ${s.viewer_token}` } },
    );
    expect(listRes.status).toBe(200);
    const { comments } = (await listRes.json()) as { comments: Array<{ id: string }> };
    expect(comments.some((c) => c.id === parsedComment.id)).toBe(false);
  });

  it('validates mentions, deduplicates them, and scopes notifications to the recipient', async () => {
    const s1 = await createEvalBoard();
    const s2 = await createEvalBoard();

    const objRes = await SELF.fetch(`https://example.com/api/boards/${s1.board_id}/objects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s1.owner_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'rect', x: 0, y: 0, w: 180, h: 120, text: 'Box' }),
    });
    const { id: objectId } = (await objRes.json()) as { id: string };

    // Resolve members on s1 and s2
    const m1Res = await SELF.fetch(`https://example.com/api/boards/${s1.board_id}/members`, {
      headers: { Authorization: `Bearer ${s1.owner_token}` },
    });
    const { members: s1Members } = (await m1Res.json()) as {
      members: Array<{ id: string; displayName: string; role: string }>;
    };
    const editorMember = s1Members.find((m) => m.role === 'editor')!;

    const m2Res = await SELF.fetch(`https://example.com/api/boards/${s2.board_id}/members`, {
      headers: { Authorization: `Bearer ${s2.owner_token}` },
    });
    const { members: s2Members } = (await m2Res.json()) as {
      members: Array<{ id: string; role: string }>;
    };
    const outsiderId = s2Members[0]!.id;

    // Mentioning a user outside the board is rejected
    const badMention = await SELF.fetch(
      `https://example.com/api/boards/${s1.board_id}/objects/${objectId}/comments`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s1.owner_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: 'Hey outsider', mentionUserIds: [outsiderId] }),
      },
    );
    expect(badMention.status).toBe(400);

    // Mentioning editor twice (both inline & explicit) deduplicates to 1 notification
    const okMention = await SELF.fetch(
      `https://example.com/api/boards/${s1.board_id}/objects/${objectId}/comments`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s1.owner_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          body: `Please check @[${editorMember.displayName}](${editorMember.id})`,
          mentionUserIds: [editorMember.id, editorMember.id],
        }),
      },
    );
    expect(okMention.status).toBe(201);

    // Editor receives exactly 1 unread notification
    const notifRes = await SELF.fetch('https://example.com/api/notifications', {
      headers: { Authorization: `Bearer ${s1.editor_token}` },
    });
    expect(notifRes.status).toBe(200);
    const notifData = (await notifRes.json()) as {
      notifications: unknown[];
      unreadCount: number;
    };
    expect(notifData.unreadCount).toBe(1);
    const parsedNotif = NotificationRecordSchema.parse(notifData.notifications[0]);

    // Viewer cannot mark editor's notification as read
    const otherRead = await SELF.fetch(
      `https://example.com/api/notifications/${parsedNotif.id}/read`,
      { method: 'POST', headers: { Authorization: `Bearer ${s1.viewer_token}` } },
    );
    expect(otherRead.status).toBe(404);

    // Editor marks notification as read
    const markRead = await SELF.fetch(
      `https://example.com/api/notifications/${parsedNotif.id}/read`,
      { method: 'POST', headers: { Authorization: `Bearer ${s1.editor_token}` } },
    );
    expect(markRead.status).toBe(200);

    const afterRead = (await (
      await SELF.fetch('https://example.com/api/notifications', {
        headers: { Authorization: `Bearer ${s1.editor_token}` },
      })
    ).json()) as { unreadCount: number };
    expect(afterRead.unreadCount).toBe(0);
  });

  it('returns board-scoped comment counts per object and enforces read/cross-board permissions', async () => {
    const s1 = await createEvalBoard();
    const s2 = await createEvalBoard();

    // Create two objects on board 1
    const objARes = await SELF.fetch(`https://example.com/api/boards/${s1.board_id}/objects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s1.owner_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'sticky', x: 10, y: 10, w: 180, h: 120, text: 'Obj A' }),
    });
    const { id: objA } = (await objARes.json()) as { id: string };

    const objBRes = await SELF.fetch(`https://example.com/api/boards/${s1.board_id}/objects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s1.owner_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'rect', x: 240, y: 10, w: 180, h: 120, text: 'Obj B' }),
    });
    const { id: objB } = (await objBRes.json()) as { id: string };

    // Initially empty
    const emptySummary = await SELF.fetch(
      `https://example.com/api/boards/${s1.board_id}/comments/summary`,
      { headers: { Authorization: `Bearer ${s1.viewer_token}` } },
    );
    expect(emptySummary.status).toBe(200);
    expect(await emptySummary.json()).toEqual({ counts: {} });

    // 1 comment + 1 reply on objA, 1 comment on objB
    const c1Res = await SELF.fetch(
      `https://example.com/api/boards/${s1.board_id}/objects/${objA}/comments`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s1.owner_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: 'First on A' }),
      },
    );
    const { comment: c1 } = (await c1Res.json()) as { comment: { id: string } };

    await SELF.fetch(`https://example.com/api/boards/${s1.board_id}/comments/${c1.id}/replies`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s1.editor_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Reply on A' }),
    });

    await SELF.fetch(`https://example.com/api/boards/${s1.board_id}/objects/${objB}/comments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${s1.commenter_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ body: 'First on B' }),
    });

    const summaryRes = await SELF.fetch(
      `https://example.com/api/boards/${s1.board_id}/comments/summary`,
      { headers: { Authorization: `Bearer ${s1.viewer_token}` } },
    );
    expect(summaryRes.status).toBe(200);
    expect(await summaryRes.json()).toEqual({
      counts: {
        [objA]: 2,
        [objB]: 1,
      },
    });

    // Unauthenticated and cross-board access are rejected
    const unauth = await SELF.fetch(
      `https://example.com/api/boards/${s1.board_id}/comments/summary`,
    );
    expect(unauth.status).toBe(401);

    const crossBoard = await SELF.fetch(
      `https://example.com/api/boards/${s1.board_id}/comments/summary`,
      { headers: { Authorization: `Bearer ${s2.owner_token}` } },
    );
    expect(crossBoard.status).toBe(403);
  });
});
