import { describe, expect, it, vi } from 'vitest';
import {
  ONBOARDING_ID_KEY,
  PENDING_WORKSPACE_KEY,
  SESSION_BOARD_KEY,
  SESSION_TOKEN_KEY,
  SESSION_USER_ID_KEY,
  SESSION_WORKSPACE_KEY,
  captureInitialSession,
  captureShareParamFromUrl,
  extractShareToken,
  redeemShareToken,
  type StorageLike,
} from '../apps/web/src/lib/session-auth';
import {
  ApiRequestError,
  LatestRequestController,
  buildShareUrl,
  createBoardApi,
  createBoardShareLink,
  createWorkspaceApi,
  fetchBoardCommentCounts,
  fetchBoardMembers,
  fetchWorkspaceBoards,
  fetchWorkspaces,
  revokeBoardShareLink,
} from '../apps/web/src/lib/workspace-api';

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

describe('Workstream B: Workspace, board & sharing client helpers', () => {
  it('captures and strips ?share= from the URL without touching other params', () => {
    const replaced: string[] = [];
    const token = captureShareParamFromUrl(
      'https://mirro.example/?share=mirro_share_1234567890&view=fit',
      (next) => replaced.push(next),
    );
    expect(token).toBe('mirro_share_1234567890');
    expect(replaced).toEqual(['https://mirro.example/?view=fit']);

    expect(captureShareParamFromUrl('https://mirro.example/?board=b1', () => {})).toBeNull();
  });

  it('extracts share tokens from full URLs, query strings, or raw tokens and builds clean share URLs', () => {
    expect(extractShareToken('https://mirro.example/?share=mirro_share_abc1234567')).toBe(
      'mirro_share_abc1234567',
    );
    expect(extractShareToken('?share=mirro_share_xyz9876543')).toBe('mirro_share_xyz9876543');
    expect(extractShareToken('  mirro_share_rawtoken12  ')).toBe('mirro_share_rawtoken12');

    const shareUrl = buildShareUrl(
      'https://mirro.example/?board=b-1&token=secret-should-not-leak',
      'mirro_share_public123',
    );
    expect(shareUrl).toBe('https://mirro.example/?share=mirro_share_public123');
    expect(shareUrl).not.toContain('secret-should-not-leak');
    expect(shareUrl).not.toContain('token=');
  });

  it('redeems share token via POST /api/shares/redeem and resets prior user/workspace state', async () => {
    const storage = createMemoryStorage({
      [SESSION_USER_ID_KEY]: 'old-user',
      [SESSION_WORKSPACE_KEY]: 'old-ws',
      [PENDING_WORKSPACE_KEY]: 'pending-ws',
      [ONBOARDING_ID_KEY]: 'ob-1',
    });

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          board_id: 'shared-board-1',
          role: 'commenter',
          token: 'mirro_tok_guest_1',
        }),
        { status: 200 },
      ),
    );

    const redeemed = await redeemShareToken({
      shareToken: 'https://mirro.example/?share=mirro_share_valid_123',
      storage,
      fetchImpl: fetchMock,
    });

    expect(redeemed).toEqual({
      boardId: 'shared-board-1',
      role: 'commenter',
      token: 'mirro_tok_guest_1',
    });
    expect(storage.getItem(SESSION_TOKEN_KEY)).toBe('mirro_tok_guest_1');
    expect(storage.getItem(SESSION_BOARD_KEY)).toBe('shared-board-1');
    expect(storage.getItem(SESSION_USER_ID_KEY)).toBeNull();
    expect(storage.getItem(SESSION_WORKSPACE_KEY)).toBeNull();
    expect(storage.getItem(PENDING_WORKSPACE_KEY)).toBeNull();
    expect(storage.getItem(ONBOARDING_ID_KEY)).toBeNull();
  });

  it('lists and creates workspaces and boards using exact backend endpoints', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/workspaces' && method === 'GET') {
        return new Response(
          JSON.stringify({
            workspaces: [
              { id: 'ws-1', name: 'Design', owner_id: 'u1', role: 'owner', created_at: 100 },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === '/api/workspaces' && method === 'POST') {
        return new Response(
          JSON.stringify({
            workspace: {
              id: 'ws-2',
              name: 'Engineering',
              owner_id: 'u1',
              role: 'owner',
              created_at: 200,
            },
          }),
          { status: 201 },
        );
      }
      if (url === '/api/workspaces/ws-2/boards' && method === 'GET') {
        return new Response(
          JSON.stringify({
            boards: [
              {
                id: 'b-1',
                workspace_id: 'ws-2',
                title: 'Architecture',
                created_by: 'u1',
                created_at: 200,
                updated_at: 200,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === '/api/workspaces/ws-2/boards' && method === 'POST') {
        return new Response(
          JSON.stringify({
            board: {
              id: 'b-2',
              workspace_id: 'ws-2',
              title: 'Sprint Plan',
              created_by: 'u1',
              created_at: 300,
              updated_at: 300,
            },
          }),
          { status: 201 },
        );
      }
      throw new Error(`Unexpected call: ${method} ${url}`);
    });

    const workspaces = await fetchWorkspaces('tok-1', fetchMock);
    expect(workspaces).toHaveLength(1);
    expect(workspaces[0]?.role).toBe('owner');

    const createdWs = await createWorkspaceApi('tok-1', 'Engineering', fetchMock);
    expect(createdWs.id).toBe('ws-2');

    const boards = await fetchWorkspaceBoards('tok-1', 'ws-2', fetchMock);
    expect(boards[0]?.title).toBe('Architecture');

    const createdBoard = await createBoardApi('tok-1', 'ws-2', 'Sprint Plan', fetchMock);
    expect(createdBoard.id).toBe('b-2');
  });

  it('lists board members, creates/revokes share links, and propagates 403 permission errors', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/boards/b-1/members' && method === 'GET') {
        return new Response(
          JSON.stringify({
            members: [
              { id: 'u1', displayName: 'Alice', role: 'owner' },
              { id: 'u2', displayName: 'Bob', role: 'viewer' },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === '/api/boards/b-1/shares' && method === 'POST') {
        return new Response(
          JSON.stringify({
            share: { id: 's-1', token: 'mirro_share_editor_1', role: 'editor', expiresAt: null },
          }),
          { status: 201 },
        );
      }
      if (url === '/api/boards/b-1/shares/s-1' && method === 'DELETE') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === '/api/boards/b-2/shares' && method === 'POST') {
        return new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 });
      }
      throw new Error(`Unexpected call: ${method} ${url}`);
    });

    const members = await fetchBoardMembers('tok-1', 'b-1', fetchMock);
    expect(members).toEqual([
      { id: 'u1', displayName: 'Alice', role: 'owner' },
      { id: 'u2', displayName: 'Bob', role: 'viewer' },
    ]);

    const share = await createBoardShareLink('tok-1', 'b-1', 'editor', undefined, fetchMock);
    expect(share.id).toBe('s-1');
    expect(share.role).toBe('editor');

    await expect(revokeBoardShareLink('tok-1', 'b-1', 's-1', fetchMock)).resolves.toBeUndefined();

    await expect(
      createBoardShareLink('tok-viewer', 'b-2', 'viewer', undefined, fetchMock),
    ).rejects.toBeInstanceOf(ApiRequestError);
  });

  it('prevents stale Workspace A board responses from overwriting Workspace B after rapid switching', async () => {
    const guard = new LatestRequestController();
    let resolveA!: (value: Response) => void;
    let resolveB!: (value: Response) => void;

    const fetchMock = vi.fn<typeof fetch>().mockImplementation((input) => {
      const url = String(input);
      if (url.includes('/ws-a/boards')) {
        return new Promise<Response>((r) => {
          resolveA = r;
        });
      }
      if (url.includes('/ws-b/boards')) {
        return new Promise<Response>((r) => {
          resolveB = r;
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const reqA = guard.begin();
    const pA = fetchWorkspaceBoards('tok-1', 'ws-a', fetchMock, reqA.signal);

    // Rapid switch to Workspace B before A resolves
    const reqB = guard.begin();
    expect(reqA.signal.aborted).toBe(true);
    expect(guard.isCurrent(reqA.requestId)).toBe(false);

    const pB = fetchWorkspaceBoards('tok-1', 'ws-b', fetchMock, reqB.signal);
    resolveB(
      new Response(
        JSON.stringify({
          boards: [
            {
              id: 'b-b',
              workspace_id: 'ws-b',
              title: 'B Board',
              created_by: 'u1',
              created_at: 1,
              updated_at: 1,
            },
          ],
        }),
        { status: 200 },
      ),
    );
    const boardsB = await pB;
    expect(guard.isCurrent(reqB.requestId)).toBe(true);
    expect(boardsB[0]?.id).toBe('b-b');

    // Delayed response for A arrives afterwards: must be rejected as stale
    resolveA(
      new Response(
        JSON.stringify({
          boards: [
            {
              id: 'b-a',
              workspace_id: 'ws-a',
              title: 'A Board',
              created_by: 'u1',
              created_at: 1,
              updated_at: 1,
            },
          ],
        }),
        { status: 200 },
      ),
    );
    await pA;
    expect(guard.isCurrent(reqA.requestId)).toBe(false);
  });

  it('invalidates in-flight workspace requests on sign-out and user switch', async () => {
    const guard = new LatestRequestController();
    let resolveOldUser!: (value: Response) => void;

    const fetchMock = vi.fn<typeof fetch>().mockImplementation((_input, init) => {
      const auth = new Headers(init?.headers).get('Authorization');
      if (auth === 'Bearer tok-user-1') {
        return new Promise<Response>((r) => {
          resolveOldUser = r;
        });
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            workspaces: [
              { id: 'ws-u2', name: 'User 2 WS', owner_id: 'u2', role: 'owner', created_at: 2 },
            ],
          }),
          { status: 200 },
        ),
      );
    });

    // User 1 starts loading workspaces, then signs out before completion
    const req1 = guard.begin();
    const p1 = fetchWorkspaces('tok-user-1', fetchMock, req1.signal);
    guard.invalidate();
    expect(req1.signal.aborted).toBe(true);
    expect(guard.isCurrent(req1.requestId)).toBe(false);

    // User 2 signs in and starts loading workspaces
    const req2 = guard.begin();
    const p2 = fetchWorkspaces('tok-user-2', fetchMock, req2.signal);
    const u2Workspaces = await p2;
    expect(guard.isCurrent(req2.requestId)).toBe(true);
    expect(u2Workspaces[0]?.id).toBe('ws-u2');

    // Old User 1 response resolves late: guard rejects it
    resolveOldUser(
      new Response(
        JSON.stringify({
          workspaces: [
            { id: 'ws-u1', name: 'User 1 WS', owner_id: 'u1', role: 'owner', created_at: 1 },
          ],
        }),
        { status: 200 },
      ),
    );
    await p1;
    expect(guard.isCurrent(req1.requestId)).toBe(false);
  });

  it('recovers failed initial share redemption on retry, rejects expired/revoked shares, and preserves evaluator links', async () => {
    const storage = createMemoryStorage();
    const capturedToken = captureShareParamFromUrl(
      'https://mirro.example/?share=mirro_share_retry_999',
      () => {},
    );
    expect(capturedToken).toBe('mirro_share_retry_999');

    // Attempt 1 fails transiently
    const fetchFail = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(JSON.stringify({ error: 'Temporary error' }), { status: 503 }),
      );
    await expect(
      redeemShareToken({ shareToken: capturedToken!, storage, fetchImpl: fetchFail }),
    ).rejects.toThrow('Temporary error');
    expect(storage.getItem(SESSION_TOKEN_KEY)).toBeNull();

    // Retry with preserved token succeeds
    const fetchRetry = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ board_id: 'board-shared-ok', role: 'editor', token: 'mirro_tok_ok' }),
          { status: 200 },
        ),
      );
    const ok = await redeemShareToken({
      shareToken: capturedToken!,
      storage,
      fetchImpl: fetchRetry,
    });
    expect(ok).toEqual({ boardId: 'board-shared-ok', role: 'editor', token: 'mirro_tok_ok' });

    // Expired/revoked share fails cleanly with 401 message
    const fetchRevoked = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({ error: 'Unauthorized: invalid, expired, or revoked share link' }),
        {
          status: 401,
        },
      ),
    );
    await expect(
      redeemShareToken({ shareToken: 'mirro_share_revoked_123', storage, fetchImpl: fetchRevoked }),
    ).rejects.toThrow('Unauthorized: invalid, expired, or revoked share link');

    // Evaluator deep link still works cleanly
    const evalStorage = createMemoryStorage();
    const evalReplaced: string[] = [];
    const evalSession = captureInitialSession(
      evalStorage,
      'https://mirro.example/?board=eval-b1&token=eval-viewer-tok',
      (next) => evalReplaced.push(next),
    );
    expect(evalSession).toEqual({
      boardId: 'eval-b1',
      authToken: 'eval-viewer-tok',
      hadExplicitBoardParam: true,
    });
    expect(evalReplaced).toEqual(['https://mirro.example/?board=eval-b1']);
  });

  it('fetches board-scoped comment summary counts and prevents stale board count overwrites', async () => {
    const guard = new LatestRequestController();
    let resolveBoardA!: (value: Response) => void;

    const fetchMock = vi.fn<typeof fetch>().mockImplementation((input) => {
      const url = String(input);
      if (url.includes('/board-a/comments/summary')) {
        return new Promise<Response>((r) => {
          resolveBoardA = r;
        });
      }
      if (url.includes('/board-b/comments/summary')) {
        return Promise.resolve(
          new Response(JSON.stringify({ counts: { 'obj-b1': 4 } }), { status: 200 }),
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const reqA = guard.begin();
    const pA = fetchBoardCommentCounts('tok-1', 'board-a', fetchMock, reqA.signal);

    const reqB = guard.begin();
    const pB = fetchBoardCommentCounts('tok-1', 'board-b', fetchMock, reqB.signal);
    const countsB = await pB;
    expect(guard.isCurrent(reqB.requestId)).toBe(true);
    expect(countsB).toEqual({ 'obj-b1': 4 });

    resolveBoardA(new Response(JSON.stringify({ counts: { 'obj-a1': 2 } }), { status: 200 }));
    await pA;
    expect(guard.isCurrent(reqA.requestId)).toBe(false);
  });
});
