import type {
  AiJobRecord,
  AiJobStatus,
  AiJobType,
  BoardMemberInfo,
  BoardRole,
  CommentRecord,
  NotificationRecord,
} from '@mirro/shared';
import { generateOpaqueToken, sha256Hex, type AuthenticatedTokenContext } from './auth';

interface TokenLookupRow {
  token_id: string;
  user_id: string;
  display_name: string;
  workspace_id: string | null;
  board_id: string | null;
  role: BoardRole;
  expires_at: number | null;
  revoked_at: number | null;
}

interface BoardRow {
  id: string;
  workspace_id: string;
  title: string;
  created_by: string;
  created_at: number;
  updated_at: number;
}

interface WorkspaceRow {
  id: string;
  name: string;
  owner_id: string;
  role: BoardRole;
  created_at: number;
}

interface ShareLinkRow {
  id: string;
  board_id: string;
  role: BoardRole;
  expires_at: number | null;
  revoked_at: number | null;
}

interface WsTicketRow {
  id: string;
  board_id: string;
  user_id: string;
  display_name: string;
  role: BoardRole;
  expires_at: number;
  used_at: number | null;
}

export async function createUserWithSessionToken(
  db: D1Database,
  displayName: string,
  email?: string,
): Promise<{ userId: string; token: string }> {
  const userId = crypto.randomUUID();
  const token = generateOpaqueToken('mirro_tok');
  const tokenHash = await sha256Hex(token);
  const tokenId = crypto.randomUUID();
  const now = Date.now();

  await db.batch([
    db
      .prepare('INSERT INTO users (id, email, display_name, created_at) VALUES (?, ?, ?, ?)')
      .bind(userId, email ?? null, displayName, now),
    db
      .prepare(
        'INSERT INTO access_tokens (id, token_hash, user_id, workspace_id, board_id, role, expires_at, revoked_at, created_at) VALUES (?, ?, ?, NULL, NULL, ?, NULL, NULL, ?)',
      )
      .bind(tokenId, tokenHash, userId, 'owner', now),
  ]);

  return { userId, token };
}

export async function resolveAccessToken(
  db: D1Database,
  rawToken: string,
): Promise<AuthenticatedTokenContext | null> {
  const tokenHash = await sha256Hex(rawToken);
  const row = await db
    .prepare(
      `SELECT t.id AS token_id, t.user_id, u.display_name, t.workspace_id, t.board_id, t.role, t.expires_at, t.revoked_at
       FROM access_tokens t
       JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = ?`,
    )
    .bind(tokenHash)
    .first<TokenLookupRow>();

  if (!row) {
    return null;
  }
  if (row.revoked_at !== null) {
    return null;
  }
  if (row.expires_at !== null && row.expires_at <= Date.now()) {
    return null;
  }

  return {
    tokenId: row.token_id,
    userId: row.user_id,
    displayName: row.display_name,
    workspaceId: row.workspace_id,
    boardId: row.board_id,
    role: row.role,
  };
}

export async function revokeAccessToken(db: D1Database, tokenId: string): Promise<void> {
  await db
    .prepare('UPDATE access_tokens SET revoked_at = ? WHERE id = ?')
    .bind(Date.now(), tokenId)
    .run();
}

export async function resolveBoardRole(
  db: D1Database,
  auth: AuthenticatedTokenContext,
  boardId: string,
): Promise<{ status: 200; role: BoardRole; board: BoardRow } | { status: 403 | 404 }> {
  const board = await db
    .prepare(
      'SELECT id, workspace_id, title, created_by, created_at, updated_at FROM boards WHERE id = ?',
    )
    .bind(boardId)
    .first<BoardRow>();

  if (!board) {
    return { status: 404 };
  }

  // Board-scoped tokens may only access their designated board.
  if (auth.boardId !== null) {
    if (auth.boardId !== boardId) {
      return { status: 403 };
    }
    return { status: 200, role: auth.role, board };
  }

  // Workspace-scoped tokens may only access boards in their designated workspace.
  if (auth.workspaceId !== null && auth.workspaceId !== board.workspace_id) {
    return { status: 403 };
  }

  const boardMember = await db
    .prepare('SELECT role FROM board_members WHERE board_id = ? AND user_id = ?')
    .bind(boardId, auth.userId)
    .first<{ role: BoardRole }>();

  if (boardMember) {
    return { status: 200, role: boardMember.role, board };
  }

  const workspaceMember = await db
    .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
    .bind(board.workspace_id, auth.userId)
    .first<{ role: BoardRole }>();

  if (workspaceMember) {
    return { status: 200, role: workspaceMember.role, board };
  }

  return { status: 403 };
}

