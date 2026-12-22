import { z } from 'zod';

/**
 * Supported board roles in Mirro's server-enforced permission matrix.
 */
export const BoardRoleSchema = z.enum(['owner', 'editor', 'commenter', 'viewer']);
export type BoardRole = z.infer<typeof BoardRoleSchema>;

/**
 * Permission actions enforced across HTTP and realtime WebSocket paths.
 */
export type BoardAction = 'read' | 'edit' | 'comment' | 'manage';

const ROLE_PERMISSIONS: Record<BoardRole, ReadonlySet<BoardAction>> = {
  owner: new Set(['read', 'edit', 'comment', 'manage']),
  editor: new Set(['read', 'edit', 'comment']),
  commenter: new Set(['read', 'comment']),
  viewer: new Set(['read']),
};

/**
 * Returns whether a role is authorized to perform a given board action.
 */
export function canPerformBoardAction(role: BoardRole, action: BoardAction): boolean {
  return ROLE_PERMISSIONS[role].has(action);
}

/**
 * Supported canvas object types (M2 & Evaluation API contract).
 */
export const BoardObjectTypeSchema = z.enum([
  'sticky',
  'rect',
  'ellipse',
  'text',
  'connector',
  'frame',
]);
export type BoardObjectType = z.infer<typeof BoardObjectTypeSchema>;

/**
 * Canonical board object shape preserving required evaluation API fields.
 */
export const BoardObjectSchema = z.object({
  id: z.string().min(1).max(128),
  type: BoardObjectTypeSchema,
  x: z.number().finite(),
  y: z.number().finite(),
  w: z.number().finite().positive(),
  h: z.number().finite().positive(),
  text: z.string().max(10_000).default(''),
});
export type BoardObject = z.infer<typeof BoardObjectSchema>;

export const CreateBoardObjectInputSchema = BoardObjectSchema.omit({ id: true });
export type CreateBoardObjectInput = z.infer<typeof CreateBoardObjectInputSchema>;

export const UpdateBoardObjectInputSchema = CreateBoardObjectInputSchema.partial();
export type UpdateBoardObjectInput = z.infer<typeof UpdateBoardObjectInputSchema>;

/**
 * Exact response contract for POST /api/eval/session.
 */
export const EvalSessionResponseSchema = z.object({
  board_id: z.string().min(1),
  owner_token: z.string().min(1),
  editor_token: z.string().min(1),
  commenter_token: z.string().min(1),
  viewer_token: z.string().min(1),
});
export type EvalSessionResponse = z.infer<typeof EvalSessionResponseSchema>;

/**
 * Health check response returned by the Cloudflare Worker API.
 */
export const HealthResponseSchema = z.object({
  ok: z.literal(true),
  service: z.string().min(1),
  environment: z.string().min(1),
  timestamp: z.string().min(1),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;
