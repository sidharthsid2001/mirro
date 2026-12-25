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

export const CreateBoardObjectInputSchema = BoardObjectSchema.omit({ id: true }).extend({
  color: z.string().min(1).max(32).optional(),
  fill: z.string().min(1).max(32).optional(),
  stroke: z.string().min(1).max(32).optional(),
  strokeWidth: z.number().finite().min(0).max(24).optional(),
  fontSize: z.number().finite().min(10).max(96).optional(),
  title: z.string().max(200).optional(),
});
export type CreateBoardObjectInput = z.infer<typeof CreateBoardObjectInputSchema>;

export const UpdateBoardObjectInputSchema = CreateBoardObjectInputSchema.omit({
  type: true,
}).partial();
export type UpdateBoardObjectInput = z.infer<typeof UpdateBoardObjectInputSchema>;

export const CreateWorkspaceInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
});
export type CreateWorkspaceInput = z.infer<typeof CreateWorkspaceInputSchema>;

export const CreateBoardInputSchema = z.object({
  title: z.string().trim().min(1).max(120),
});
export type CreateBoardInput = z.infer<typeof CreateBoardInputSchema>;

export const CreateShareLinkInputSchema = z.object({
  role: BoardRoleSchema,
  expiresInSeconds: z
    .number()
    .int()
    .positive()
    .max(60 * 60 * 24 * 30)
    .optional(),
});
export type CreateShareLinkInput = z.infer<typeof CreateShareLinkInputSchema>;

export const RedeemShareLinkInputSchema = z.object({
  token: z.string().trim().min(10).max(256),
});
export type RedeemShareLinkInput = z.infer<typeof RedeemShareLinkInputSchema>;

export const AuthSessionInputSchema = z.object({
  displayName: z.string().trim().min(1).max(40),
  email: z.string().trim().email().max(120).optional(),
});
export type AuthSessionInput = z.infer<typeof AuthSessionInputSchema>;

export const SnapshotKindSchema = z.enum(['automatic', 'manual']);
export type SnapshotKind = z.infer<typeof SnapshotKindSchema>;

export const SnapshotStatusSchema = z.enum(['pending', 'ready', 'failed']);
export type SnapshotStatus = z.infer<typeof SnapshotStatusSchema>;

export const CreateSnapshotInputSchema = z.object({
  label: z.string().trim().min(1).max(120),
});
export type CreateSnapshotInput = z.infer<typeof CreateSnapshotInputSchema>;

export const SnapshotMetadataSchema = z.object({
  id: z.string().min(1),
  kind: SnapshotKindSchema,
  status: SnapshotStatusSchema,
  label: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.number().int().nonnegative(),
  schemaVersion: z.number().int().positive(),
  checksum: z.string().min(1),
  coveredUpdateId: z.number().int().nonnegative(),
  byteLength: z.number().int().nonnegative(),
});
export type SnapshotMetadata = z.infer<typeof SnapshotMetadataSchema>;

export const PersistenceDiagnosticsSchema = z.object({
  totalUpdates: z.number().int().nonnegative(),
  pendingUpdates: z.number().int().nonnegative(),
  pendingBytes: z.number().int().nonnegative(),
  totalSnapshots: z.number().int().nonnegative(),
  readySnapshots: z.number().int().nonnegative(),
  latestSnapshotAt: z.number().int().nonnegative().nullable(),
  latestSnapshotBoundary: z.number().int().nonnegative().nullable(),
  snapshotBytes: z.number().int().nonnegative(),
  compactionStatus: z.enum(['idle', 'compacting']),
});
export type PersistenceDiagnostics = z.infer<typeof PersistenceDiagnosticsSchema>;

// --- Phase 5: Comments, Mentions & Notifications ---

export const BoardMemberInfoSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  role: BoardRoleSchema,
});
export type BoardMemberInfo = z.infer<typeof BoardMemberInfoSchema>;

export const CreateCommentInputSchema = z.object({
  body: z.string().trim().min(1).max(2000),
  mentionUserIds: z.array(z.string().min(1).max(128)).max(20).optional(),
});
export type CreateCommentInput = z.infer<typeof CreateCommentInputSchema>;

export const UpdateCommentInputSchema = z.object({
  body: z.string().trim().min(1).max(2000),
});
export type UpdateCommentInput = z.infer<typeof UpdateCommentInputSchema>;

