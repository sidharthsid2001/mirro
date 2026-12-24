import { BoardIdSchema, type BoardRole } from '@mirro/shared';

export const SESSION_TOKEN_KEY = 'mirro-session-token';
export const SESSION_USER_ID_KEY = 'mirro-session-user-id';
export const SESSION_BOARD_KEY = 'mirro-last-board-id';
export const SESSION_WORKSPACE_KEY = 'mirro-last-workspace-id';
export const PENDING_WORKSPACE_KEY = 'mirro-pending-workspace-id';
export const ONBOARDING_ID_KEY = 'mirro-onboarding-id';
export const USER_NAME_KEY = 'mirro-user-name';
export const USER_COLOR_KEY = 'mirro-user-color';

export class OnboardingAuthError extends Error {
  readonly status: number;

  constructor(message: string, status = 401) {
    super(message);
    this.name = 'OnboardingAuthError';
    this.status = status;
  }
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * Captures `?board=` and `?token=` from the URL on initial load, persists them in
 * `sessionStorage` BEFORE stripping `token` from the visible URL via `replaceState`.
 */
export function captureInitialSession(
  storage: StorageLike,
  locationHref: string,
  replaceUrl: (nextUrl: string) => void,
): { boardId: string | null; authToken: string; hadExplicitBoardParam: boolean } {
  const url = new URL(locationHref);
  const rawBoard = url.searchParams.get('board');
  const parsedUrlBoard = BoardIdSchema.safeParse(rawBoard);
  const urlToken = url.searchParams.get('token')?.trim() ?? '';

  if (urlToken) {
    storage.setItem(SESSION_TOKEN_KEY, urlToken);
    if (parsedUrlBoard.success) {
      storage.setItem(SESSION_BOARD_KEY, parsedUrlBoard.data);
    }
    url.searchParams.delete('token');
    replaceUrl(url.toString());
  }

  const effectiveToken = urlToken || storage.getItem(SESSION_TOKEN_KEY)?.trim() || '';

  if (parsedUrlBoard.success) {
    return {
      boardId: parsedUrlBoard.data,
      authToken: effectiveToken,
      hadExplicitBoardParam: true,
    };
  }

  const storedBoard = BoardIdSchema.safeParse(storage.getItem(SESSION_BOARD_KEY));
  return {
    boardId: storedBoard.success ? storedBoard.data : null,
    authToken: effectiveToken,
    hadExplicitBoardParam: false,
  };
}

export function captureShareParamFromUrl(
  locationHref: string,
  replaceUrl: (nextUrl: string) => void,
): string | null {
  const url = new URL(locationHref);
  const rawShare = url.searchParams.get('share')?.trim() ?? '';
  if (!rawShare) {
    return null;
  }
  url.searchParams.delete('share');
  replaceUrl(url.toString());
  return rawShare;
}

export function extractShareToken(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) {
    return '';
  }
  try {
    const parsed = new URL(trimmed);
    const param = parsed.searchParams.get('share')?.trim();
    if (param) {
      return param;
    }
  } catch {
    // Not a full URL; treat as raw share token
  }
  if (trimmed.includes('share=')) {
    const query = trimmed.startsWith('?') ? trimmed : `?${trimmed.split('?')[1] ?? trimmed}`;
    const params = new URLSearchParams(query);
    const param = params.get('share')?.trim();
    if (param) {
      return param;
    }
  }
  return trimmed;
}

export async function redeemShareToken(params: {
  shareToken: string;
  storage: StorageLike;
  fetchImpl?: typeof fetch;
}): Promise<{ boardId: string; role: BoardRole; token: string }> {
  const tokenInput = extractShareToken(params.shareToken);
  if (tokenInput.length < 10) {
    throw new Error('Please enter a valid share link or share token.');
  }
  const doFetch = params.fetchImpl ?? fetch;
  const res = await doFetch('/api/shares/redeem', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: tokenInput }),
  });
  if (!res.ok) {
    let message = `Unable to redeem share link (HTTP ${res.status})`;
    try {
      const data = (await res.json()) as { error?: unknown };
      if (typeof data.error === 'string' && data.error.trim()) {
        message = data.error.trim();
      }
    } catch {
      // Ignore JSON error
    }
    throw new Error(message);
  }
  const data = (await res.json()) as { board_id: string; role: BoardRole; token: string };
  if (!data.token || !data.board_id) {
    throw new Error('Server returned an incomplete share session.');
  }
  params.storage.setItem(SESSION_TOKEN_KEY, data.token);
  params.storage.setItem(SESSION_BOARD_KEY, data.board_id);
  params.storage.removeItem(SESSION_USER_ID_KEY);
  params.storage.removeItem(SESSION_WORKSPACE_KEY);
  params.storage.removeItem(PENDING_WORKSPACE_KEY);
  params.storage.removeItem(ONBOARDING_ID_KEY);
  return { boardId: data.board_id, role: data.role, token: data.token };
}

export function clearStoredSession(storage: StorageLike): void {
  storage.removeItem(SESSION_TOKEN_KEY);
  storage.removeItem(SESSION_USER_ID_KEY);
  storage.removeItem(SESSION_BOARD_KEY);
  storage.removeItem(SESSION_WORKSPACE_KEY);
  storage.removeItem(PENDING_WORKSPACE_KEY);
  storage.removeItem(ONBOARDING_ID_KEY);
}

/**
 * Resumable 3-step onboarding (session -> workspace -> board) that persists each
 * completed step immediately and reconciles existing server resources on retry.
 */
function createOnboardingId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().slice(0, 8);
  }
  return Math.random().toString(36).slice(2, 10);
}