export async function createWorkspace(
  db: D1Database,
  userId: string,
  name: string,
): Promise<{ id: string; name: string; ownerId: string; createdAt: number }> {
  const id = crypto.randomUUID();
  const now = Date.now();
  await db.batch([
    db
      .prepare('INSERT INTO workspaces (id, name, owner_id, created_at) VALUES (?, ?, ?, ?)')
      .bind(id, name, userId, now),
    db
      .prepare(
        'INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)',
      )
      .bind(id, userId, 'owner', now),
  ]);
  return { id, name, ownerId: userId, createdAt: now };
}

export async function listWorkspacesForUser(
  db: D1Database,
  userId: string,
): Promise<WorkspaceRow[]> {
  const res = await db
    .prepare(
      `SELECT w.id, w.name, w.owner_id, wm.role, w.created_at
       FROM workspaces w
       JOIN workspace_members wm ON wm.workspace_id = w.id
       WHERE wm.user_id = ?
       ORDER BY w.created_at DESC`,
    )
    .bind(userId)
    .all<WorkspaceRow>();
  return res.results;
}

export async function getWorkspaceMemberRole(
  db: D1Database,
  workspaceId: string,
  userId: string,
): Promise<BoardRole | null> {
  const row = await db
    .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
    .bind(workspaceId, userId)
    .first<{ role: BoardRole }>();
  return row ? row.role : null;
}

export async function createBoardInWorkspace(
  db: D1Database,
  workspaceId: string,
  userId: string,
  title: string,
): Promise<BoardRow> {
  const id = crypto.randomUUID();
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        'INSERT INTO boards (id, workspace_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .bind(id, workspaceId, title, userId, now, now),
    db
      .prepare(
        'INSERT INTO board_members (board_id, user_id, role, created_at) VALUES (?, ?, ?, ?)',
      )
      .bind(id, userId, 'owner', now),
  ]);
  return {
    id,
    workspace_id: workspaceId,
    title,
    created_by: userId,
    created_at: now,
    updated_at: now,
  };
}

export async function listBoardsInWorkspace(
  db: D1Database,
  workspaceId: string,
): Promise<BoardRow[]> {
  const res = await db
    .prepare(
      'SELECT id, workspace_id, title, created_by, created_at, updated_at FROM boards WHERE workspace_id = ? ORDER BY updated_at DESC',
    )
    .bind(workspaceId)
    .all<BoardRow>();
  return res.results;
}

export async function createShareLink(
  db: D1Database,
  boardId: string,
  createdBy: string,
  role: BoardRole,
  expiresInSeconds?: number,
): Promise<{ id: string; token: string; role: BoardRole; expiresAt: number | null }> {
  const id = crypto.randomUUID();
  const token = generateOpaqueToken('mirro_share');
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  const expiresAt = expiresInSeconds ? now + expiresInSeconds * 1000 : null;

  await db
    .prepare(
      'INSERT INTO share_links (id, board_id, token_hash, role, created_by, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)',
    )
    .bind(id, boardId, tokenHash, role, createdBy, expiresAt, now)
    .run();

  return { id, token, role, expiresAt };
}

