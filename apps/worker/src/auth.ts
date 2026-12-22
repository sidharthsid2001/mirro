import type { BoardRole } from '@mirro/shared';

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * Generates a high-entropy opaque bearer token or WebSocket ticket.
 */
export function generateOpaqueToken(prefix = 'mirro'): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `${prefix}_${toBase64Url(bytes)}`;
}

/**
 * Computes a lowercase hex SHA-256 hash so raw secrets are never persisted at rest.
 */
export async function sha256Hex(value: string): Promise<string> {
  const encoded = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Extracts a Bearer token from an Authorization header. Returns null if missing or malformed.
 */
export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) {
    return null;
  }
  const match = /^Bearer\s+([^\s]+)$/i.exec(authHeader.trim());
  if (!match || !match[1] || match[1].length < 10 || match[1].length > 512) {
    return null;
  }
  return match[1];
}

export interface AuthenticatedTokenContext {
  tokenId: string;
  userId: string;
  displayName: string;
  workspaceId: string | null;
  boardId: string | null;
  role: BoardRole;
}
