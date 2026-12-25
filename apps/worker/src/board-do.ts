import { DurableObject } from 'cloudflare:workers';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import {
  AI_APPLICATIONS_MAP_NAME,
  AiApplicationMarkerSchema,
  BoardRoleSchema,
  CreateBoardObjectInputSchema,
  CreateSnapshotInputSchema,
  UpdateBoardObjectInputSchema,
  WS_MESSAGE_AWARENESS,
  WS_MESSAGE_SYNC,
  buildAiProposalManifest,
  canPerformBoardAction,
  computeAiBaseY,
  createCanvasObject,
  getAiApplicationsMap,
  getObjectsMap,
  readCanvasObject,
  readCanvasObjects,
  replaceCanvasObjects,
  updateCanvasObject,
  validateAiCandidateTransition,
  type AiClusterOutput,
  type AiDiagramOutput,
  type AiJobType,
  type AiProposalInput,
  type AiSummaryOutput,
  type BoardRole,
  type PersistenceDiagnostics,
  type SnapshotKind,
  type SnapshotMetadata,
  type SnapshotStatus,
} from '@mirro/shared';
import type { Env } from './index';

const CURRENT_SCHEMA_VERSION = 1;
const RESTORE_ORIGIN = 'sqlite-restore';
const API_MUTATION_ORIGIN = 'api-mutation';

export const AUTO_SNAPSHOT_UPDATE_THRESHOLD = 25;
export const AUTO_SNAPSHOT_BYTE_THRESHOLD = 65_536;
export const MAX_AUTO_SNAPSHOTS = 5;
export const MAX_MANUAL_SNAPSHOTS = 50;

export type CompactionFaultPoint =
  'before_insert' | 'after_pending' | 'during_verify' | 'before_compact' | 'in_compact_tx';

interface SocketAttachment {
  sessionId: string;
  awarenessClientId: number | null;
  awarenessClock: number | null;
  userId: string;
  role: BoardRole;
}

interface StoredUpdateRow extends Record<string, SqlStorageValue> {
  id: number;
  update_payload: ArrayBuffer;
  created_at: number;
  schema_version: number;
}

interface StoredSnapshotRow extends Record<string, SqlStorageValue> {
  id: string;
  snapshot_payload: ArrayBuffer;
  state_vector: ArrayBuffer;
  schema_version: number;
  checksum: string;
  covered_update_id: number;
  kind: SnapshotKind;
  status: SnapshotStatus;
  label: string | null;
  created_by: string | null;
  created_at: number;
}

function toUint8Array(message: string | ArrayBuffer): Uint8Array | null {
  if (typeof message === 'string') {
    return null;
  }
  return new Uint8Array(message);
}