export async function revokeShareLink(
  db: D1Database,
  boardId: string,
  shareId: string,
): Promise<boolean> {
  const res = await db
    .prepare(
      'UPDATE share_links SET revoked_at = ? WHERE id = ? AND board_id = ? AND revoked_at IS NULL',
    )
    .bind(Date.now(), shareId, boardId)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export async function redeemShareLink(
  db: D1Database,
  rawShareToken: string,
  displayName = 'Shared Guest',
): Promise<{ boardId: string; role: BoardRole; accessToken: string } | null> {
  const tokenHash = await sha256Hex(rawShareToken);
  const link = await db
    .prepare(
      'SELECT id, board_id, role, expires_at, revoked_at FROM share_links WHERE token_hash = ?',
    )
    .bind(tokenHash)
    .first<ShareLinkRow>();

  if (!link || link.revoked_at !== null) {
    return null;
  }
  if (link.expires_at !== null && link.expires_at <= Date.now()) {
    return null;
  }

  const userId = crypto.randomUUID();
  const accessToken = generateOpaqueToken('mirro_tok');
  const accessTokenHash = await sha256Hex(accessToken);
  const tokenId = crypto.randomUUID();
  const now = Date.now();

  await db.batch([
    db
      .prepare('INSERT INTO users (id, email, display_name, created_at) VALUES (?, NULL, ?, ?)')
      .bind(userId, displayName, now),
    db
      .prepare(
        'INSERT INTO board_members (board_id, user_id, role, created_at) VALUES (?, ?, ?, ?)',
      )
      .bind(link.board_id, userId, link.role, now),
    db
      .prepare(
        'INSERT INTO access_tokens (id, token_hash, user_id, workspace_id, board_id, role, expires_at, revoked_at, created_at) VALUES (?, ?, ?, NULL, ?, ?, ?, NULL, ?)',
      )
      .bind(tokenId, accessTokenHash, userId, link.board_id, link.role, link.expires_at, now),
  ]);

  return { boardId: link.board_id, role: link.role, accessToken };
}

export async function createEvaluationSession(db: D1Database): Promise<{
  board_id: string;
  owner_token: string;
  editor_token: string;
  commenter_token: string;
  viewer_token: string;
}> {
  const now = Date.now();
  const workspaceId = crypto.randomUUID();
  const boardId = crypto.randomUUID();

  const roles: BoardRole[] = ['owner', 'editor', 'commenter', 'viewer'];
  const tokens: Record<BoardRole, string> = {
    owner: generateOpaqueToken('mirro_eval'),
    editor: generateOpaqueToken('mirro_eval'),
    commenter: generateOpaqueToken('mirro_eval'),
    viewer: generateOpaqueToken('mirro_eval'),
  };

  const userIds: Record<BoardRole, string> = {
    owner: crypto.randomUUID(),
    editor: crypto.randomUUID(),
    commenter: crypto.randomUUID(),
    viewer: crypto.randomUUID(),
  };

  const tokenHashes = await Promise.all(roles.map((r) => sha256Hex(tokens[r])));

  const statements: D1PreparedStatement[] = [];
  for (const role of roles) {
    statements.push(
      db
        .prepare('INSERT INTO users (id, email, display_name, created_at) VALUES (?, NULL, ?, ?)')
        .bind(userIds[role], `Eval ${role}`, now),
    );
  }

  statements.push(
    db
      .prepare('INSERT INTO workspaces (id, name, owner_id, created_at) VALUES (?, ?, ?, ?)')
      .bind(workspaceId, `Eval Workspace ${boardId.slice(0, 8)}`, userIds.owner, now),
    db
      .prepare(
        'INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)',
      )
      .bind(workspaceId, userIds.owner, 'owner', now),
    db
      .prepare(
        'INSERT INTO boards (id, workspace_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .bind(boardId, workspaceId, 'Evaluation Board', userIds.owner, now, now),
  );

  for (let i = 0; i < roles.length; i++) {
    const role = roles[i]!;
    const tokenHash = tokenHashes[i]!;
    statements.push(
      db
        .prepare(
          'INSERT INTO board_members (board_id, user_id, role, created_at) VALUES (?, ?, ?, ?)',
        )
        .bind(boardId, userIds[role], role, now),
      db
        .prepare(
          'INSERT INTO access_tokens (id, token_hash, user_id, workspace_id, board_id, role, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)',
        )
        .bind(crypto.randomUUID(), tokenHash, userIds[role], workspaceId, boardId, role, now),
    );
  }

  await db.batch(statements);

  return {
    board_id: boardId,
    owner_token: tokens.owner,
    editor_token: tokens.editor,
    commenter_token: tokens.commenter,
    viewer_token: tokens.viewer,
  };
}

export async function issueWsTicket(
  db: D1Database,
  params: { boardId: string; userId: string; displayName: string; role: BoardRole },
  ttlMs = 60_000,
): Promise<{ ticket: string; expiresAt: number }> {
  const id = crypto.randomUUID();
  const ticket = generateOpaqueToken('mirro_ws');
  const ticketHash = await sha256Hex(ticket);
  const now = Date.now();
  const expiresAt = now + ttlMs;

  await db
    .prepare(
      'INSERT INTO ws_tickets (id, ticket_hash, board_id, user_id, display_name, role, expires_at, used_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)',
    )
    .bind(
      id,
      ticketHash,
      params.boardId,
      params.userId,
      params.displayName,
      params.role,
      expiresAt,
      now,
    )
    .run();

  return { ticket, expiresAt };
}

export async function consumeWsTicket(
  db: D1Database,
  rawTicket: string,
  boardId: string,
): Promise<{ userId: string; displayName: string; role: BoardRole } | null> {
  const ticketHash = await sha256Hex(rawTicket);
  const row = await db
    .prepare(
      'SELECT id, board_id, user_id, display_name, role, expires_at, used_at FROM ws_tickets WHERE ticket_hash = ? AND board_id = ?',
    )
    .bind(ticketHash, boardId)
    .first<WsTicketRow>();

  if (!row || row.used_at !== null || row.expires_at <= Date.now()) {
    return null;
  }

  const updateRes = await db
    .prepare('UPDATE ws_tickets SET used_at = ? WHERE id = ? AND used_at IS NULL')
    .bind(Date.now(), row.id)
    .run();

  if ((updateRes.meta.changes ?? 0) !== 1) {
    return null;
  }

  return {
    userId: row.user_id,
    displayName: row.display_name,
    role: row.role,
  };
}

// --- Phase 5: Comments, Mentions & Notifications ---

interface CommentRow {
  id: string;
  board_id: string;
  object_id: string;
  author_id: string;
  author_name: string;
  parent_id: string | null;
  body: string;
  created_at: number;
  updated_at: number;
}

interface NotificationRow {
  id: string;
  recipient_user_id: string;
  board_id: string;
  comment_id: string | null;
  object_id: string | null;
  type: string;
  payload: string;
  read_at: number | null;
  created_at: number;
}

export function extractMentionIds(body: string, explicitIds?: string[]): string[] {
  const ids = new Set<string>(explicitIds ?? []);
  const pattern = /@\[[^\]]+\]\(([a-zA-Z0-9_-]{1,128})\)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body)) !== null) {
    if (match[1]) {
      ids.add(match[1]);
    }
  }
  return Array.from(ids);
}

