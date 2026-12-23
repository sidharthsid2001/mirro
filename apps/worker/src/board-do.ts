import { DurableObject } from 'cloudflare:workers';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import {
  BoardRoleSchema,
  CreateBoardObjectInputSchema,
  CreateSnapshotInputSchema,
  UpdateBoardObjectInputSchema,
  WS_MESSAGE_AWARENESS,
  WS_MESSAGE_SYNC,
  canPerformBoardAction,
  createCanvasObject,
  getObjectsMap,
  readCanvasObject,
  readCanvasObjects,
  replaceCanvasObjects,
  updateCanvasObject,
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

    return Response.json({ error: 'Not found' }, { status: 404 });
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
}
