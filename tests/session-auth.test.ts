import { describe, expect, it, vi } from 'vitest';
import {
  ONBOARDING_ID_KEY,
  OnboardingAuthError,
  PENDING_WORKSPACE_KEY,
  SESSION_BOARD_KEY,
  SESSION_TOKEN_KEY,
  SESSION_USER_ID_KEY,
  captureInitialSession,
  clearStoredSession,
  runResumableOnboarding,
  type StorageLike,
} from '../apps/web/src/lib/session-auth';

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

describe('Workstream A: URL token capture & resumable onboarding', () => {
  it('captures evaluator ?board=&token=, stores in sessionStorage, strips token from URL, and restores on refresh', () => {
    const storage = createMemoryStorage({
      [SESSION_TOKEN_KEY]: 'stale-old-token',
      [SESSION_BOARD_KEY]: 'stale-board',
    });
    const replaced: string[] = [];

    const firstLoad = captureInitialSession(
      storage,
      'https://mirro.example/?board=eval-board-1&token=fresh-eval-tok&view=fit',
      (next) => replaced.push(next),
    );

    expect(firstLoad).toEqual({
      boardId: 'eval-board-1',
      authToken: 'fresh-eval-tok',
      hadExplicitBoardParam: true,
    });
    expect(storage.getItem(SESSION_TOKEN_KEY)).toBe('fresh-eval-tok');
    expect(storage.getItem(SESSION_BOARD_KEY)).toBe('eval-board-1');
    expect(replaced).toEqual(['https://mirro.example/?board=eval-board-1&view=fit']);

    // Simulate page refresh using the cleaned URL
    const refreshLoad = captureInitialSession(storage, replaced[0]!, (next) => replaced.push(next));
    expect(refreshLoad).toEqual({
      boardId: 'eval-board-1',
      authToken: 'fresh-eval-tok',
      hadExplicitBoardParam: true,
    });
    expect(replaced).toHaveLength(1);
  });

  it('resumes partial onboarding without creating duplicate sessions or workspaces', async () => {
    const storage = createMemoryStorage();
    let sessionCalls = 0;
    let createWsCalls = 0;
    let createBoardCalls = 0;

    // Attempt 1: session + workspace succeed, board creation fails
    const fetchAttempt1 = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/auth/session' && method === 'POST') {
        sessionCalls += 1;
        return new Response(JSON.stringify({ user_id: 'u1', token: 'tok-1' }), { status: 201 });
      }
      if (url === '/api/workspaces' && method === 'GET') {
        return new Response(JSON.stringify({ workspaces: [] }), { status: 200 });
      }
      if (url === '/api/workspaces' && method === 'POST') {
        createWsCalls += 1;
        return new Response(JSON.stringify({ workspace: { id: 'ws-1' } }), { status: 201 });
      }
      if (url === '/api/workspaces/ws-1/boards' && method === 'GET') {
        return new Response(JSON.stringify({ boards: [] }), { status: 200 });
      }
      if (url === '/api/workspaces/ws-1/boards' && method === 'POST') {
        createBoardCalls += 1;
        return new Response(JSON.stringify({ error: 'Transient 503' }), { status: 503 });
      }
      throw new Error(`Unexpected call: ${method} ${url}`);
    });

    await expect(
      runResumableOnboarding({ displayName: 'Alice', storage, fetchImpl: fetchAttempt1 }),
    ).rejects.toThrow('HTTP 503');
    expect(storage.getItem(SESSION_TOKEN_KEY)).toBe('tok-1');
    expect(storage.getItem(PENDING_WORKSPACE_KEY)).toBe('ws-1');
    expect(storage.getItem(SESSION_BOARD_KEY)).toBeNull();

    // Attempt 2: resumes directly at board step without calling /auth/session or POST /workspaces again
    const fetchAttempt2 = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/workspaces/ws-1/boards' && method === 'GET') {
        return new Response(JSON.stringify({ boards: [] }), { status: 200 });
      }
      if (url === '/api/workspaces/ws-1/boards' && method === 'POST') {
        createBoardCalls += 1;
        return new Response(JSON.stringify({ board: { id: 'board-1' } }), { status: 201 });
      }
      throw new Error(`Should not re-run earlier step: ${method} ${url}`);
    });

    const result = await runResumableOnboarding({
      displayName: 'Alice',
      storage,
      fetchImpl: fetchAttempt2,
    });
    expect(result).toEqual({ token: 'tok-1', workspaceId: 'ws-1', boardId: 'board-1' });
    expect(sessionCalls).toBe(1);
    expect(createWsCalls).toBe(1);
    expect(createBoardCalls).toBe(2);
    expect(storage.getItem(PENDING_WORKSPACE_KEY)).toBeNull();
    expect(storage.getItem(SESSION_BOARD_KEY)).toBe('board-1');

    clearStoredSession(storage);
    expect(storage.getItem(SESSION_TOKEN_KEY)).toBeNull();
    expect(storage.getItem(SESSION_BOARD_KEY)).toBeNull();
  });

  it('reconciles existing server workspace/board by onboarding ID after an uncertain network drop', async () => {
    const storage = createMemoryStorage({
      [SESSION_TOKEN_KEY]: 'tok-2',
      [SESSION_USER_ID_KEY]: 'u-bob',
      [ONBOARDING_ID_KEY]: 'ob-12345',
    });
    const fetchReconcile = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/workspaces' && method === 'GET') {
        return new Response(
          JSON.stringify({
            workspaces: [
              {
                id: 'ws-unrelated-first',
                name: "Bob's Workspace",
                owner_id: 'u-bob',
                role: 'owner',
              },
              {
                id: 'ws-server-1',
                name: "Bob's Workspace [ob-12345]",
                owner_id: 'u-bob',
                role: 'owner',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === '/api/workspaces/ws-server-1/boards' && method === 'GET') {
        return new Response(
          JSON.stringify({
            boards: [
              { id: 'board-unrelated-first', title: 'Mirro Board', created_by: 'u-bob' },
              { id: 'board-server-1', title: 'Mirro Board [ob-12345]', created_by: 'u-bob' },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error(`Should not POST duplicate resource: ${method} ${url}`);
    });

    const res = await runResumableOnboarding({
      displayName: 'Bob',
      storage,
      fetchImpl: fetchReconcile,
    });
    expect(res).toEqual({ token: 'tok-2', workspaceId: 'ws-server-1', boardId: 'board-server-1' });
    expect(storage.getItem(ONBOARDING_ID_KEY)).toBeNull();
  });

  it('never falls back to workspaces[0] or boards[0] when ordinary names/titles exist', async () => {
    const storage = createMemoryStorage({
      [SESSION_TOKEN_KEY]: 'tok-3',
      [SESSION_USER_ID_KEY]: 'u-carol',
      [ONBOARDING_ID_KEY]: 'ob-99999',
    });
    let createdWsName = '';
    let createdBoardTitle = '';

    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/workspaces' && method === 'GET') {
        return new Response(
          JSON.stringify({
            workspaces: [
              { id: 'ws-old', name: "Carol's Workspace", owner_id: 'u-carol', role: 'owner' },
              {
                id: 'ws-other-user',
                name: "Carol's Workspace [ob-99999]",
                owner_id: 'u-other',
                role: 'editor',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === '/api/workspaces' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { name: string };
        createdWsName = body.name;
        return new Response(JSON.stringify({ workspace: { id: 'ws-new' } }), { status: 201 });
      }
      if (url === '/api/workspaces/ws-new/boards' && method === 'GET') {
        return new Response(
          JSON.stringify({
            boards: [
              { id: 'b-old', title: 'Mirro Board', created_by: 'u-carol' },
              { id: 'b-other-user', title: 'Mirro Board [ob-99999]', created_by: 'u-other' },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === '/api/workspaces/ws-new/boards' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { title: string };
        createdBoardTitle = body.title;
        return new Response(JSON.stringify({ board: { id: 'board-new' } }), { status: 201 });
      }
      throw new Error(`Unexpected call: ${method} ${url}`);
    });

    const res = await runResumableOnboarding({
      displayName: 'Carol',
      storage,
      fetchImpl,
    });
    expect(createdWsName).toBe("Carol's Workspace [ob-99999]");
    expect(createdBoardTitle).toBe('Mirro Board [ob-99999]');
    expect(res).toEqual({ token: 'tok-3', workspaceId: 'ws-new', boardId: 'board-new' });
  });

  it('fails safely on ambiguous workspace or board matches', async () => {
    const wsStorage = createMemoryStorage({
      [SESSION_TOKEN_KEY]: 'tok-4',
      [SESSION_USER_ID_KEY]: 'u-dan',
      [ONBOARDING_ID_KEY]: 'dup-1',
    });
    const fetchAmbiguousWs = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          workspaces: [
            { id: 'ws-a', name: "Dan's Workspace [dup-1]", owner_id: 'u-dan', role: 'owner' },
            { id: 'ws-b', name: "Dan's Workspace [dup-1]", owner_id: 'u-dan', role: 'owner' },
          ],
        }),
        { status: 200 },
      ),
    );
    await expect(
      runResumableOnboarding({
        displayName: 'Dan',
        storage: wsStorage,
        fetchImpl: fetchAmbiguousWs,
      }),
    ).rejects.toThrow(/Multiple workspaces matched/);

    const boardStorage = createMemoryStorage({
      [SESSION_TOKEN_KEY]: 'tok-4',
      [SESSION_USER_ID_KEY]: 'u-dan',
      [PENDING_WORKSPACE_KEY]: 'ws-a',
      [ONBOARDING_ID_KEY]: 'dup-2',
    });
    const fetchAmbiguousBoard = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          boards: [
            { id: 'b-a', title: 'Mirro Board [dup-2]', created_by: 'u-dan' },
            { id: 'b-b', title: 'Mirro Board [dup-2]', created_by: 'u-dan' },
          ],
        }),
        { status: 200 },
      ),
    );
    await expect(
      runResumableOnboarding({
        displayName: 'Dan',
        storage: boardStorage,
        fetchImpl: fetchAmbiguousBoard,
      }),
    ).rejects.toThrow(/Multiple boards matched/);
  });

  it.each([
    { step: 'GET /api/workspaces', url: '/api/workspaces', method: 'GET', preset: {} },
    { step: 'POST /api/workspaces', url: '/api/workspaces', method: 'POST', preset: {} },
    {
      step: 'GET /api/workspaces/:id/boards',
      url: '/api/workspaces/ws-1/boards',
      method: 'GET',
      preset: { [PENDING_WORKSPACE_KEY]: 'ws-1' },
    },
    {
      step: 'POST /api/workspaces/:id/boards',
      url: '/api/workspaces/ws-1/boards',
      method: 'POST',
      preset: { [PENDING_WORKSPACE_KEY]: 'ws-1' },
    },
  ])(
    'clears stored session and onboarding state on HTTP 401 from $step and allows fresh retry',
    async ({ url: failUrl, method: failMethod, preset }) => {
      const storage = createMemoryStorage({
        [SESSION_TOKEN_KEY]: 'expired-token',
        [SESSION_USER_ID_KEY]: 'u-old',
        [ONBOARDING_ID_KEY]: 'ob-old',
        ...preset,
      });

      const fetch401 = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === failUrl && method === failMethod) {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
        }
        if (url === '/api/workspaces' && method === 'GET') {
          return new Response(JSON.stringify({ workspaces: [] }), { status: 200 });
        }
        if (url === '/api/workspaces/ws-1/boards' && method === 'GET') {
          return new Response(JSON.stringify({ boards: [] }), { status: 200 });
        }
        throw new Error(`Unexpected call: ${method} ${url}`);
      });

      await expect(
        runResumableOnboarding({ displayName: 'Eve', storage, fetchImpl: fetch401 }),
      ).rejects.toBeInstanceOf(OnboardingAuthError);

      expect(storage.getItem(SESSION_TOKEN_KEY)).toBeNull();
      expect(storage.getItem(SESSION_USER_ID_KEY)).toBeNull();
      expect(storage.getItem(PENDING_WORKSPACE_KEY)).toBeNull();
      expect(storage.getItem(SESSION_BOARD_KEY)).toBeNull();
      expect(storage.getItem(ONBOARDING_ID_KEY)).toBeNull();

      // Fresh retry starts a brand new session
      const fetchFresh = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === '/api/auth/session' && method === 'POST') {
          return new Response(JSON.stringify({ user_id: 'u-fresh', token: 'tok-fresh' }), {
            status: 201,
          });
        }
        if (url === '/api/workspaces' && method === 'GET') {
          return new Response(JSON.stringify({ workspaces: [] }), { status: 200 });
        }
        if (url === '/api/workspaces' && method === 'POST') {
          return new Response(JSON.stringify({ workspace: { id: 'ws-fresh' } }), { status: 201 });
        }
        if (url === '/api/workspaces/ws-fresh/boards' && method === 'GET') {
          return new Response(JSON.stringify({ boards: [] }), { status: 200 });
        }
        if (url === '/api/workspaces/ws-fresh/boards' && method === 'POST') {
          return new Response(JSON.stringify({ board: { id: 'board-fresh' } }), { status: 201 });
        }
        throw new Error(`Unexpected call: ${method} ${url}`);
      });

      const fresh = await runResumableOnboarding({
        displayName: 'Eve',
        storage,
        fetchImpl: fetchFresh,
      });
      expect(fresh).toEqual({
        token: 'tok-fresh',
        workspaceId: 'ws-fresh',
        boardId: 'board-fresh',
      });
    },
  );

  it('preserves session and onboarding state on HTTP 403, HTTP 500, and network failure', async () => {
    for (const scenario of [
      { status: 403, label: '403' },
      { status: 500, label: '500' },
      { status: 0, label: 'network' },
    ]) {
      const storage = createMemoryStorage({
        [SESSION_TOKEN_KEY]: 'valid-tok',
        [SESSION_USER_ID_KEY]: 'u-frank',
        [ONBOARDING_ID_KEY]: 'ob-keep',
      });
      const fetchFail = vi.fn<typeof fetch>().mockImplementation(async () => {
        if (scenario.status === 0) {
          throw new TypeError('Failed to fetch');
        }
        return new Response(JSON.stringify({ error: scenario.label }), { status: scenario.status });
      });

      await expect(
        runResumableOnboarding({ displayName: 'Frank', storage, fetchImpl: fetchFail }),
      ).rejects.toThrow();

      expect(storage.getItem(SESSION_TOKEN_KEY)).toBe('valid-tok');
      expect(storage.getItem(SESSION_USER_ID_KEY)).toBe('u-frank');
      expect(storage.getItem(ONBOARDING_ID_KEY)).toBe('ob-keep');
    }
  });
});