export async function listBoardMembers(
  db: D1Database,
  boardId: string,
): Promise<BoardMemberInfo[]> {
  const res = await db
    .prepare(
      `SELECT u.id, u.display_name, bm.role
       FROM board_members bm
       JOIN users u ON u.id = bm.user_id
       WHERE bm.board_id = ?
       UNION
       SELECT u.id, u.display_name, wm.role
       FROM boards b
       JOIN workspace_members wm ON wm.workspace_id = b.workspace_id
       JOIN users u ON u.id = wm.user_id
       WHERE b.id = ?
         AND NOT EXISTS (SELECT 1 FROM board_members bm2 WHERE bm2.board_id = b.id AND bm2.user_id = wm.user_id)
       ORDER BY display_name ASC`,
    )
    .bind(boardId, boardId)
    .all<{ id: string; display_name: string; role: BoardRole }>();

  return res.results.map((r) => ({
    id: r.id,
    displayName: r.display_name,
    role: r.role,
  }));
}

export async function listBoardCommentCounts(
  db: D1Database,
  boardId: string,
): Promise<Record<string, number>> {
  const res = await db
    .prepare(
      `SELECT object_id, COUNT(*) AS comment_count
       FROM comments
       WHERE board_id = ? AND deleted_at IS NULL
       GROUP BY object_id`,
    )
    .bind(boardId)
    .all<{ object_id: string; comment_count: number }>();

  const counts: Record<string, number> = {};
  for (const row of res.results) {
    const count = Number(row.comment_count);
    if (count > 0) {
      counts[row.object_id] = count;
    }
  }
  return counts;
}