export const CommentRecordSchema = z.object({
  id: z.string().min(1),
  boardId: z.string().min(1),
  objectId: z.string().min(1),
  authorId: z.string().min(1),
  authorName: z.string().min(1),
  parentId: z.string().nullable(),
  body: z.string(),
  mentionUserIds: z.array(z.string()),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type CommentRecord = z.infer<typeof CommentRecordSchema>;

export const NotificationRecordSchema = z.object({
  id: z.string().min(1),
  recipientUserId: z.string().min(1),
  boardId: z.string().min(1),
  commentId: z.string().nullable(),
  objectId: z.string().nullable(),
  type: z.string().min(1),
  payload: z.object({
    authorName: z.string(),
    preview: z.string(),
  }),
  readAt: z.number().int().nonnegative().nullable(),
  createdAt: z.number().int().nonnegative(),
});
export type NotificationRecord = z.infer<typeof NotificationRecordSchema>;

// --- Phase 6: AI Facilitator ---

export const AiJobTypeSchema = z.enum(['cluster', 'diagram', 'summary']);
export type AiJobType = z.infer<typeof AiJobTypeSchema>;

export const AiJobStatusSchema = z.enum(['queued', 'processing', 'completed', 'failed']);
export type AiJobStatus = z.infer<typeof AiJobStatusSchema>;

export const CreateAiJobInputSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('cluster'),
    objectIds: z.array(z.string().min(1).max(128)).min(2).max(50),
  }),
  z.object({
    type: z.literal('diagram'),
    prompt: z.string().trim().min(3).max(500),
  }),
  z.object({
    type: z.literal('summary'),
  }),
]);
export type CreateAiJobInput = z.infer<typeof CreateAiJobInputSchema>;

export const AiClusterOutputSchema = z.object({
  schemaVersion: z.literal(1),
  clusters: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(80),
        noteIds: z.array(z.string().min(1).max(128)).min(1).max(50),
      }),
    )
    .min(1)
    .max(12),
});
export type AiClusterOutput = z.infer<typeof AiClusterOutputSchema>;

export const AiDiagramOutputSchema = z.object({
  schemaVersion: z.literal(1),
  nodes: z
    .array(
      z.object({
        key: z.string().trim().min(1).max(40),
        type: z.enum(['rect', 'ellipse', 'text']),
        label: z.string().trim().min(1).max(120),
        col: z.number().int().min(0).max(8),
        row: z.number().int().min(0).max(8),
      }),
    )
    .min(1)
    .max(20),
  edges: z
    .array(
      z.object({
        from: z.string().trim().min(1).max(40),
        to: z.string().trim().min(1).max(40),
        label: z.string().trim().max(60).optional(),
      }),
    )
    .max(30),
});
export type AiDiagramOutput = z.infer<typeof AiDiagramOutputSchema>;

export const AiSummaryOutputSchema = z.object({
  schemaVersion: z.literal(1),
  summary: z.string().trim().min(1).max(1000),
  themes: z.array(z.string().trim().min(1).max(120)).max(10),
  decisions: z.array(z.string().trim().min(1).max(200)).max(10),
  actionItems: z
    .array(
      z.object({
        text: z.string().trim().min(1).max(200),
        owner: z.string().trim().max(60).nullable(),
      }),
    )
    .max(15),
});
export type AiSummaryOutput = z.infer<typeof AiSummaryOutputSchema>;

export const AiJobRecordSchema = z.object({
  id: z.string().min(1),
  boardId: z.string().min(1),
  requestedBy: z.string().min(1),
  type: AiJobTypeSchema,
  status: AiJobStatusSchema,
  progress: z.number().int().min(0).max(100),
  providerMode: z.enum(['gemini', 'stub']),
  modelName: z.string().min(1),
  inputSnapshotHash: z.string().min(1),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  resultPayload: z
    .union([AiClusterOutputSchema, AiDiagramOutputSchema, AiSummaryOutputSchema])
    .nullable(),
  appliedAt: z.number().int().nonnegative().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  completedAt: z.number().int().nonnegative().nullable(),
});
export type AiJobRecord = z.infer<typeof AiJobRecordSchema>;

export const AiApplicationMarkerSchema = z.object({
  schemaVersion: z.literal(1),
  jobId: z.string().min(1).max(128),
  proposalType: AiJobTypeSchema,
  manifestHash: z.string().min(16).max(128),
  fencingToken: z.number().int().positive(),
  createdIds: z.array(z.string().min(1).max(128)),
  repositionedNoteIds: z.array(z.string().min(1).max(128)),
  appliedAt: z.number().int().nonnegative(),
});
export type AiApplicationMarker = z.infer<typeof AiApplicationMarkerSchema>;

export const AiApplyPhaseSchema = z.enum(['prepare', 'renew', 'confirm']);
export type AiApplyPhase = z.infer<typeof AiApplyPhaseSchema>;

export const AiApplyRequestSchema = z.object({
  phase: AiApplyPhaseSchema.default('prepare'),
  force: z.boolean().optional(),
  claimId: z.string().min(1).max(128).optional(),
  fencingToken: z.number().int().positive().optional(),
});
export type AiApplyRequest = z.infer<typeof AiApplyRequestSchema>;

