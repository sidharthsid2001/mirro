import type { BoardMemberInfo, BoardRole } from '@mirro/shared';

export interface WorkspaceInfo {
  id: string;
  name: string;
  owner_id: string;
  role: BoardRole;
  created_at: number;
}

export interface BoardInfo {
  id: string;
  workspace_id: string;
  title: string;
  created_by: string;
  created_at: number;
  updated_at: number;
}

export interface CreatedShareLink {
  id: string;
  token: string;
  role: BoardRole;
  expiresAt: number | null;
}

export class ApiRequestError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
  }
}

async function readErrorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const data = (await res.json()) as { error?: unknown };
    if (typeof data.error === 'string' && data.error.trim()) {
      return data.error.trim();
    }
  } catch {
    // Ignore JSON parse errors on error responses
  }
  return `${fallback} (HTTP ${res.status})`;
}

export interface LatestRequestHandle {
  requestId: number;
  signal: AbortSignal;
}

export class LatestRequestController {
  private currentId = 0;
  private controller: AbortController | null = null;

  begin(): LatestRequestHandle {
    this.invalidate();
    const requestId = this.currentId;
    const controller = new AbortController();
    this.controller = controller;
    return { requestId, signal: controller.signal };
  }

  isCurrent(requestId: number): boolean {
    return requestId === this.currentId;
  }

  invalidate(): void {
    this.currentId += 1;
    if (this.controller) {
      this.controller.abort();
      this.controller = null;
    }
  }
}

export async function fetchWorkspaces(
  authToken: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<WorkspaceInfo[]> {
  const res = await fetchImpl('/api/workspaces', {
    headers: { Authorization: `Bearer ${authToken}` },
    signal,
  });
  if (!res.ok) {
    throw new ApiRequestError(await readErrorMessage(res, 'Failed to load workspaces'), res.status);
  }
  const data = (await res.json()) as { workspaces?: WorkspaceInfo[] };
  return data.workspaces ?? [];
}

export async function createWorkspaceApi(
  authToken: string,
  name: string,
  fetchImpl: typeof fetch = fetch,
): Promise<WorkspaceInfo> {
  const res = await fetchImpl('/api/workspaces', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${authToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ name }),
  });
  if (!res.ok) {
    throw new ApiRequestError(
      await readErrorMessage(res, 'Failed to create workspace'),
      res.status,
    );
  }
  const data = (await res.json()) as { workspace: WorkspaceInfo };
  return data.workspace;
}

export async function fetchWorkspaceBoards(
  authToken: string,
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<BoardInfo[]> {
  const res = await fetchImpl(`/api/workspaces/${encodeURIComponent(workspaceId)}/boards`, {
    headers: { Authorization: `Bearer ${authToken}` },
    signal,
  });
  if (!res.ok) {
    throw new ApiRequestError(await readErrorMessage(res, 'Failed to load boards'), res.status);
  }
  const data = (await res.json()) as { boards?: BoardInfo[] };
  return data.boards ?? [];
}

export async function createBoardApi(
  authToken: string,
  workspaceId: string,
  title: string,
  fetchImpl: typeof fetch = fetch,
): Promise<BoardInfo> {
  const res = await fetchImpl(`/api/workspaces/${encodeURIComponent(workspaceId)}/boards`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${authToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ title }),
  });
  if (!res.ok) {
    throw new ApiRequestError(await readErrorMessage(res, 'Failed to create board'), res.status);
  }
  const data = (await res.json()) as { board: BoardInfo };
  return data.board;
}

export async function fetchBoardMembers(
  authToken: string,
  boardId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<BoardMemberInfo[]> {
  const res = await fetchImpl(`/api/boards/${encodeURIComponent(boardId)}/members`, {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  if (!res.ok) {
    throw new ApiRequestError(
      await readErrorMessage(res, 'Failed to load board members'),
      res.status,
    );
  }
  const data = (await res.json()) as { members?: BoardMemberInfo[] };
  return data.members ?? [];
}

export async function createBoardShareLink(
  authToken: string,
  boardId: string,
  role: BoardRole,
  expiresInSeconds?: number,
  fetchImpl: typeof fetch = fetch,
): Promise<CreatedShareLink> {
  const payload: { role: BoardRole; expiresInSeconds?: number } = { role };
  if (typeof expiresInSeconds === 'number' && expiresInSeconds > 0) {
    payload.expiresInSeconds = expiresInSeconds;
  }
  const res = await fetchImpl(`/api/boards/${encodeURIComponent(boardId)}/shares`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${authToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new ApiRequestError(
      await readErrorMessage(res, 'Failed to create share link'),
      res.status,
    );
  }
  const data = (await res.json()) as { share: CreatedShareLink };
  return data.share;
}

export async function revokeBoardShareLink(
  authToken: string,
  boardId: string,
  shareId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const res = await fetchImpl(
    `/api/boards/${encodeURIComponent(boardId)}/shares/${encodeURIComponent(shareId)}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${authToken}` },
    },
  );
  if (!res.ok) {
    throw new ApiRequestError(
      await readErrorMessage(res, 'Failed to revoke share link'),
      res.status,
    );
  }
}

export async function fetchBoardCommentCounts(
  authToken: string,
  boardId: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<Record<string, number>> {
  const res = await fetchImpl(`/api/boards/${encodeURIComponent(boardId)}/comments/summary`, {
    headers: { Authorization: `Bearer ${authToken}` },
    signal,
  });
  if (!res.ok) {
    throw new ApiRequestError(
      await readErrorMessage(res, 'Failed to load comment summary'),
      res.status,
    );
  }
  const data = (await res.json()) as { counts?: Record<string, number> };
  return data.counts ?? {};
}

export function buildShareUrl(locationHref: string, shareToken: string): string {
  const url = new URL(locationHref);
  url.search = '';
  url.hash = '';
  url.searchParams.set('share', shareToken);
  return url.toString();
}