export async function listObjectComments(
  db: D1Database,
  boardId: string,
  objectId: string,
): Promise<CommentRecord[]> {
  const commentsRes = await db
    .prepare(
      `SELECT c.id, c.board_id, c.object_id, c.author_id, u.display_name AS author_name,
              c.parent_id, c.body, c.created_at, c.updated_at
       FROM comments c
       JOIN users u ON u.id = c.author_id
       WHERE c.board_id = ? AND c.object_id = ? AND c.deleted_at IS NULL
       ORDER BY c.created_at ASC`,
    )
    .bind(boardId, objectId)
    .all<CommentRow>();

  if (commentsRes.results.length === 0) {
    return [];
  }

  const mentionsRes = await db
    .prepare(
      `SELECT cm.comment_id, cm.mentioned_user_id
       FROM comment_mentions cm
       JOIN comments c ON c.id = cm.comment_id
       WHERE c.board_id = ? AND c.object_id = ? AND c.deleted_at IS NULL`,
    )
    .bind(boardId, objectId)
    .all<{ comment_id: string; mentioned_user_id: string }>();

  const mentionMap = new Map<string, string[]>();
  for (const m of mentionsRes.results) {
    const list = mentionMap.get(m.comment_id) ?? [];
    list.push(m.mentioned_user_id);
    mentionMap.set(m.comment_id, list);
  }

  return commentsRes.results.map((c) => ({
    id: c.id,
    boardId: c.board_id,
    objectId: c.object_id,
    authorId: c.author_id,
    authorName: c.author_name,
    parentId: c.parent_id,
    body: c.body,
    mentionUserIds: mentionMap.get(c.id) ?? [],
    createdAt: Number(c.created_at),
    updatedAt: Number(c.updated_at),
  }));
}

export async function getCommentById(
  db: D1Database,
  boardId: string,
  commentId: string,
): Promise<CommentRow | null> {
  return db
    .prepare(
      `SELECT c.id, c.board_id, c.object_id, c.author_id, u.display_name AS author_name,
              c.parent_id, c.body, c.created_at, c.updated_at
       FROM comments c
       JOIN users u ON u.id = c.author_id
       WHERE c.id = ? AND c.board_id = ? AND c.deleted_at IS NULL`,
    )
    .bind(commentId, boardId)
    .first<CommentRow>();
}

export async function createCommentWithMentions(
  db: D1Database,
  params: {
    boardId: string;
    objectId: string;
    authorId: string;
    authorName: string;
    parentId: string | null;
    body: string;
    mentionUserIds: string[];
  },
): Promise<{ ok: true; comment: CommentRecord } | { ok: false; error: string }> {
  const members = await listBoardMembers(db, params.boardId);
  const memberIds = new Set(members.map((m) => m.id));

  for (const targetId of params.mentionUserIds) {
    if (!memberIds.has(targetId)) {
      return { ok: false, error: 'Mention target is not an authorized member of this board' };
    }
  }

  const commentId = crypto.randomUUID();
  const now = Date.now();
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO comments (id, board_id, object_id, author_id, parent_id, body, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .bind(
        commentId,
        params.boardId,
        params.objectId,
        params.authorId,
        params.parentId,
        params.body,
        now,
        now,
      ),
  ];

  const payloadJson = JSON.stringify({
    authorName: params.authorName,
    preview: params.body.slice(0, 120),
  });

  for (const targetId of params.mentionUserIds) {
    statements.push(
      db
        .prepare(
          'INSERT INTO comment_mentions (id, comment_id, mentioned_user_id, created_at) VALUES (?, ?, ?, ?)',
        )
        .bind(crypto.randomUUID(), commentId, targetId, now),
    );
    if (targetId !== params.authorId) {
      statements.push(
        db
          .prepare(
            `INSERT INTO notifications (id, recipient_user_id, board_id, comment_id, object_id, type, payload, read_at, created_at)
             VALUES (?, ?, ?, ?, ?, 'mention', ?, NULL, ?)`,
          )
          .bind(
            crypto.randomUUID(),
            targetId,
            params.boardId,
            commentId,
            params.objectId,
            payloadJson,
            now,
          ),
      );
    }
  }

  await db.batch(statements);

  return {
    ok: true,
    comment: {
      id: commentId,
      boardId: params.boardId,
      objectId: params.objectId,
      authorId: params.authorId,
      authorName: params.authorName,
      parentId: params.parentId,
      body: params.body,
      mentionUserIds: params.mentionUserIds,
      createdAt: now,
      updatedAt: now,
    },
  };
}