function toBinaryBytes(payload: unknown): Uint8Array | null {
  if (payload instanceof Uint8Array) {
    return payload;
  }
  if (payload instanceof ArrayBuffer) {
    return new Uint8Array(payload);
  }
  return null;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  const out = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < out.byteLength; i++) {
    hex += out[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

interface AwarenessEntry {
  clientId: number;
  clock: number;
}

function readAwarenessEntries(update: Uint8Array): AwarenessEntry[] {
  try {
    const decoder = decoding.createDecoder(update);
    const count = decoding.readVarUint(decoder);
    const entries: AwarenessEntry[] = [];
    for (let i = 0; i < count; i++) {
      const clientId = decoding.readVarUint(decoder);
      const clock = decoding.readVarUint(decoder);
      decoding.readVarString(decoder);
      entries.push({ clientId, clock });
    }
    return entries;
  } catch {
    return [];
  }
}

function toSnapshotMetadata(row: StoredSnapshotRow): SnapshotMetadata {
  const payload = toBinaryBytes(row.snapshot_payload);
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    label: row.label,
    createdBy: row.created_by,
    createdAt: Number(row.created_at),
    schemaVersion: Number(row.schema_version),
    checksum: row.checksum,
    coveredUpdateId: Number(row.covered_update_id),
    byteLength: payload ? payload.byteLength : 0,
  };
}

/**
 * Durable Object coordinating real-time Yjs synchronization, SQLite update persistence,
 * crash-safe snapshots/compaction, and version history for a single board.
 */
export class MirroBoardDO extends DurableObject<Env> {
  private doc: Y.Doc | null = null;
  private docLoadingPromise: Promise<Y.Doc> | null = null;
  private schemaReady = false;
  private compacting = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }

  private ensureSchema(): void {
    if (this.schemaReady) {
      return;
    }
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS board_updates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        update_payload BLOB NOT NULL,
        created_at INTEGER NOT NULL,
        schema_version INTEGER NOT NULL DEFAULT 1
      )
    `);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS board_snapshots (
        id TEXT PRIMARY KEY,
        snapshot_payload BLOB NOT NULL,
        state_vector BLOB NOT NULL,
        schema_version INTEGER NOT NULL DEFAULT 1,
        checksum TEXT NOT NULL,
        covered_update_id INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('automatic', 'manual')),
        status TEXT NOT NULL CHECK (status IN ('pending', 'ready', 'failed')),
        label TEXT,
        created_by TEXT,
        created_at INTEGER NOT NULL
      )
    `);
    this.ctx.storage.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_board_snapshots_status_kind_created
        ON board_snapshots(status, kind, created_at DESC)
    `);
    this.ctx.storage.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_board_snapshots_covered
        ON board_snapshots(covered_update_id DESC)
    `);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS ai_apply_claims (
        job_id TEXT PRIMARY KEY,
        claim_id TEXT NOT NULL,
        fencing_token INTEGER NOT NULL,
        claimed_by TEXT NOT NULL,
        base_y REAL NOT NULL,
        expires_at INTEGER NOT NULL,
        confirmed_at INTEGER
      )
    `);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS ai_durable_markers (
        job_id TEXT PRIMARY KEY,
        claim_id TEXT NOT NULL,
        fencing_token INTEGER NOT NULL,
        manifest_hash TEXT NOT NULL,
        update_payload BLOB NOT NULL,
        persisted_update_id INTEGER NOT NULL,
        persisted_at INTEGER NOT NULL
      )
    `);
    this.schemaReady = true;
  }

  private async verifySnapshotRow(
    row: StoredSnapshotRow,
  ): Promise<{ valid: true; doc: Y.Doc; payload: Uint8Array } | { valid: false; reason: string }> {
    if (Number(row.schema_version) !== CURRENT_SCHEMA_VERSION) {
      return { valid: false, reason: `Unsupported snapshot schema_version=${row.schema_version}` };
    }
    const payload = toBinaryBytes(row.snapshot_payload);
    const expectedVector = toBinaryBytes(row.state_vector);
    if (!payload || payload.byteLength === 0 || !expectedVector) {
      return { valid: false, reason: 'Missing snapshot payload or state vector' };
    }
    const actualChecksum = await sha256HexBytes(payload);
    if (actualChecksum !== row.checksum) {
      return { valid: false, reason: 'Snapshot checksum mismatch' };
    }
    const tempDoc = new Y.Doc();
    try {
      Y.applyUpdate(tempDoc, payload, RESTORE_ORIGIN);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown Yjs apply error';
      tempDoc.destroy();
      return { valid: false, reason: `Snapshot Yjs decode failed: ${msg}` };
    }
    const actualVector = Y.encodeStateVector(tempDoc);
    if (!bytesEqual(actualVector, expectedVector)) {
      tempDoc.destroy();
      return { valid: false, reason: 'Snapshot state vector mismatch' };
    }
    return { valid: true, doc: tempDoc, payload };
  }

  protected async getDoc(): Promise<Y.Doc> {
    if (this.doc) {
      return this.doc;
    }
    if (this.docLoadingPromise) {
      return this.docLoadingPromise;
    }

    this.docLoadingPromise = this.reconstructDoc().finally(() => {
      this.docLoadingPromise = null;
    });
    return this.docLoadingPromise;
  }

  private async reconstructDoc(): Promise<Y.Doc> {
    this.ensureSchema();
    const doc = new Y.Doc();

    const readySnapshots = this.ctx.storage.sql
      .exec<StoredSnapshotRow>(
        `SELECT id, snapshot_payload, state_vector, schema_version, checksum, covered_update_id,
                kind, status, label, created_by, created_at
         FROM board_snapshots
         WHERE status = 'ready'
         ORDER BY covered_update_id DESC, created_at DESC`,
      )
      .toArray();

    const minRow = this.ctx.storage.sql
      .exec<{ min_id: number | null }>('SELECT MIN(id) AS min_id FROM board_updates')
      .one();
    const minUpdateId = minRow.min_id !== null ? Number(minRow.min_id) : 0;

    let appliedBoundary = 0;

    if (readySnapshots.length > 0) {
      let recoveredFromSnapshot = false;
      const newestBoundary = Number(readySnapshots[0]!.covered_update_id);

      for (const snap of readySnapshots) {
        const snapBoundary = Number(snap.covered_update_id);
        // Never use an older snapshot if updates between it and the newest boundary were compacted away.
        if (
          snapBoundary < newestBoundary &&
          (minUpdateId === 0 || minUpdateId > snapBoundary + 1)
        ) {
          break;
        }

        const verification = await this.verifySnapshotRow(snap);
        if (!verification.valid) {
          console.warn(`Snapshot ${snap.id} failed verification: ${verification.reason}`);
          continue;
        }

        Y.applyUpdate(doc, verification.payload, RESTORE_ORIGIN);
        verification.doc.destroy();
        appliedBoundary = snapBoundary;
        recoveredFromSnapshot = true;
        break;
      }

      if (!recoveredFromSnapshot) {
        // Fallback to full update log only if the log still starts at id=1 (no updates compacted away).
        if (newestBoundary > 0 && minUpdateId !== 1) {
          throw new Error(
            'Board recovery failed: latest snapshot is corrupted and covered updates were already compacted',
          );
        }
      }
    }

    const rows = this.ctx.storage.sql
      .exec<StoredUpdateRow>(
        'SELECT id, update_payload, created_at, schema_version FROM board_updates WHERE id > ? ORDER BY id ASC',
        appliedBoundary,
      )
      .toArray();

    doc.transact(() => {
      for (const row of rows) {
        if (Number(row.schema_version) !== CURRENT_SCHEMA_VERSION) {
          console.warn(
            `Skipping board update ${row.id} with unsupported schema_version=${row.schema_version}`,
          );
          continue;
        }
        const bytes = toBinaryBytes(row.update_payload);
        if (!bytes || bytes.byteLength === 0) {
          console.warn(`Skipping board update ${row.id} with empty or invalid payload`);
          continue;
        }
        try {
          Y.applyUpdate(doc, bytes, RESTORE_ORIGIN);
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Unknown error';
          console.warn(`Skipping corrupted board update ${row.id}: ${message}`);
        }
      }
    }, RESTORE_ORIGIN);

    doc.on('update', (update: Uint8Array, origin: unknown) => {
      this.handleDocUpdate(update, origin);
    });

    this.doc = doc;
    return doc;
  }

  protected handleDocUpdate(update: Uint8Array, origin: unknown): void {
    if (origin === RESTORE_ORIGIN) {
      return;
    }

    this.ensureSchema();
    this.ctx.storage.sql.exec(
      'INSERT INTO board_updates (update_payload, created_at, schema_version) VALUES (?, ?, ?)',
      update,
      Date.now(),
      CURRENT_SCHEMA_VERSION,
    );

    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, WS_MESSAGE_SYNC);
    syncProtocol.writeUpdate(encoder, update);
    const payload = encoding.toUint8Array(encoder);

    for (const client of this.ctx.getWebSockets()) {
      if (client === origin) {
        continue;
      }
      try {
        client.send(payload);
      } catch {
        // Closed or broken sockets are cleaned up via webSocketClose/webSocketError.
      }
    }

    this.maybeScheduleAutoCompaction();
  }

  private maybeScheduleAutoCompaction(): void {
    if (this.compacting) {
      return;
    }
    const diag = this.getDiagnostics();
    if (
      diag.pendingUpdates >= AUTO_SNAPSHOT_UPDATE_THRESHOLD ||
      diag.pendingBytes >= AUTO_SNAPSHOT_BYTE_THRESHOLD
    ) {
      this.ctx.waitUntil(
        this.createSnapshot({ kind: 'automatic', compact: true }).catch((err) => {
          const msg = err instanceof Error ? err.message : 'Unknown error';
          console.warn(`Automatic compaction failed safely: ${msg}`);
        }),
      );
    }
  }

  /**
   * Three-stage crash-safe snapshot creation and optional update-log compaction:
   * Stage A: Persist pending snapshot without deleting updates.
   * Stage B: Read back, verify checksum, decode into temp Y.Doc, verify state vector.
   * Stage C: Atomically mark snapshot ready and delete only covered updates (id <= boundary).
   */
  async createSnapshot(options: {
    kind: SnapshotKind;
    label?: string | null;
    createdBy?: string | null;
    compact?: boolean;
    faultAt?: CompactionFaultPoint;
  }): Promise<SnapshotMetadata | null> {
    if (this.compacting) {
      return null;
    }
    this.compacting = true;
    try {
      const doc = await this.getDoc();
      this.ensureSchema();

      const maxRow = this.ctx.storage.sql
        .exec<{ max_id: number | null }>('SELECT MAX(id) AS max_id FROM board_updates')
        .one();
      const coveredUpdateId = maxRow.max_id !== null ? Number(maxRow.max_id) : 0;

      if (options.kind === 'automatic' && options.compact) {
        const latestReady = this.ctx.storage.sql
          .exec<{ covered_update_id: number }>(
            `SELECT covered_update_id FROM board_snapshots WHERE status = 'ready' ORDER BY covered_update_id DESC LIMIT 1`,
          )
          .toArray()[0];
        const latestCovered = latestReady ? Number(latestReady.covered_update_id) : 0;
        if (coveredUpdateId === 0 || coveredUpdateId <= latestCovered) {
          return null;
        }
      }

      if (options.faultAt === 'before_insert') {
        throw new Error('Injected fault: before_insert');
      }

      // Stage A: Capture & persist as pending
      const snapshotId = crypto.randomUUID();
      const payload = Y.encodeStateAsUpdate(doc);
      const stateVector = Y.encodeStateVector(doc);
      const checksum = await sha256HexBytes(payload);
      const now = Date.now();

      this.ctx.storage.sql.exec(
        `INSERT INTO board_snapshots
          (id, snapshot_payload, state_vector, schema_version, checksum, covered_update_id, kind, status, label, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
        snapshotId,
        payload,
        stateVector,
        CURRENT_SCHEMA_VERSION,
        checksum,
        coveredUpdateId,
        options.kind,
        options.label ?? null,
        options.createdBy ?? null,
        now,
      );

      if (options.faultAt === 'after_pending') {
        throw new Error('Injected fault: after_pending');
      }

      // Stage B: Read back & verify
      if (options.faultAt === 'during_verify') {
        throw new Error('Injected fault: during_verify');
      }

      const persisted = this.ctx.storage.sql
        .exec<StoredSnapshotRow>(
          `SELECT id, snapshot_payload, state_vector, schema_version, checksum, covered_update_id,
                  kind, status, label, created_by, created_at
           FROM board_snapshots WHERE id = ?`,
          snapshotId,
        )
        .one();

      const verification = await this.verifySnapshotRow(persisted);
      if (!verification.valid) {
        this.ctx.storage.sql.exec(
          `UPDATE board_snapshots SET status = 'failed' WHERE id = ?`,
          snapshotId,
        );
        throw new Error(`Snapshot verification failed: ${verification.reason}`);
      }
      verification.doc.destroy();

      if (options.faultAt === 'before_compact') {
        throw new Error('Injected fault: before_compact');
      }

      // Stage C: Atomic promotion & compaction
      this.ctx.storage.transactionSync(() => {
        const check = this.ctx.storage.sql
          .exec<{ id: string }>(
            `SELECT id FROM board_snapshots WHERE id = ? AND status = 'pending'`,
            snapshotId,
          )
          .toArray();
        if (check.length !== 1) {
          throw new Error('Pending snapshot missing during compaction transaction');
        }

        this.ctx.storage.sql.exec(
          `UPDATE board_snapshots SET status = 'ready' WHERE id = ? AND status = 'pending'`,
          snapshotId,
        );

        if (options.faultAt === 'in_compact_tx') {
          throw new Error('Injected fault: in_compact_tx');
        }

        if (options.compact && coveredUpdateId > 0) {
          this.ctx.storage.sql.exec('DELETE FROM board_updates WHERE id <= ?', coveredUpdateId);
        }

        // Enforce retention policy for automatic snapshots (never prune manual named versions).
        const autoRows = this.ctx.storage.sql
          .exec<{ id: string }>(
            `SELECT id FROM board_snapshots WHERE status = 'ready' AND kind = 'automatic' ORDER BY created_at DESC`,
          )
          .toArray();
        if (autoRows.length > MAX_AUTO_SNAPSHOTS) {
          for (const stale of autoRows.slice(MAX_AUTO_SNAPSHOTS)) {
            this.ctx.storage.sql.exec('DELETE FROM board_snapshots WHERE id = ?', stale.id);
          }
        }
      });

      const finalRow = this.ctx.storage.sql
        .exec<StoredSnapshotRow>(
          `SELECT id, snapshot_payload, state_vector, schema_version, checksum, covered_update_id,
                  kind, status, label, created_by, created_at
           FROM board_snapshots WHERE id = ?`,
          snapshotId,
        )
        .one();

      return toSnapshotMetadata(finalRow);
    } finally {
      this.compacting = false;
    }
  }

  getDiagnostics(): PersistenceDiagnostics {
    this.ensureSchema();
    const totalUpdatesRow = this.ctx.storage.sql
      .exec<{ count: number }>('SELECT COUNT(*) AS count FROM board_updates')
      .one();

    const latestSnap = this.ctx.storage.sql
      .exec<{ created_at: number; covered_update_id: number }>(
        `SELECT created_at, covered_update_id FROM board_snapshots WHERE status = 'ready' ORDER BY covered_update_id DESC, created_at DESC LIMIT 1`,
      )
      .toArray()[0];

    const latestBoundary = latestSnap ? Number(latestSnap.covered_update_id) : 0;

    const pendingRow = this.ctx.storage.sql
      .exec<{ count: number; bytes: number | null }>(
        'SELECT COUNT(*) AS count, COALESCE(SUM(LENGTH(update_payload)), 0) AS bytes FROM board_updates WHERE id > ?',
        latestBoundary,
      )
      .one();

    const snapStats = this.ctx.storage.sql
      .exec<{ total: number; ready: number; bytes: number | null }>(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN status = 'ready' THEN 1 ELSE 0 END) AS ready,
                COALESCE(SUM(LENGTH(snapshot_payload)), 0) AS bytes
         FROM board_snapshots`,
      )
      .one();

    return {
      totalUpdates: Number(totalUpdatesRow.count),
      pendingUpdates: Number(pendingRow.count),
      pendingBytes: Number(pendingRow.bytes ?? 0),
      totalSnapshots: Number(snapStats.total),
      readySnapshots: Number(snapStats.ready ?? 0),
      latestSnapshotAt: latestSnap ? Number(latestSnap.created_at) : null,
      latestSnapshotBoundary: latestSnap ? latestBoundary : null,
      snapshotBytes: Number(snapStats.bytes ?? 0),
      compactionStatus: this.compacting ? 'compacting' : 'idle',
    };
  }

  getPersistenceStats(): { updateCount: number } {
    const diag = this.getDiagnostics();
    return { updateCount: diag.totalUpdates };
  }

  listSnapshotsMetadata(): SnapshotMetadata[] {
    this.ensureSchema();
    const rows = this.ctx.storage.sql
      .exec<StoredSnapshotRow>(
        `SELECT id, snapshot_payload, state_vector, schema_version, checksum, covered_update_id,
                kind, status, label, created_by, created_at
         FROM board_snapshots
         WHERE status = 'ready'
         ORDER BY created_at DESC`,
      )
      .toArray();
    return rows.map(toSnapshotMetadata);
  }

  async restoreSnapshot(
    snapshotId: string,
    requestedBy: string,
  ): Promise<{
    restored: SnapshotMetadata;
    checkpoint: SnapshotMetadata | null;
    objectCount: number;
  }> {
    const doc = await this.getDoc();
    this.ensureSchema();

    const targetRow = this.ctx.storage.sql
      .exec<StoredSnapshotRow>(
        `SELECT id, snapshot_payload, state_vector, schema_version, checksum, covered_update_id,
                kind, status, label, created_by, created_at
         FROM board_snapshots
         WHERE id = ? AND status = 'ready'`,
        snapshotId,
      )
      .toArray()[0];

    if (!targetRow) {
      throw new Error('SNAPSHOT_NOT_FOUND');
    }

    const verification = await this.verifySnapshotRow(targetRow);
    if (!verification.valid) {
      throw new Error(`Snapshot cannot be restored: ${verification.reason}`);
    }

    const historicalObjects = readCanvasObjects(verification.doc);
    verification.doc.destroy();

    // Save a safety checkpoint of the current live board before applying historical state.
    const checkpointLabel = `Before restore: ${targetRow.label ?? targetRow.id.slice(0, 8)}`;
    const checkpoint = await this.createSnapshot({
      kind: 'manual',
      label: checkpointLabel.slice(0, 120),
      createdBy: requestedBy,
      compact: false,
    });

    replaceCanvasObjects(doc, historicalObjects, API_MUTATION_ORIGIN);

    return {
      restored: toSnapshotMetadata(targetRow),
      checkpoint,
      objectCount: historicalObjects.length,
    };
  }

  private async handleInternalRequest(request: Request): Promise<Response> {
    if (request.headers.get('x-mirro-internal') !== '1') {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    const url = new URL(request.url);
    const doc = await this.getDoc();

    if (request.method === 'GET' && url.pathname === '/internal/objects') {
      return Response.json({ objects: readCanvasObjects(doc) });
    }

    if (request.method === 'POST' && url.pathname === '/internal/objects') {
      const body: unknown = await request.json().catch(() => null);
      const parsed = CreateBoardObjectInputSchema.safeParse(body);
      if (!parsed.success) {
        return Response.json(
          { error: 'Invalid object payload', details: parsed.error.flatten() },
          { status: 400 },
        );
      }
      const created = createCanvasObject(doc, parsed.data, API_MUTATION_ORIGIN);
      return Response.json({ id: created.id }, { status: 201 });
    }

    if (request.method === 'PATCH' && url.pathname.startsWith('/internal/objects/')) {
      const objectId = decodeURIComponent(url.pathname.slice('/internal/objects/'.length));
      if (!objectId) {
        return Response.json({ error: 'Missing object ID' }, { status: 400 });
      }
      const body: unknown = await request.json().catch(() => null);
      const parsed = UpdateBoardObjectInputSchema.safeParse(body);
      if (!parsed.success) {
        return Response.json(
          { error: 'Invalid object update payload', details: parsed.error.flatten() },
          { status: 400 },
        );
      }
      const updated = updateCanvasObject(doc, objectId, parsed.data, API_MUTATION_ORIGIN);
      if (!updated) {
        return Response.json({ error: 'Object not found' }, { status: 404 });
      }
      const objMap = getObjectsMap(doc).get(objectId);
      const object = objMap ? readCanvasObject(objMap) : null;
      return Response.json({ object });
    }

    if (request.method === 'GET' && url.pathname === '/internal/snapshots') {
      return Response.json({ snapshots: this.listSnapshotsMetadata() });
    }

    if (request.method === 'POST' && url.pathname === '/internal/snapshots') {
      const body: unknown = await request.json().catch(() => null);
      const parsed = CreateSnapshotInputSchema.safeParse(body);
      if (!parsed.success) {
        return Response.json(
          { error: 'Invalid snapshot label', details: parsed.error.flatten() },
          { status: 400 },
        );
      }
      const createdBy = request.headers.get('x-mirro-user-name') ?? 'Unknown';
      const snapshot = await this.createSnapshot({
        kind: 'manual',
        label: parsed.data.label,
        createdBy,
        compact: false,
      });
      return Response.json({ snapshot }, { status: 201 });
    }

    if (
      request.method === 'POST' &&
      url.pathname.startsWith('/internal/snapshots/') &&
      url.pathname.endsWith('/restore')
    ) {
      const snapshotId = decodeURIComponent(
        url.pathname.slice('/internal/snapshots/'.length, -'/restore'.length),
      );
      if (!snapshotId) {
        return Response.json({ error: 'Missing snapshot ID' }, { status: 400 });
      }
      const requestedBy = request.headers.get('x-mirro-user-name') ?? 'Unknown';
      try {
        const result = await this.restoreSnapshot(snapshotId, requestedBy);
        return Response.json(result);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Restore failed';
        if (msg === 'SNAPSHOT_NOT_FOUND') {
          return Response.json({ error: 'Snapshot not found' }, { status: 404 });
        }
        return Response.json({ error: msg }, { status: 400 });
      }
    }

    if (request.method === 'GET' && url.pathname === '/internal/diagnostics') {
      return Response.json({ diagnostics: this.getDiagnostics() });
    }

    if (request.method === 'POST' && url.pathname.startsWith('/internal/ai-claims/') && url.pathname.endsWith('/acquire')) {
      const jobId = decodeURIComponent(
        url.pathname.slice('/internal/ai-claims/'.length, -'/acquire'.length),
      );
      return this.handleAcquireAiClaim(jobId, request);
    }

    if (request.method === 'POST' && url.pathname.startsWith('/internal/ai-claims/') && url.pathname.endsWith('/renew')) {
      const jobId = decodeURIComponent(
        url.pathname.slice('/internal/ai-claims/'.length, -'/renew'.length),
      );
      return this.handleRenewAiClaim(jobId, request);
    }

    if (request.method === 'POST' && url.pathname.startsWith('/internal/ai-commit/')) {
      const jobId = decodeURIComponent(url.pathname.slice('/internal/ai-commit/'.length));
      return this.handleCommitAiUpdate(jobId, request);
    }

    if (request.method === 'POST' && url.pathname.startsWith('/internal/ai-claims/') && url.pathname.endsWith('/confirm')) {
      const jobId = decodeURIComponent(
        url.pathname.slice('/internal/ai-claims/'.length, -'/confirm'.length),
      );
      return this.handleConfirmAiClaim(jobId, request);
    }

    return Response.json({ error: 'Not found' }, { status: 404 });
  }

  private async computeObjectsSnapshotHash(doc: Y.Doc): Promise<string> {
    const objects = readCanvasObjects(doc);
    return sha256HexBytes(
      new TextEncoder().encode(
        JSON.stringify(objects.map((o) => ({ id: o.id, text: o.text, updatedAt: o.updatedAt }))),
      ),
    );
  }

  private getDurableMarkerRow(jobId: string): {
    job_id: string;
    claim_id: string;
    fencing_token: number;
    manifest_hash: string;
    update_payload: ArrayBuffer;
    persisted_update_id: number;
    persisted_at: number;
  } | null {
    this.ensureSchema();
    const row = this.ctx.storage.sql
      .exec<{
        job_id: string;
        claim_id: string;
        fencing_token: number;
        manifest_hash: string;
        update_payload: ArrayBuffer;
        persisted_update_id: number;
        persisted_at: number;
      }>(
        `SELECT m.* FROM ai_durable_markers m
         INNER JOIN board_updates u ON u.id = m.persisted_update_id
         WHERE m.job_id = ?`,
        jobId,
      )
      .toArray()[0];
    return row ?? null;
  }

  private async handleAcquireAiClaim(jobId: string, request: Request): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      userId?: string;
      jobType?: AiJobType;
      resultPayload?: AiClusterOutput | AiDiagramOutput | AiSummaryOutput;
      inputSnapshotHash?: string;
      force?: boolean;
      leaseMs?: number;
    } | null;
    if (!body?.userId || !body.jobType || !body.resultPayload || !body.inputSnapshotHash) {
      return Response.json({ error: 'Invalid claim acquire payload' }, { status: 400 });
    }

    const doc = await this.getDoc();
    const now = Date.now();
    const leaseMs = Math.max(1000, Math.min(60_000, body.leaseMs ?? 15_000));
    const proposal = { type: body.jobType, result: body.resultPayload } as AiProposalInput;

    const durable = this.getDurableMarkerRow(jobId);
    if (durable) {
      const bytes = toBinaryBytes(durable.update_payload);
      return Response.json({
        status: 'already_applied',
        claimId: durable.claim_id,
        fencingToken: Number(durable.fencing_token),
        manifestHash: durable.manifest_hash,
        acceptedUpdateBase64: bytes ? bytesToBase64(bytes) : '',
      });
    }

    // Check preconditions against authoritative DO doc
    const existingObjects = readCanvasObjects(doc);
    const existingById = new Map(existingObjects.map((o) => [o.id, o]));
    if (proposal.type === 'cluster') {
      for (const c of proposal.result.clusters) {
        for (const nId of c.noteIds) {
          const note = existingById.get(nId);
          if (!note || note.type !== 'sticky') {
            return Response.json(
              { status: 'integrity_error', integrityError: true, error: `Missing sticky note ${nId}` },
              { status: 409 },
            );
          }
        }
      }
    }

    if (!body.force) {
      const currentHash = await this.computeObjectsSnapshotHash(doc);
      if (currentHash !== body.inputSnapshotHash) {
        return Response.json(
          { status: 'stale', stale: true, error: 'Board changed since preview was generated' },
          { status: 409 },
        );
      }
    }

    const baseY = computeAiBaseY(existingObjects);
    const manifest = buildAiProposalManifest(jobId, proposal, baseY);
    for (const spec of manifest.createdSpecs) {
      if (spec.id && existingById.has(spec.id)) {
        return Response.json(
          {
            status: 'integrity_error',
            integrityError: true,
            error: `Deterministic object ID collision for ${spec.id}`,
          },
          { status: 409 },
        );
      }
    }

    const existingMarker = getAiApplicationsMap(doc).get(jobId);
    if (existingMarker !== undefined) {
      return Response.json(
        {
          status: 'integrity_error',
          integrityError: true,
          error: 'In-memory application marker exists without durable SQLite record',
        },
        { status: 409 },
      );
    }

    const claimId = crypto.randomUUID();
    const expiresAt = now + leaseMs;
    const txResult = this.ctx.storage.transactionSync(() => {
      this.ensureSchema();
      const row = this.ctx.storage.sql
        .exec<{
          claim_id: string;
          fencing_token: number;
          expires_at: number;
          confirmed_at: number | null;
        }>('SELECT claim_id, fencing_token, expires_at, confirmed_at FROM ai_apply_claims WHERE job_id = ?', jobId)
        .toArray()[0];

      if (row && row.confirmed_at !== null) {
        return { conflict: 'already_confirmed' as const };
      }
      if (row && Number(row.expires_at) >= now) {
        return {
          conflict: 'in_progress' as const,
          retryAfterMs: Math.max(100, Number(row.expires_at) - now),
        };
      }

      const nextToken = row ? Number(row.fencing_token) + 1 : 1;
      this.ctx.storage.sql.exec(
        `INSERT INTO ai_apply_claims (job_id, claim_id, fencing_token, claimed_by, base_y, expires_at, confirmed_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(job_id) DO UPDATE SET
           claim_id = excluded.claim_id,
           fencing_token = excluded.fencing_token,
           claimed_by = excluded.claimed_by,
           base_y = excluded.base_y,
           expires_at = excluded.expires_at,
           confirmed_at = NULL`,
        jobId,
        claimId,
        nextToken,
        body.userId,
        baseY,
        expiresAt,
      );
      return { conflict: null, fencingToken: nextToken };
    });

    if (txResult.conflict === 'in_progress') {
      return Response.json(
        {
          status: 'in_progress',
          inProgress: true,
          retryAfterMs: txResult.retryAfterMs,
          error: 'AI job application already in progress',
        },
        { status: 409 },
      );
    }
    if (txResult.conflict === 'already_confirmed') {
      return Response.json(
        { status: 'already_confirmed', error: 'AI job has already been confirmed' },
        { status: 409 },
      );
    }

    return Response.json({
      status: 'prepared',
      claimId,
      fencingToken: txResult.fencingToken,
      baseY,
      expiresAt,
    });
  }

  private async handleRenewAiClaim(jobId: string, request: Request): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      claimId?: string;
      fencingToken?: number;
      leaseMs?: number;
    } | null;
    if (!body?.claimId || typeof body.fencingToken !== 'number') {
      return Response.json({ error: 'Invalid claim renew payload' }, { status: 400 });
    }
    const now = Date.now();
    const leaseMs = Math.max(1000, Math.min(60_000, body.leaseMs ?? 15_000));
    const expiresAt = now + leaseMs;

    const renewed = this.ctx.storage.transactionSync(() => {
      this.ensureSchema();
      const res = this.ctx.storage.sql.exec(
        `UPDATE ai_apply_claims
         SET expires_at = ?
         WHERE job_id = ? AND claim_id = ? AND fencing_token = ? AND confirmed_at IS NULL AND expires_at >= ?`,
        expiresAt,
        jobId,
        body.claimId,
        body.fencingToken,
        now,
      );
      return res.rowsWritten > 0;
    });

    if (!renewed) {
      return Response.json(
        { claimExpired: true, error: 'Application claim expired or superseded' },
        { status: 409 },
      );
    }
    return Response.json({ ok: true, expiresAt });
  }

  private async handleCommitAiUpdate(jobId: string, request: Request): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      claimId?: string;
      fencingToken?: number;
      updateBase64?: string;
      jobType?: AiJobType;
      resultPayload?: AiClusterOutput | AiDiagramOutput | AiSummaryOutput;
      inputSnapshotHash?: string;
      force?: boolean;
      authenticatedUserId?: string;
      originWsConnectionId?: string;
      faultPoint?: 'in_sqlite' | 'after_sqlite_before_doc';
    } | null;

    if (
      !body?.claimId ||
      typeof body.fencingToken !== 'number' ||
      !body.updateBase64 ||
      !body.jobType ||
      !body.resultPayload ||
      !body.inputSnapshotHash ||
      !body.authenticatedUserId
    ) {
      return Response.json({ error: 'Invalid commit payload' }, { status: 400 });
    }

    let updateBytes: Uint8Array;
    try {
      updateBytes = base64ToBytes(body.updateBase64);
    } catch {
      return Response.json({ error: 'Invalid base64 update payload' }, { status: 400 });
    }

    // Idempotent retry for lost HTTP response on an already committed durable marker
    const existingDurable = this.getDurableMarkerRow(jobId);
    if (existingDurable) {
      if (
        existingDurable.claim_id === body.claimId &&
        Number(existingDurable.fencing_token) === body.fencingToken
      ) {
        const persistedBytes = toBinaryBytes(existingDurable.update_payload);
        return Response.json({
          ok: true,
          alreadyCommitted: true,
          persistedUpdateId: Number(existingDurable.persisted_update_id),
          acceptedUpdateBase64: persistedBytes ? bytesToBase64(persistedBytes) : body.updateBase64,
        });
      }
      return Response.json(
        { claimExpired: true, error: 'Job already committed by a different claim' },
        { status: 409 },
      );
    }

    const doDoc = await this.getDoc();
    const now = Date.now();

    // Check claim before candidate validation
    this.ensureSchema();
    const claimRow = this.ctx.storage.sql
      .exec<{
        claim_id: string;
        fencing_token: number;
        base_y: number;
        expires_at: number;
        confirmed_at: number | null;
      }>('SELECT claim_id, fencing_token, base_y, expires_at, confirmed_at FROM ai_apply_claims WHERE job_id = ?', jobId)
      .toArray()[0];

    if (
      !claimRow ||
      claimRow.claim_id !== body.claimId ||
      Number(claimRow.fencing_token) !== body.fencingToken ||
      claimRow.confirmed_at !== null ||
      Number(claimRow.expires_at) < now
    ) {
      return Response.json(
        { claimExpired: true, error: 'Application claim expired or superseded' },
        { status: 409 },
      );
    }

    // Revalidate commit-time board preconditions
    const proposal = { type: body.jobType, result: body.resultPayload } as AiProposalInput;
    const existingById = new Map(readCanvasObjects(doDoc).map((o) => [o.id, o]));
    if (proposal.type === 'cluster') {
      for (const c of proposal.result.clusters) {
        for (const nId of c.noteIds) {
          const note = existingById.get(nId);
          if (!note || note.type !== 'sticky') {
            return Response.json(
              { integrityError: true, error: `Missing sticky note ${nId}` },
              { status: 409 },
            );
          }
        }
      }
    }
    if (!body.force) {
      const currentHash = await this.computeObjectsSnapshotHash(doDoc);
      if (currentHash !== body.inputSnapshotHash) {
        return Response.json(
          { stale: true, error: 'Board changed since preview was generated' },
          { status: 409 },
        );
      }
    }

    // Isolated candidate Y.Doc validation (never mutates doDoc)
    const manifest = buildAiProposalManifest(jobId, proposal, Number(claimRow.base_y));
    const candidateDoc = new Y.Doc();
    try {
      Y.applyUpdate(candidateDoc, Y.encodeStateAsUpdate(doDoc));
      try {
        Y.applyUpdate(candidateDoc, updateBytes);
      } catch {
        return Response.json({ error: 'Malformed Yjs update payload' }, { status: 400 });
      }
      const validationError = validateAiCandidateTransition(
        doDoc,
        candidateDoc,
        manifest,
        body.fencingToken,
      );
      if (validationError) {
        return Response.json(
          { integrityError: true, error: validationError },
          { status: 409 },
        );
      }
    } finally {
      candidateDoc.destroy();
    }

    // Synchronous atomic SQLite transaction (never touches doDoc inside transactionSync)
    let persistedUpdateId: number;
    try {
      const commitNow = Date.now();
      persistedUpdateId = this.ctx.storage.transactionSync(() => {
        this.ensureSchema();
        const freshClaim = this.ctx.storage.sql
          .exec<{
            claim_id: string;
            fencing_token: number;
            expires_at: number;
            confirmed_at: number | null;
          }>(
            'SELECT claim_id, fencing_token, expires_at, confirmed_at FROM ai_apply_claims WHERE job_id = ?',
            jobId,
          )
          .toArray()[0];
        if (
          !freshClaim ||
          freshClaim.claim_id !== body.claimId ||
          Number(freshClaim.fencing_token) !== body.fencingToken ||
          freshClaim.confirmed_at !== null ||
          Number(freshClaim.expires_at) < commitNow
        ) {
          throw new Error('CLAIM_EXPIRED');
        }

        this.ctx.storage.sql.exec(
          'INSERT INTO board_updates (update_payload, created_at, schema_version) VALUES (?, ?, ?)',
          updateBytes,
          commitNow,
          CURRENT_SCHEMA_VERSION,
        );
        const idRow = this.ctx.storage.sql
          .exec<{ id: number }>('SELECT last_insert_rowid() AS id')
          .toArray()[0];
        const rowId = Number(idRow?.id ?? 0);

        this.ctx.storage.sql.exec(
          `INSERT INTO ai_durable_markers (job_id, claim_id, fencing_token, manifest_hash, update_payload, persisted_update_id, persisted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          jobId,
          body.claimId,
          body.fencingToken,
          manifest.manifestHash,
          updateBytes,
          rowId,
          commitNow,
        );

        if (body.faultPoint === 'in_sqlite') {
          throw new Error('SIMULATED_SQLITE_FAILURE');
        }
        return rowId;
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'SQLite commit failed';
      if (msg === 'CLAIM_EXPIRED') {
        return Response.json(
          { claimExpired: true, error: 'Application claim expired or superseded' },
          { status: 409 },
        );
      }
      return Response.json({ error: msg }, { status: 500 });
    }

    // Apply to authoritative in-memory Y.Doc only AFTER SQLite commit succeeds
    try {
      if (body.faultPoint === 'after_sqlite_before_doc') {
        throw new Error('SIMULATED_IN_MEMORY_DOC_FAILURE');
      }
      Y.applyUpdate(doDoc, updateBytes, RESTORE_ORIGIN);
    } catch (err) {
      // Invalidate in-memory Y.Doc so next getDoc() reconstructs from committed SQLite state
      if (this.doc === doDoc) {
        this.doc = null;
      }
      doDoc.destroy();
      const msg = err instanceof Error ? err.message : 'In-memory integration failed';
      return Response.json({ error: msg, recoverableFromSqlite: true }, { status: 500 });
    }

    // Broadcast to all other authenticated clients (never trust spoofed originWsConnectionId)
    const wsEncoder = encoding.createEncoder();
    encoding.writeVarUint(wsEncoder, WS_MESSAGE_SYNC);
    syncProtocol.writeUpdate(wsEncoder, updateBytes);
    const wsPayload = encoding.toUint8Array(wsEncoder);

    for (const client of this.ctx.getWebSockets()) {
      const att = client.deserializeAttachment() as SocketAttachment | null;
      if (
        body.originWsConnectionId &&
        att &&
        att.sessionId === body.originWsConnectionId &&
        att.userId === body.authenticatedUserId
      ) {
        continue;
      }
      try {
        client.send(wsPayload);
      } catch {
        // Closed sockets cleaned up on close/error.
      }
    }

    return Response.json({
      ok: true,
      persistedUpdateId,
      acceptedUpdateBase64: body.updateBase64,
    });
  }

  private async handleConfirmAiClaim(jobId: string, request: Request): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      claimId?: string;
      fencingToken?: number;
      jobType?: AiJobType;
      resultPayload?: AiClusterOutput | AiDiagramOutput | AiSummaryOutput;
    } | null;
    if (!body?.claimId || typeof body.fencingToken !== 'number' || !body.jobType || !body.resultPayload) {
      return Response.json({ error: 'Invalid confirm payload' }, { status: 400 });
    }

    const durable = this.getDurableMarkerRow(jobId);
    if (!durable) {
      return Response.json(
        { pendingSync: true, error: 'Application marker not yet durably persisted' },
        { status: 409 },
      );
    }

    this.ensureSchema();
    const claimRow = this.ctx.storage.sql
      .exec<{
        claim_id: string;
        fencing_token: number;
        base_y: number;
        confirmed_at: number | null;
      }>('SELECT claim_id, fencing_token, base_y, confirmed_at FROM ai_apply_claims WHERE job_id = ?', jobId)
      .toArray()[0];

    if (
      !claimRow ||
      claimRow.claim_id !== body.claimId ||
      Number(claimRow.fencing_token) !== body.fencingToken
    ) {
      return Response.json(
        { claimExpired: true, error: 'Application claim expired or superseded' },
        { status: 409 },
      );
    }

    const proposal = { type: body.jobType, result: body.resultPayload } as AiProposalInput;
    const expectedManifest = buildAiProposalManifest(jobId, proposal, Number(claimRow.base_y));
    if (durable.manifest_hash !== expectedManifest.manifestHash) {
      return Response.json(
        { integrityError: true, error: 'Durable marker manifest hash mismatch' },
        { status: 409 },
      );
    }

    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `UPDATE ai_apply_claims SET confirmed_at = COALESCE(confirmed_at, ?) WHERE job_id = ? AND claim_id = ? AND fencing_token = ?`,
        now,
        jobId,
        body.claimId,
        body.fencingToken,
      );
    });

    return Response.json({ ok: true, alreadyConfirmed: claimRow.confirmed_at !== null });
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/internal/')) {
      return this.handleInternalRequest(request);
    }

    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected Upgrade: websocket', { status: 426 });
    }

    const parsedRole = BoardRoleSchema.safeParse(request.headers.get('x-mirro-role') ?? 'viewer');
    const role: BoardRole = parsedRole.success ? parsedRole.data : 'viewer';
    const userId = request.headers.get('x-mirro-user-id') ?? 'anonymous';

    const doc = await this.getDoc();
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    const attachment: SocketAttachment = {
      sessionId: crypto.randomUUID(),
      awarenessClientId: null,
      awarenessClock: null,
      userId,
      role,
    };

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(attachment);
    server.send(
      JSON.stringify({
        type: 'connection',
        wsConnectionId: attachment.sessionId,
        role,
      }),
    );

    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, WS_MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(encoder, doc);
    server.send(encoding.toUint8Array(encoder));

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const data = toUint8Array(message);
    if (!data || data.byteLength === 0) {
      return;
    }

    const attachment = (ws.deserializeAttachment() as SocketAttachment | null) ?? {
      sessionId: crypto.randomUUID(),
      awarenessClientId: null,
      awarenessClock: null,
      userId: 'anonymous',
      role: 'viewer' as BoardRole,
    };

    const doc = await this.getDoc();
    try {
      const decoder = decoding.createDecoder(data);
      const messageType = decoding.readVarUint(decoder);

      if (messageType === WS_MESSAGE_SYNC) {
        const peekDecoder = decoding.createDecoder(data);
        decoding.readVarUint(peekDecoder);
        const syncSubType = decoding.readVarUint(peekDecoder);

        const isWriteSync =
          syncSubType === syncProtocol.messageYjsSyncStep2 ||
          syncSubType === syncProtocol.messageYjsUpdate;

        if (isWriteSync && !canPerformBoardAction(attachment.role, 'edit')) {
          ws.send(JSON.stringify({ error: 'Forbidden: read-only role cannot mutate board' }));
          return;
        }

        if (isWriteSync) {
          const guardDecoder = decoding.createDecoder(data);
          decoding.readVarUint(guardDecoder);
          decoding.readVarUint(guardDecoder);
          const rawUpdate = decoding.readVarUint8Array(guardDecoder);
          const guardError = this.validateWsMarkerGuard(doc, rawUpdate);
          if (guardError) {
            ws.send(JSON.stringify({ error: guardError }));
            return;
          }
        }

        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, WS_MESSAGE_SYNC);
        syncProtocol.readSyncMessage(decoder, encoder, doc, ws);
        if (encoding.length(encoder) > 1) {
          ws.send(encoding.toUint8Array(encoder));
        }
        return;
      }

      if (messageType === WS_MESSAGE_AWARENESS) {
        const awarenessUpdate = decoding.readVarUint8Array(decoder);
        const entries = readAwarenessEntries(awarenessUpdate);
        const primary = entries[0];
        if (primary !== undefined) {
          let dirty = false;
          if (attachment.awarenessClientId === null) {
            attachment.awarenessClientId = primary.clientId;
            attachment.awarenessClock = primary.clock;
            dirty = true;
          } else {
            const ownEntry = entries.find((e) => e.clientId === attachment.awarenessClientId);
            if (ownEntry && ownEntry.clock > (attachment.awarenessClock ?? 0)) {
              attachment.awarenessClock = ownEntry.clock;
              dirty = true;
            }
          }
          if (dirty) {
            ws.serializeAttachment(attachment);
          }
        }

        for (const client of this.ctx.getWebSockets()) {
          if (client === ws) {
            continue;
          }
          try {
            client.send(data);
          } catch {
            // Ignore send failures on closing sockets.
          }
        }
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'Malformed message';
      console.warn(`Ignoring malformed WebSocket message: ${reason}`);
    }
  }

  override async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    this.broadcastAwarenessRemoval(ws);
    try {
      ws.close(code, reason);
    } catch {
      // Socket may already be closed.
    }
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    this.broadcastAwarenessRemoval(ws);
    try {
      ws.close(1011, 'WebSocket error');
    } catch {
      // Socket may already be closed.
    }
  }

  private broadcastAwarenessRemoval(ws: WebSocket): void {
    const attachment = ws.deserializeAttachment() as SocketAttachment | null;
    if (!attachment || attachment.awarenessClientId === null) {
      return;
    }

    // Encode a null-state awareness update at the socket's latest observed clock so
    // y-protocols/awareness (`currClock === clock && state === null`) accepts the
    // removal immediately while still rejecting stale non-null updates (`clock <= currClock`).
    const updateEncoder = encoding.createEncoder();
    encoding.writeVarUint(updateEncoder, 1);
    encoding.writeVarUint(updateEncoder, attachment.awarenessClientId);
    encoding.writeVarUint(updateEncoder, attachment.awarenessClock ?? 1);
    encoding.writeVarString(updateEncoder, 'null');
    const removalUpdate = encoding.toUint8Array(updateEncoder);

    const removalEncoder = encoding.createEncoder();
    encoding.writeVarUint(removalEncoder, WS_MESSAGE_AWARENESS);
    encoding.writeVarUint8Array(removalEncoder, removalUpdate);
    const payload = encoding.toUint8Array(removalEncoder);

    for (const client of this.ctx.getWebSockets()) {
      if (client === ws) {
        continue;
      }
      try {
        client.send(payload);
      } catch {
        // Ignore closed sockets.
      }
    }
  }

  private validateWsMarkerGuard(doc: Y.Doc, rawUpdate: Uint8Array): string | null {
    let decoded: ReturnType<typeof Y.decodeUpdate>;
    try {
      decoded = Y.decodeUpdate(rawUpdate);
    } catch {
      return null;
    }

    for (const struct of decoded.structs) {
      const parent = (struct as { parent?: unknown }).parent;
      if (parent !== AI_APPLICATIONS_MAP_NAME) {
        continue;
      }
      const parentSub = (struct as { parentSub?: string | null }).parentSub;
      if (!parentSub) {
        return 'Forbidden: aiApplications markers require fenced commit';
      }
      const durable = this.getDurableMarkerRow(parentSub);
      if (!durable) {
        return 'Forbidden: aiApplications markers require fenced commit';
      }
      const contentArr = (struct as { content?: { arr?: unknown[] } }).content?.arr;
      const incoming = contentArr?.[0];
      const parsed = AiApplicationMarkerSchema.safeParse(incoming);
      if (
        !parsed.success ||
        parsed.data.jobId !== parentSub ||
        parsed.data.manifestHash !== durable.manifest_hash ||
        parsed.data.fencingToken !== Number(durable.fencing_token)
      ) {
        return 'Forbidden: aiApplications markers cannot be overwritten over WebSocket';
      }
    }

    const dsClients = decoded.ds.clients;
    if (dsClients.size > 0) {
      const markersMap = getAiApplicationsMap(doc);
      if (markersMap.size > 0) {
        const internalMap = (markersMap as unknown as { _map?: Map<string, { id: { client: number; clock: number }; length: number }> })._map;
        if (internalMap) {
          for (const item of internalMap.values()) {
            const ranges = dsClients.get(item.id.client);
            if (!ranges) continue;
            for (const r of ranges) {
              if (r.clock <= item.id.clock && r.clock + r.len > item.id.clock) {
                return 'Forbidden: aiApplications markers cannot be deleted over WebSocket';
              }
            }
          }
        }
      }
    }

    return null;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