function throwIfUnauthorized(status: number, storage: StorageLike): void {
  if (status === 401) {
    clearStoredSession(storage);
    throw new OnboardingAuthError(
      'Your session expired or was revoked. Please click Continue to start a new session.',
      401,
    );
  }
}

export async function runResumableOnboarding(params: {
  displayName: string;
  storage: StorageLike;
  fetchImpl?: typeof fetch;
}): Promise<{ token: string; workspaceId: string; boardId: string }> {
  const { displayName, storage } = params;
  const doFetch = params.fetchImpl ?? fetch;

  // Step 1: Session token
  let token = storage.getItem(SESSION_TOKEN_KEY)?.trim() ?? '';
  let userId = storage.getItem(SESSION_USER_ID_KEY)?.trim() ?? '';
  if (!token) {
    const authRes = await doFetch('/api/auth/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName }),
    });
    if (!authRes.ok) {
      throw new Error(`Unable to start session (HTTP ${authRes.status})`);
    }
    const authData = (await authRes.json()) as { user_id?: string; token: string };
    token = authData.token.trim();
    userId = authData.user_id?.trim() ?? '';
    if (!token) {
      throw new Error('Server returned an empty session token.');
    }
    storage.setItem(SESSION_TOKEN_KEY, token);
    if (userId) {
      storage.setItem(SESSION_USER_ID_KEY, userId);
    }
  }

  // Unique onboarding identifier persisted across retries
  let onboardingId = storage.getItem(ONBOARDING_ID_KEY)?.trim() ?? '';
  if (!onboardingId) {
    onboardingId = createOnboardingId();
    storage.setItem(ONBOARDING_ID_KEY, onboardingId);
  }

  const wsPrefix = displayName.trim().slice(0, 48) || 'Mirro';
  const expectedWorkspaceName = `${wsPrefix}'s Workspace [${onboardingId}]`;
  const expectedBoardTitle = `Mirro Board [${onboardingId}]`;

  // Step 2: Workspace (reconcile via GET /api/workspaces before creating)
  let workspaceId = storage.getItem(PENDING_WORKSPACE_KEY)?.trim() ?? '';
  if (!workspaceId) {
    const listWsRes = await doFetch('/api/workspaces', {
      headers: { Authorization: `Bearer ${token}` },
    });
    throwIfUnauthorized(listWsRes.status, storage);
    if (!listWsRes.ok) {
      throw new Error(`Unable to verify workspaces (HTTP ${listWsRes.status})`);
    }
    const listWsData = (await listWsRes.json()) as {
      workspaces?: Array<{ id: string; name: string; owner_id?: string; role?: string }>;
    };
    const wsMatches = (listWsData.workspaces ?? []).filter(
      (ws) =>
        ws.name === expectedWorkspaceName &&
        (ws.role === undefined || ws.role === 'owner') &&
        (!userId || !ws.owner_id || ws.owner_id === userId),
    );
    if (wsMatches.length > 1) {
      throw new Error(
        `Multiple workspaces matched onboarding ID "${onboardingId}". Please retry with a fresh session.`,
      );
    }
    const matchedWs = wsMatches[0];
    if (wsMatches.length === 1 && matchedWs) {
      workspaceId = matchedWs.id;
    }

    if (!workspaceId) {
      const wsRes = await doFetch('/api/workspaces', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: expectedWorkspaceName }),
      });
      throwIfUnauthorized(wsRes.status, storage);
      if (!wsRes.ok) {
        throw new Error(`Unable to create workspace (HTTP ${wsRes.status})`);
      }
      const { workspace } = (await wsRes.json()) as { workspace: { id: string } };
      workspaceId = workspace.id;
    }
    storage.setItem(PENDING_WORKSPACE_KEY, workspaceId);
  }

  // Step 3: Board (reconcile via GET /api/workspaces/:id/boards before creating)
  let boardId = storage.getItem(SESSION_BOARD_KEY)?.trim() ?? '';
  if (!boardId) {
    const listBoardsRes = await doFetch(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/boards`,
      {
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    throwIfUnauthorized(listBoardsRes.status, storage);
    if (!listBoardsRes.ok) {
      throw new Error(`Unable to verify boards (HTTP ${listBoardsRes.status})`);
    }
    const listBoardsData = (await listBoardsRes.json()) as {
      boards?: Array<{ id: string; title: string; created_by?: string }>;
    };
    const boardMatches = (listBoardsData.boards ?? []).filter(
      (b) =>
        b.title === expectedBoardTitle && (!userId || !b.created_by || b.created_by === userId),
    );
    if (boardMatches.length > 1) {
      throw new Error(
        `Multiple boards matched onboarding ID "${onboardingId}". Please retry with a fresh session.`,
      );
    }
    const matchedBoard = boardMatches[0];
    if (boardMatches.length === 1 && matchedBoard) {
      boardId = matchedBoard.id;
    }

    if (!boardId) {
      const boardRes = await doFetch(`/api/workspaces/${encodeURIComponent(workspaceId)}/boards`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ title: expectedBoardTitle }),
      });
      throwIfUnauthorized(boardRes.status, storage);
      if (!boardRes.ok) {
        throw new Error(`Unable to create board (HTTP ${boardRes.status})`);
      }
      const { board } = (await boardRes.json()) as { board: { id: string } };
      boardId = board.id;
    }
    storage.setItem(SESSION_BOARD_KEY, boardId);
  }

  storage.removeItem(PENDING_WORKSPACE_KEY);
  storage.removeItem(ONBOARDING_ID_KEY);
  return { token, workspaceId, boardId };
}