export async function updateCommentBody(
  db: D1Database,
  boardId: string,
  commentId: string,
  body: string,
): Promise<boolean> {
  const res = await db
    .prepare(
      'UPDATE comments SET body = ?, updated_at = ? WHERE id = ? AND board_id = ? AND deleted_at IS NULL',
    )
    .bind(body, Date.now(), commentId, boardId)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export async function softDeleteComment(
  db: D1Database,
  boardId: string,
  commentId: string,
): Promise<boolean> {
  const res = await db
    .prepare(
      'UPDATE comments SET deleted_at = ?, updated_at = ? WHERE id = ? AND board_id = ? AND deleted_at IS NULL',
    )
    .bind(Date.now(), Date.now(), commentId, boardId)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export async function listNotificationsForUser(
  db: D1Database,
  userId: string,
): Promise<{ notifications: NotificationRecord[]; unreadCount: number }> {
  const res = await db
    .prepare(
      `SELECT id, recipient_user_id, board_id, comment_id, object_id, type, payload, read_at, created_at
       FROM notifications
       WHERE recipient_user_id = ?
       ORDER BY created_at DESC
       LIMIT 50`,
    )
    .bind(userId)
    .all<NotificationRow>();

  let unreadCount = 0;
  const notifications: NotificationRecord[] = res.results.map((r) => {
    if (r.read_at === null) {
      unreadCount += 1;
    }
    let parsedPayload = { authorName: 'Collaborator', preview: '' };
    try {
      parsedPayload = JSON.parse(r.payload) as { authorName: string; preview: string };
    } catch {
      // Fallback
    }
    return {
      id: r.id,
      recipientUserId: r.recipient_user_id,
      boardId: r.board_id,
      commentId: r.comment_id,
      objectId: r.object_id,
      type: r.type,
      payload: parsedPayload,
      readAt: r.read_at !== null ? Number(r.read_at) : null,
      createdAt: Number(r.created_at),
    };
  });

  return { notifications, unreadCount };
}

export async function markNotificationRead(
  db: D1Database,
  userId: string,
  notificationId: string,
): Promise<boolean> {
  const res = await db
    .prepare(
      'UPDATE notifications SET read_at = ? WHERE id = ? AND recipient_user_id = ? AND read_at IS NULL',
    )
    .bind(Date.now(), notificationId, userId)
    .run();
  if ((res.meta.changes ?? 0) > 0) {
    return true;
  }
  const exists = await db
    .prepare('SELECT id FROM notifications WHERE id = ? AND recipient_user_id = ?')
    .bind(notificationId, userId)
    .first<{ id: string }>();
  return Boolean(exists);
}

export async function markAllNotificationsRead(db: D1Database, userId: string): Promise<void> {
  await db
    .prepare('UPDATE notifications SET read_at = ? WHERE recipient_user_id = ? AND read_at IS NULL')
    .bind(Date.now(), userId)
    .run();
}

// --- Phase 6: AI Facilitator Jobs ---

interface AiJobRow {
  id: string;
  board_id: string;
  requested_by: string;
  type: AiJobType;
  status: AiJobStatus;
  progress: number;
  provider_mode: 'gemini' | 'stub';
  model_name: string;
  input_snapshot_hash: string;
  error_code: string | null;
  error_message: string | null;
  result_payload: string | null;
  applied_at: number | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

function toAiJobRecord(row: AiJobRow): AiJobRecord {
  let resultPayload: AiJobRecord['resultPayload'] = null;
  if (row.result_payload) {
    try {
      resultPayload = JSON.parse(row.result_payload) as AiJobRecord['resultPayload'];
    } catch {
      resultPayload = null;
    }
  }
  return {
    id: row.id,
    boardId: row.board_id,
    requestedBy: row.requested_by,
    type: row.type,
    status: row.status,
    progress: Number(row.progress),
    providerMode: row.provider_mode,
    modelName: row.model_name,
    inputSnapshotHash: row.input_snapshot_hash,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    resultPayload,
    appliedAt: row.applied_at !== null ? Number(row.applied_at) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    completedAt: row.completed_at !== null ? Number(row.completed_at) : null,
  };
}

export async function countRecentAiJobs(
  db: D1Database,
  boardId: string,
  sinceMs: number,
): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS cnt FROM ai_jobs WHERE board_id = ? AND created_at >= ?')
    .bind(boardId, sinceMs)
    .first<{ cnt: number }>();
  return Number(row?.cnt ?? 0);
}

export async function createAiJobRow(
  db: D1Database,
  params: {
    id: string;
    boardId: string;
    requestedBy: string;
    type: AiJobType;
    providerMode: 'gemini' | 'stub';
    modelName: string;
    inputSnapshotHash: string;
  },
): Promise<AiJobRecord> {
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO ai_jobs
        (id, board_id, requested_by, type, status, progress, provider_mode, model_name, input_snapshot_hash, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'queued', 10, ?, ?, ?, ?, ?)`,
    )
    .bind(
      params.id,
      params.boardId,
      params.requestedBy,
      params.type,
      params.providerMode,
      params.modelName,
      params.inputSnapshotHash,
      now,
      now,
    )
    .run();

  return {
    id: params.id,
    boardId: params.boardId,
    requestedBy: params.requestedBy,
    type: params.type,
    status: 'queued',
    progress: 10,
    providerMode: params.providerMode,
    modelName: params.modelName,
    inputSnapshotHash: params.inputSnapshotHash,
    errorCode: null,
    errorMessage: null,
    resultPayload: null,
    appliedAt: null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  };
}

export async function updateAiJobProgress(
  db: D1Database,
  jobId: string,
  status: AiJobStatus,
  progress: number,
  extra?: {
    resultPayload?: unknown;
    errorCode?: string;
    errorMessage?: string;
  },
): Promise<void> {
  const now = Date.now();
  const completedAt = status === 'completed' || status === 'failed' ? now : null;
  await db
    .prepare(
      `UPDATE ai_jobs
       SET status = ?, progress = ?, result_payload = ?, error_code = ?, error_message = ?, updated_at = ?, completed_at = ?
       WHERE id = ?`,
    )
    .bind(
      status,
      progress,
      extra?.resultPayload !== undefined ? JSON.stringify(extra.resultPayload) : null,
      extra?.errorCode ?? null,
      extra?.errorMessage ?? null,
      now,
      completedAt,
      jobId,
    )
    .run();
}

export async function getAiJobById(
  db: D1Database,
  boardId: string,
  jobId: string,
): Promise<AiJobRecord | null> {
  const row = await db
    .prepare('SELECT * FROM ai_jobs WHERE id = ? AND board_id = ?')
    .bind(jobId, boardId)
    .first<AiJobRow>();
  return row ? toAiJobRecord(row) : null;
}

export async function markAiJobApplied(
  db: D1Database,
  boardId: string,
  jobId: string,
): Promise<boolean> {
  const now = Date.now();
  const res = await db
    .prepare(
      `UPDATE ai_jobs SET applied_at = ?, updated_at = ? WHERE id = ? AND board_id = ? AND status = 'completed' AND applied_at IS NULL`,
    )
    .bind(now, now, jobId, boardId)
    .run();
  return (res.meta.changes ?? 0) > 0;
}