export const AiCommitRequestSchema = z.object({
  claimId: z.string().min(1).max(128),
  fencingToken: z.number().int().positive(),
  updateBase64: z.string().min(1).max(512_000),
  force: z.boolean().optional(),
  originWsConnectionId: z.string().min(1).max(128).optional(),
});
export type AiCommitRequest = z.infer<typeof AiCommitRequestSchema>;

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
  allowAnonWs: z.boolean().optional(),
  timestamp: z.string().min(1),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

/**
 * Validated board identifier for routing to a Durable Object instance.
 */
export const BoardIdSchema = z
  .string()
  .trim()
  .regex(
    /^[a-zA-Z0-9_-]{1,64}$/,
    'Board ID must be 1-64 alphanumeric, hyphen, or underscore characters',
  );

/**
 * Binary WebSocket message type prefixes matching y-protocols conventions.
 */
export const WS_MESSAGE_SYNC = 0;
export const WS_MESSAGE_AWARENESS = 1;

/**
 * 2D point in world or screen space.
 */
export const PointSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
});
export type Point = z.infer<typeof PointSchema>;

/**
 * Ephemeral collaborator presence metadata shared via Yjs Awareness.
 */
export const PresenceUserSchema = z.object({
  name: z.string().trim().min(1).max(40),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  cursor: PointSchema.nullable().optional(),
  selectedIds: z.array(z.string().min(1)).max(100).optional(),
});
export type PresenceUser = z.infer<typeof PresenceUserSchema>;

const BaseCanvasObjectSchema = BoardObjectSchema.extend({
  rotation: z.number().finite().default(0),
  zIndex: z.number().int().default(0),
  updatedAt: z.number().int().nonnegative(),
});

/**
 * Sticky note stored inside the shared Yjs board document.
 */
export const StickyNoteSchema = BaseCanvasObjectSchema.extend({
  type: z.literal('sticky'),
  color: z.string().min(1).max(32).default('#fef08a'),
  fontSize: z.number().finite().min(10).max(72).default(15),
  updatedAt: z.number().int().nonnegative(),
});
export type StickyNote = z.infer<typeof StickyNoteSchema>;

export const RectObjectSchema = BaseCanvasObjectSchema.extend({
  type: z.literal('rect'),
  fill: z.string().min(1).max(32).default('#dbeafe'),
  stroke: z.string().min(1).max(32).default('#2563eb'),
  strokeWidth: z.number().finite().min(0).max(24).default(2),
});
export type RectObject = z.infer<typeof RectObjectSchema>;

export const EllipseObjectSchema = BaseCanvasObjectSchema.extend({
  type: z.literal('ellipse'),
  fill: z.string().min(1).max(32).default('#dcfce7'),
  stroke: z.string().min(1).max(32).default('#16a34a'),
  strokeWidth: z.number().finite().min(0).max(24).default(2),
});
export type EllipseObject = z.infer<typeof EllipseObjectSchema>;

export const TextObjectSchema = BaseCanvasObjectSchema.extend({
  type: z.literal('text'),
  color: z.string().min(1).max(32).default('#0f172a'),
  fontSize: z.number().finite().min(10).max(96).default(20),
});
export type TextObject = z.infer<typeof TextObjectSchema>;

export const ConnectorObjectSchema = BaseCanvasObjectSchema.extend({
  type: z.literal('connector'),
  stroke: z.string().min(1).max(32).default('#334155'),
  strokeWidth: z.number().finite().min(1).max(24).default(2.5),
  startPoint: PointSchema,
  endPoint: PointSchema,
  startObjectId: z.string().min(1).max(128).nullable().optional(),
  endObjectId: z.string().min(1).max(128).nullable().optional(),
  arrowEnd: z.boolean().default(true),
});
export type ConnectorObject = z.infer<typeof ConnectorObjectSchema>;

export const FrameObjectSchema = BaseCanvasObjectSchema.extend({
  type: z.literal('frame'),
  title: z.string().max(200).default('Frame'),
  fill: z.string().min(1).max(32).default('#f8fafc'),
  stroke: z.string().min(1).max(32).default('#94a3b8'),
  strokeWidth: z.number().finite().min(0).max(24).default(2),
});
export type FrameObject = z.infer<typeof FrameObjectSchema>;

/**
 * Discriminated union of all six collaborative whiteboard object types.
 */
export const CanvasObjectSchema = z.discriminatedUnion('type', [
  StickyNoteSchema,
  RectObjectSchema,
  EllipseObjectSchema,
  TextObjectSchema,
  ConnectorObjectSchema,
  FrameObjectSchema,
]);
export type CanvasObject = z.infer<typeof CanvasObjectSchema>;
