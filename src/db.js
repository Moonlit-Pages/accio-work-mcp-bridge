import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import {
  DEFAULT_LEASE_SECONDS,
  MAX_LEASE_SECONDS,
  MIN_LEASE_SECONDS,
  STATUSES,
  TERMINAL_STATUSES,
  newClaimToken,
  newTaskId,
  nowMs,
  toIso
} from './config.js';
import { BridgeError, fail, isSqliteBusy } from './errors.js';
import {
  composeExecutionReport,
  MAX_EXECUTION_ITEMS_PER_CALL,
  sanitizeParams,
  sanitizeText,
  summarizeExecutionItems
} from './execution-report.js';

const SCHEMA_VERSION = 7;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id                  TEXT PRIMARY KEY,
  parent_id           TEXT,
  title               TEXT NOT NULL,
  instructions        TEXT NOT NULL,
  acceptance_criteria TEXT,
  workspace           TEXT,
  priority            INTEGER NOT NULL DEFAULT 50,
  status              TEXT NOT NULL,
  claimed_by          TEXT,
  claim_token         TEXT,
  cancelled_claim_token_hash TEXT,
  lease_expires_at    INTEGER,
  attempts            INTEGER NOT NULL DEFAULT 0,
  progress_percent    INTEGER,
  progress_message    TEXT,
  result_summary      TEXT,
  result              TEXT,
  artifacts           TEXT,
  error               TEXT,
  metadata            TEXT,
  idempotency_key     TEXT,
  delivery_kind       TEXT NOT NULL DEFAULT 'text',
  delivery_policy     TEXT,
  delivery_metadata   TEXT,
  late_delivery_metadata TEXT,
  late_result_summary TEXT,
  late_result         TEXT,
  late_artifacts      TEXT,
  late_submitted_at   INTEGER,
  late_submitted_by   TEXT,
  late_reason         TEXT,
  review_status       TEXT NOT NULL DEFAULT 'none',
  reviewer            TEXT,
  review_comment      TEXT,
  review_checklist    TEXT,
  review_issues       TEXT,
  review_evidence     TEXT,
  review_remediation  TEXT,
  review_quality      TEXT,
  fallback_status     TEXT NOT NULL DEFAULT 'none',
  fallback_id         TEXT,
  fallback_reason     TEXT,
  fallback_attempts   TEXT,
  fallback_evidence   TEXT,
  fallback_authorized_at INTEGER,
  fallback_authorized_by TEXT,
  fallback_result_summary TEXT,
  fallback_result     TEXT,
  fallback_artifacts  TEXT,
  fallback_completed_at INTEGER,
  fallback_completed_by TEXT,
  fallback_completion_evidence TEXT,
  fallback_verification TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  claimed_at          INTEGER,
  submitted_at        INTEGER,
  reviewed_at         INTEGER,
  finished_at         INTEGER,
  due_at              INTEGER,
  risk                TEXT NOT NULL DEFAULT 'write',
  phase               TEXT NOT NULL DEFAULT 'single',
  publish_required    INTEGER NOT NULL DEFAULT 0,
  approved_task_id    TEXT,
  publication_json    TEXT,
  late_publication_json TEXT,
  fallback_publication_json TEXT,
  verification_json   TEXT,
  reconciliation_json TEXT,
  execution_json      TEXT,
  execution_provenance TEXT,
  execution_channel   TEXT,
  external_actions_json TEXT,
  evidence_json       TEXT,
  review_phase        TEXT,
  last_checkpoint     TEXT,
  last_checkpoint_status TEXT,
  last_checkpoint_at  INTEGER,
  blocked_reason      TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_idempotency
  ON tasks(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_worker ON tasks(claimed_by, status);
CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at);

CREATE TABLE IF NOT EXISTS events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id    TEXT NOT NULL,
  type       TEXT NOT NULL,
  actor      TEXT,
  message    TEXT,
  data       TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id, id);

CREATE TABLE IF NOT EXISTS automation_creations (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL,
  pattern_key     TEXT NOT NULL,
  status          TEXT NOT NULL,
  request_json    TEXT,
  evidence_json   TEXT,
  items_json      TEXT,
  error           TEXT,
  actor           TEXT,
  idempotency_key TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_automation_pattern
  ON automation_creations(user_id, pattern_key);
CREATE INDEX IF NOT EXISTS idx_automation_status
  ON automation_creations(status);
`;

function parseJson(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function nullable(value) {
  return value === undefined ? null : value;
}

function normalizeEvidenceItems(items) {
  if (!Array.isArray(items)) return [];
  return items.slice(0, 100).map((item, index) => {
    if (typeof item === 'string') {
      return { kind: 'other', type: 'other', value: sanitizeText(item, 2000).value };
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      fail('INVALID_ARGUMENT', `evidence item ${index} must be a string or object`);
    }
    const output = {};
    for (const key of [
      'id',
      'type',
      'kind',
      'path',
      'url',
      'description',
      'sha256',
      'mime_type',
      'tool',
      'summary'
    ]) {
      if (item[key] !== undefined && item[key] !== null) {
        output[key] = typeof item[key] === 'string' ? sanitizeText(item[key], 2000).value : item[key];
      }
    }
    if (item.readback !== undefined) output.readback = sanitizeParams(item.readback).value;
    if (item.details !== undefined) output.details = sanitizeParams(item.details).value;
    if (Number.isFinite(Number(item.bytes))) output.bytes = Number(item.bytes);
    if (item.captured_at) output.captured_at = String(item.captured_at);
    output.kind = output.kind ?? output.type ?? 'other';
    return output;
  });
}

function claimTokenHash(token) {
  if (!token) return null;
  return createHash('sha256').update(String(token), 'utf8').digest('hex');
}

function claimTokenFingerprint(token) {
  const hash = claimTokenHash(token);
  return hash ? hash.slice(0, 16) : null;
}

function normalizeWorker(worker) {
  if (typeof worker !== 'string' || worker.trim() === '') {
    fail('INVALID_ARGUMENT', 'worker must be a non-empty string');
  }
  return worker.trim();
}

function publicTask(row, options = {}) {
  if (!row) return null;
  const now = nowMs();
  const leaseSeconds =
    row.lease_expires_at === null || row.lease_expires_at === undefined
      ? null
      : Math.max(0, Math.round((Number(row.lease_expires_at) - now) / 1000));
  const executionReport = parseJson(row.execution_json, null);

  const task = {
    id: row.id,
    parent_id: row.parent_id ?? null,
    title: row.title,
    instructions: row.instructions,
    acceptance_criteria: row.acceptance_criteria ?? null,
    workspace: row.workspace ?? null,
    priority: Number(row.priority),
    status: row.status,
    risk: row.risk ?? 'write',
    phase: row.phase ?? 'single',
    publish_required: Boolean(row.publish_required),
    approved_task_id: row.approved_task_id ?? null,
    execution_reported: Boolean(executionReport?.reported),
    blocked: Boolean(
      (row.blocked_reason &&
        ['claimed', 'running', 'pending'].includes(row.status)) ||
        (row.status === 'pending' && row.error)
    ),
    blocked_reason:
      row.blocked_reason ?? (row.status === 'pending' && row.error ? row.error : null),
    checkpoint:
      row.last_checkpoint === null || row.last_checkpoint === undefined
        ? null
        : {
            name: row.last_checkpoint,
            status: row.last_checkpoint_status ?? null,
            at: toIso(row.last_checkpoint_at)
          },
    claimed_by: row.claimed_by ?? null,
    claimed_at: toIso(row.claimed_at),
    lease_expires_at: toIso(row.lease_expires_at),
    lease_expires_in_seconds: leaseSeconds,
    attempts: Number(row.attempts),
    progress: {
      percent: row.progress_percent === null ? null : Number(row.progress_percent),
      message: row.progress_message ?? null
    },
    result_summary: row.result_summary ?? null,
    result: row.result ?? null,
    artifacts: parseJson(row.artifacts, []),
    delivery: {
      kind: row.delivery_kind ?? 'text',
      policy: parseJson(row.delivery_policy, null),
      metadata: parseJson(row.delivery_metadata, null)
    },
    publication: parseJson(row.publication_json, null),
    verification: parseJson(row.verification_json, null),
    reconciliation: parseJson(row.reconciliation_json, null),
    execution_report: executionReport,
    execution_provenance: row.execution_provenance ?? null,
    execution_channel: row.execution_channel ?? null,
    external_actions: parseJson(row.external_actions_json, []),
    evidence: parseJson(row.evidence_json, []),
    late_result:
      row.late_submitted_at === null || row.late_submitted_at === undefined
        ? null
        : {
            summary: row.late_result_summary ?? null,
            result: row.late_result ?? null,
            artifacts: parseJson(row.late_artifacts, []),
            delivery_metadata: parseJson(row.late_delivery_metadata, null),
            publication: parseJson(row.late_publication_json, null),
            submitted_at: toIso(row.late_submitted_at),
            submitted_by: row.late_submitted_by ?? null,
            reason: row.late_reason ?? null
          },
    error: row.error ?? null,
    metadata: parseJson(row.metadata, {}),
    review: {
      status: row.review_status ?? 'none',
      reviewer: row.reviewer ?? null,
      comment: row.review_comment ?? null,
      checklist: parseJson(row.review_checklist, null),
      issues: parseJson(row.review_issues, []),
      evidence: parseJson(row.review_evidence, []),
      remediation: parseJson(row.review_remediation, []),
      quality: parseJson(row.review_quality, null),
      phase: row.review_phase ?? null,
      reviewed_at: toIso(row.reviewed_at)
    },
    fallback:
      !row.fallback_status || row.fallback_status === 'none'
        ? null
        : {
            status: row.fallback_status,
            id: row.fallback_id ?? null,
            reason: row.fallback_reason ?? null,
            attempts: parseJson(row.fallback_attempts, []),
            evidence: parseJson(row.fallback_evidence, []),
            authorized_at: toIso(row.fallback_authorized_at),
            authorized_by: row.fallback_authorized_by ?? null,
            result_summary: row.fallback_result_summary ?? null,
            result: row.fallback_result ?? null,
            artifacts: parseJson(row.fallback_artifacts, []),
            publication: parseJson(row.fallback_publication_json, null),
            completed_at: toIso(row.fallback_completed_at),
            completed_by: row.fallback_completed_by ?? null,
            completion_evidence: parseJson(row.fallback_completion_evidence, []),
            verification: parseJson(row.fallback_verification, null)
          },
    timestamps: {
      created_at: toIso(row.created_at),
      updated_at: toIso(row.updated_at),
      submitted_at: toIso(row.submitted_at),
      finished_at: toIso(row.finished_at),
      due_at: toIso(row.due_at)
    }
  };

  if (options.includeClaimToken) {
    task.claim_token = row.claim_token ?? null;
  }

  return task;
}

function briefTask(row) {
  const executionReport = parseJson(row.execution_json, null);
  return {
    id: row.id,
    parent_id: row.parent_id ?? null,
    title: row.title,
    status: row.status,
    priority: Number(row.priority),
    claimed_by: row.claimed_by ?? null,
    attempts: Number(row.attempts),
    progress_percent: row.progress_percent === null ? null : Number(row.progress_percent),
    delivery_kind: row.delivery_kind ?? 'text',
    risk: row.risk ?? 'write',
    phase: row.phase ?? 'single',
    publish_required: Boolean(row.publish_required),
    execution_reported: Boolean(executionReport?.reported),
    execution_provenance: row.execution_provenance ?? null,
    evidence_count: parseJson(row.evidence_json, []).length,
    external_action_count: parseJson(row.external_actions_json, []).length,
    blocked: Boolean(
      (row.blocked_reason &&
        ['claimed', 'running', 'pending'].includes(row.status)) ||
        (row.status === 'pending' && row.error)
    ),
    blocked_reason:
      row.blocked_reason ?? (row.status === 'pending' && row.error ? row.error : null),
    review_status: row.review_status ?? 'none',
    fallback_status: row.fallback_status ?? 'none',
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
    submitted_at: toIso(row.submitted_at),
    late_result_at: toIso(row.late_submitted_at),
    finished_at: toIso(row.finished_at)
  };
}

function eventRow(row) {
  return {
    id: Number(row.id),
    task_id: row.task_id,
    type: row.type,
    actor: row.actor ?? null,
    message: row.message ?? null,
    data: parseJson(row.data, null),
    at: toIso(row.created_at)
  };
}

function publicAutomationCreation(row) {
  if (!row) return null;
  return {
    id: row.id,
    user_id: row.user_id,
    pattern_key: row.pattern_key,
    status: row.status,
    request: parseJson(row.request_json, null),
    evidence: parseJson(row.evidence_json, null),
    items: parseJson(row.items_json, []),
    error: row.error ?? null,
    actor: row.actor ?? null,
    idempotency_key: row.idempotency_key ?? null,
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at)
  };
}

export class BridgeStore {
  constructor(dbPath) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);

    // busy_timeout must be set before any statement that may need a write lock,
    // because two MCP client processes can start at the same moment.
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = OFF;');

    // Enabling WAL takes an exclusive lock for a moment. Retry instead of
    // failing when the other process is doing the same thing.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        const mode = this.db.prepare('PRAGMA journal_mode = WAL').get();
        if (String(mode?.journal_mode ?? '').toLowerCase() === 'wal') break;
      } catch (error) {
        if (!isSqliteBusy(error)) throw error;
        sleepSync(150);
      }
    }

    this.migrate();
  }

  migrate() {
    const version = Number(this.db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
    if (version === SCHEMA_VERSION) return;
    this.db.exec(SCHEMA);

    // Version 2 adds late-result and cancelled-claim fields. CREATE TABLE IF NOT
    // EXISTS does not add columns to an existing v1 database, so add each one
    // explicitly and idempotently.
    const columns = new Set(
      this.db.prepare('PRAGMA table_info(tasks)').all().map((column) => column.name)
    );
    const additions = [
      ['cancelled_claim_token_hash', 'TEXT'],
      ['late_result_summary', 'TEXT'],
      ['late_result', 'TEXT'],
      ['late_artifacts', 'TEXT'],
      ['late_submitted_at', 'INTEGER'],
      ['late_submitted_by', 'TEXT'],
      ['late_reason', 'TEXT'],
      ['delivery_kind', "TEXT NOT NULL DEFAULT 'text'"],
      ['delivery_policy', 'TEXT'],
      ['delivery_metadata', 'TEXT'],
      ['late_delivery_metadata', 'TEXT'],
      ['review_issues', 'TEXT'],
      ['review_evidence', 'TEXT'],
      ['review_remediation', 'TEXT'],
      ['review_quality', 'TEXT'],
      ['fallback_status', "TEXT NOT NULL DEFAULT 'none'"],
      ['fallback_id', 'TEXT'],
      ['fallback_reason', 'TEXT'],
      ['fallback_attempts', 'TEXT'],
      ['fallback_evidence', 'TEXT'],
      ['fallback_authorized_at', 'INTEGER'],
      ['fallback_authorized_by', 'TEXT'],
      ['fallback_result_summary', 'TEXT'],
      ['fallback_result', 'TEXT'],
      ['fallback_artifacts', 'TEXT'],
      ['fallback_completed_at', 'INTEGER'],
      ['fallback_completed_by', 'TEXT'],
      ['fallback_completion_evidence', 'TEXT'],
      ['fallback_verification', 'TEXT'],
      ['risk', "TEXT NOT NULL DEFAULT 'write'"],
      ['phase', "TEXT NOT NULL DEFAULT 'single'"],
      ['publish_required', 'INTEGER NOT NULL DEFAULT 0'],
      ['approved_task_id', 'TEXT'],
      ['publication_json', 'TEXT'],
      ['late_publication_json', 'TEXT'],
      ['fallback_publication_json', 'TEXT'],
      ['verification_json', 'TEXT'],
      ['reconciliation_json', 'TEXT'],
      ['execution_json', 'TEXT'],
      ['execution_provenance', 'TEXT'],
      ['execution_channel', 'TEXT'],
      ['external_actions_json', 'TEXT'],
      ['evidence_json', 'TEXT'],
      ['review_phase', 'TEXT'],
      ['last_checkpoint', 'TEXT'],
      ['last_checkpoint_status', 'TEXT'],
      ['last_checkpoint_at', 'INTEGER'],
      ['blocked_reason', 'TEXT']
    ];
    for (const [name, type] of additions) {
      if (!columns.has(name)) {
        this.db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${type};`);
      }
    }

    this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
  }

  close() {
    try {
      this.db.close();
    } catch {
      // Already closed.
    }
  }

  transaction(fn) {
    try {
      this.db.exec('BEGIN IMMEDIATE;');
    } catch (error) {
      throw this.mapDbError(error);
    }
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failures.
      }
      throw this.mapDbError(error);
    }
  }

  mapDbError(error) {
    if (error instanceof BridgeError) return error;
    if (isSqliteBusy(error)) {
      return new BridgeError(
        'BRIDGE_BUSY',
        'The bridge database is busy. Retry the call in a moment.',
        { cause: String(error?.message ?? error) }
      );
    }
    return error;
  }

  appendEvent(taskId, type, actor, message, data = null) {
    this.db
      .prepare(
        'INSERT INTO events (task_id, type, actor, message, data, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(
        taskId,
        type,
        actor ?? null,
        message ?? null,
        data === null ? null : JSON.stringify(data),
        nowMs()
      );
  }

  getRaw(taskId) {
    return this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  }

  getTask(taskId, options = {}) {
    const row = this.getRaw(taskId);
    if (!row) return null;
    return publicTask(row, options);
  }

  getEvents(taskId, limit = 50) {
    return this.db
      .prepare('SELECT * FROM events WHERE task_id = ? ORDER BY id DESC LIMIT ?')
      .all(taskId, limit)
      .map(eventRow)
      .reverse();
  }

  findOpenReconciliation(productId) {
    if (productId === null || productId === undefined || productId === '') return null;
    const rows = this.db
      .prepare(
        `SELECT id, metadata, reconciliation_json FROM tasks
         WHERE reconciliation_json IS NOT NULL`
      )
      .all();
    for (const row of rows) {
      const reconciliation = parseJson(row.reconciliation_json, null);
      const metadata = parseJson(row.metadata, {});
      if (
        reconciliation?.required === true &&
        String(metadata?.product_id ?? '') === String(productId)
      ) {
        return { task_id: row.id, reconciliation };
      }
    }
    return null;
  }

  createTask(input) {
    const now = nowMs();
    const id = input.id ?? newTaskId();
    const idempotencyKey = input.idempotency_key ?? null;
    const priority = Number.isFinite(Number(input.priority)) ? Math.trunc(Number(input.priority)) : 50;

    return this.transaction(() => {
      if (idempotencyKey) {
        const existing = this.db
          .prepare('SELECT * FROM tasks WHERE idempotency_key = ?')
          .get(idempotencyKey);
        if (existing) {
          return { task: publicTask(existing), created: false, deduplicated: true };
        }
      }

      const phase = input.phase ?? 'single';
      let approvedTaskId = input.approved_task_id ?? null;
      let publishRequired = Boolean(input.publish_required);
      if (phase === 'publish') {
        if (!approvedTaskId) {
          fail('INVALID_ARGUMENT', 'phase=publish requires approved_task_id or parent_id');
        }
        const approved = this.getRaw(approvedTaskId);
        if (!approved) {
          fail('TASK_NOT_FOUND', `Approved draft task '${approvedTaskId}' does not exist`);
        }
        if (approved.status !== 'approved') {
          fail(
            'PUBLISH_PARENT_NOT_APPROVED',
            `Publish phase requires an approved draft task (status=${approved.status}).`,
            { approved_task_id: approved.id, status: approved.status }
          );
        }
        if ((approved.phase ?? 'single') !== 'draft') {
          fail(
            'PUBLISH_PARENT_NOT_APPROVED',
            `Publish phase requires a draft-phase parent (phase=${approved.phase ?? 'single'}).`,
            { approved_task_id: approved.id, phase: approved.phase ?? 'single' }
          );
        }
        approvedTaskId = approved.id;
        publishRequired = true;
      }
      if (phase === 'draft' && publishRequired) {
        fail('INVALID_ARGUMENT', 'phase=draft cannot set publish_required=true');
      }
      if ((input.risk ?? 'write') === 'read_only' && publishRequired) {
        fail('INVALID_ARGUMENT', 'read_only tasks cannot require publication');
      }
      if (phase === 'publish') {
        const productId = input.metadata?.product_id;
        const open = this.findOpenReconciliation(productId);
        if (open) {
          fail(
            'RECONCILIATION_REQUIRED',
            `Product '${productId}' has an open publication reconciliation; resolve it before retrying.`,
            {
              product_id: String(productId),
              reconciliation_task_id: open.task_id,
              reconciliation: open.reconciliation
            }
          );
        }
      }

      this.db
        .prepare(
          `INSERT INTO tasks (
             id, parent_id, title, instructions, acceptance_criteria, workspace, priority,
             status, attempts, metadata, idempotency_key, delivery_kind, delivery_policy,
             risk, phase, publish_required, approved_task_id,
             review_status, created_at, updated_at, due_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?, ?, ?, ?, 'none', ?, ?, ?)`
        )
        .run(
          id,
          nullable(input.parent_id),
          input.title,
          input.instructions,
          nullable(input.acceptance_criteria),
          nullable(input.workspace),
          priority,
          input.metadata === undefined ? null : JSON.stringify(input.metadata),
          idempotencyKey,
          input.delivery_kind ?? 'text',
          input.delivery_policy === undefined ? null : JSON.stringify(input.delivery_policy),
          input.risk ?? 'write',
          phase,
          publishRequired ? 1 : 0,
          nullable(approvedTaskId),
          now,
          now,
          nullable(input.due_at)
        );

      this.appendEvent(id, 'created', input.actor ?? 'orchestrator', 'Task submitted', {
        parent_id: input.parent_id ?? null,
        priority,
        delivery_kind: input.delivery_kind ?? 'text',
        risk: input.risk ?? 'write',
        phase,
        publish_required: publishRequired
      });

      return { task: publicTask(this.getRaw(id)), created: true, deduplicated: false };
    });
  }

  reclaimExpired(now = nowMs()) {
    const expired = this.db
      .prepare(
        `SELECT * FROM tasks
         WHERE status IN ('claimed', 'running')
           AND lease_expires_at IS NOT NULL
           AND lease_expires_at < ?`
      )
      .all(now);

    for (const row of expired) {
      this.db
        .prepare(
          `UPDATE tasks
           SET status = 'pending', claimed_by = NULL, claim_token = NULL,
               lease_expires_at = NULL, updated_at = ?
           WHERE id = ? AND status IN ('claimed', 'running')`
        )
        .run(now, row.id);
      this.appendEvent(row.id, 'lease_expired', 'bridge', 'Lease expired; task returned to the queue', {
        previous_worker: row.claimed_by,
        lease_expired_at: toIso(row.lease_expires_at),
        attempts: Number(row.attempts)
      });
    }

    return expired.length;
  }

  claimTask(input) {
    const worker = normalizeWorker(input.worker);
    const now = nowMs();
    const leaseSeconds = Math.min(
      MAX_LEASE_SECONDS,
      Math.max(MIN_LEASE_SECONDS, Math.trunc(input.lease_seconds ?? 1800))
    );
    const token = newClaimToken();

    return this.transaction(() => {
      const reclaimed = this.reclaimExpired(now);

      const active = this.db
        .prepare(
          `SELECT id, status, lease_expires_at FROM tasks
           WHERE claimed_by = ? AND status IN ('claimed', 'running')
             AND (? IS NULL OR id <> ?)
           ORDER BY updated_at DESC
           LIMIT 1`
        )
        .get(worker, input.task_id ?? null, input.task_id ?? null);
      if (active) {
        fail('WORKER_BUSY', `Worker '${worker}' already has active task '${active.id}'`, {
          task_id: active.id,
          status: active.status,
          lease_expires_at: toIso(active.lease_expires_at),
          hint: 'Finish the active task (or report an error) before claiming another one.'
        });
      }

      let row = null;
      if (input.task_id) {
        row = this.getRaw(input.task_id);
        if (!row) {
          fail('TASK_NOT_FOUND', `Task '${input.task_id}' does not exist`, {
            task_id: input.task_id
          });
        }
        if (row.status !== 'pending') {
          fail('TASK_NOT_AVAILABLE', `Task '${row.id}' is not available (status=${row.status})`, {
            task_id: row.id,
            status: row.status,
            claimed_by: row.claimed_by ?? null,
            lease_expires_at: toIso(row.lease_expires_at)
          });
        }
      } else {
        row = this.db
          .prepare(
            `SELECT * FROM tasks
             WHERE status = 'pending'
               AND COALESCE(last_checkpoint_status, '') <> 'blocked'
             ORDER BY priority DESC, created_at ASC
             LIMIT 1`
          )
          .get();
      }

      if (!row) {
        return { task: null, claim_token: null, reclaimed, message: 'No pending task.' };
      }

      const leaseExpiresAt = now + leaseSeconds * 1000;
      const updated = this.db
        .prepare(
          `UPDATE tasks
           SET status = 'claimed', claimed_by = ?, claim_token = ?, lease_expires_at = ?,
               claimed_at = ?, attempts = attempts + 1,
               execution_provenance = COALESCE(execution_provenance, 'worker'),
               execution_channel = COALESCE(execution_channel, 'bridge'),
               updated_at = ?
           WHERE id = ? AND status = 'pending'`
        )
        .run(worker, token, leaseExpiresAt, now, now, row.id);

      if (Number(updated.changes) !== 1) {
        fail('TASK_NOT_AVAILABLE', `Task '${row.id}' was claimed by another worker`, {
          task_id: row.id
        });
      }

      this.appendEvent(row.id, 'claimed', worker, `Claimed by ${worker}`, {
        lease_seconds: leaseSeconds,
        attempt: Number(row.attempts) + 1,
        claim_token_fingerprint: claimTokenFingerprint(token)
      });

      const taskRow = this.getRaw(row.id);
      return {
        task: publicTask(taskRow),
        claim_token: token,
        lease_expires_at: toIso(leaseExpiresAt),
        reclaimed,
        message: 'Task claimed. Store claim_token; every progress/result call must present it.'
      };
    });
  }

  assertClaim(row, claimToken) {
    if (!row) fail('TASK_NOT_FOUND', 'Task does not exist');
    if (!claimToken || typeof claimToken !== 'string') {
      fail('CLAIM_TOKEN_REQUIRED', 'claim_token is required for worker operations', {
        task_id: row.id
      });
    }
    if (!row.claim_token) {
      fail('TASK_NOT_ACTIVE', `Task '${row.id}' is not active (status=${row.status})`, {
        task_id: row.id,
        status: row.status,
        ...(row.status === 'cancelled' || row.status === 'failed'
          ? {
              hint:
                'Use accio_submit_late_result to record business evidence without reopening the task.'
            }
          : {})
      });
    }
    if (row.claim_token !== claimToken) {
      fail('INVALID_CLAIM_TOKEN', 'claim_token does not match the active claim', {
        task_id: row.id,
        status: row.status,
        claimed_by: row.claimed_by ?? null
      });
    }
    if (row.status !== 'claimed' && row.status !== 'running') {
      fail('TASK_NOT_ACTIVE', `Task '${row.id}' is not active (status=${row.status})`, {
        task_id: row.id,
        status: row.status
      });
    }
  }

  reportProgress(input) {
    const now = nowMs();
    const leaseSeconds = Math.min(
      MAX_LEASE_SECONDS,
      Math.max(MIN_LEASE_SECONDS, Math.trunc(input.lease_seconds ?? DEFAULT_LEASE_SECONDS))
    );

    return this.transaction(() => {
      const row = this.getRaw(input.task_id);
      this.assertClaim(row, input.claim_token);
      if (input.percent !== undefined && input.percent !== null) {
        if (!Number.isFinite(Number(input.percent))) {
          fail('INVALID_ARGUMENT', 'percent must be a number between 0 and 100');
        }
      }
      const percent =
        input.percent === undefined || input.percent === null
          ? row.progress_percent
          : Math.min(100, Math.max(0, Math.trunc(Number(input.percent))));

      const leaseExpiresAt = now + leaseSeconds * 1000;
      this.db
        .prepare(
          `UPDATE tasks
           SET status = 'running', progress_percent = ?, progress_message = ?,
               lease_expires_at = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(percent, nullable(input.message), leaseExpiresAt, now, row.id);

      this.appendEvent(row.id, 'progress', row.claimed_by, input.message ?? 'Progress reported', {
        percent,
        lease_seconds: leaseSeconds,
        lease_expires_at: toIso(leaseExpiresAt)
      });

      return {
        task_id: row.id,
        status: 'running',
        percent,
        lease_seconds: leaseSeconds,
        lease_expires_at: toIso(leaseExpiresAt)
      };
    });
  }

  submitResult(input) {
    const now = nowMs();

    return this.transaction(() => {
      const row = this.getRaw(input.task_id);
      this.assertClaim(row, input.claim_token);
      if (row.phase === 'draft' && input.publication) {
        fail(
          'PUBLICATION_NOT_ALLOWED_IN_DRAFT',
          'Draft phase must not submit publication evidence; publish in a separate publish task.',
          { task_id: row.id, phase: row.phase }
        );
      }
      if ((row.publish_required || row.phase === 'publish') && !input.publication) {
        fail('PUBLICATION_EVIDENCE_REQUIRED', 'Structured publication evidence is required', {
          task_id: row.id,
          phase: row.phase ?? 'single',
          publish_required: Boolean(row.publish_required)
        });
      }
      const leaseExpired =
        row.lease_expires_at !== null &&
        row.lease_expires_at !== undefined &&
        Number(row.lease_expires_at) < now;

      const artifacts = input.artifacts ?? [];
      const executionReport = composeExecutionReport({
        previous: parseJson(row.execution_json, null),
        items: input.execution_items ?? [],
        now,
        claimedAt: row.claimed_at,
        finalize: true
      });
      this.db
        .prepare(
          `UPDATE tasks
           SET status = 'submitted', review_status = 'pending', result_summary = ?,
               result = ?, artifacts = ?, delivery_metadata = ?, publication_json = ?,
               execution_json = ?, error = NULL, progress_percent = 100,
               execution_provenance = COALESCE(execution_provenance, 'worker'),
               execution_channel = COALESCE(execution_channel, 'bridge'),
               progress_message = ?, submitted_at = ?,
               updated_at = ?, claim_token = NULL, lease_expires_at = NULL
           WHERE id = ?`
        )
        .run(
          input.summary,
          input.result ?? input.summary,
          JSON.stringify(artifacts),
          input.delivery_metadata === undefined ? null : JSON.stringify(input.delivery_metadata),
          input.publication === undefined ? null : JSON.stringify(input.publication),
          JSON.stringify(executionReport),
          input.summary,
          now,
          now,
          row.id
        );

      this.appendEvent(row.id, 'submitted', row.claimed_by, input.summary, {
        artifacts: artifacts.length,
        delivery_kind: row.delivery_kind ?? 'text',
        publication: Boolean(input.publication),
        execution_items: executionReport.summary.total,
        execution_reported: executionReport.reported,
        lease_expired: leaseExpired
      });

      return {
        task: publicTask(this.getRaw(row.id)),
        lease_expired: leaseExpired,
        next: 'The orchestrator will fetch this result and run an independent review.'
      };
    });
  }

  reportExecution(input) {
    const now = nowMs();

    return this.transaction(() => {
      const row = this.getRaw(input.task_id);
      this.assertClaim(row, input.claim_token);
      const items = Array.isArray(input.items) ? input.items : [];
      if (items.length === 0) {
        fail('INVALID_ARGUMENT', 'items must contain at least one execution item');
      }
      if (items.length > MAX_EXECUTION_ITEMS_PER_CALL) {
        fail(
          'EXECUTION_REPORT_TOO_LARGE',
          `At most ${MAX_EXECUTION_ITEMS_PER_CALL} execution items are allowed per call`,
          { received: items.length, max: MAX_EXECUTION_ITEMS_PER_CALL }
        );
      }
      const previous = parseJson(row.execution_json, null);
      const report = composeExecutionReport({
        previous,
        items,
        now,
        claimedAt: row.claimed_at,
        finalize: false,
        maxItems: MAX_EXECUTION_ITEMS_PER_CALL
      });
      this.db
        .prepare('UPDATE tasks SET execution_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(report), now, row.id);

      this.appendEvent(
        row.id,
        'execution_reported',
        row.claimed_by,
        `${items.length} execution item(s) reported`,
        {
          accepted: items.length,
          total: report.summary.total,
          by_type: report.summary.by_type,
          by_status: report.summary.by_status,
          redactions: report.redactions - Number(previous?.redactions ?? 0)
        }
      );

      return {
        task_id: row.id,
        accepted: items.length,
        total_items: report.summary.total,
        summary: report.summary,
        redactions: report.redactions - Number(previous?.redactions ?? 0),
        finalized: false
      };
    });
  }

  reportError(input) {
    const now = nowMs();
    const retryable = Boolean(input.retryable);

    return this.transaction(() => {
      const row = this.getRaw(input.task_id);
      this.assertClaim(row, input.claim_token);

      if (retryable) {
        this.db
          .prepare(
            `UPDATE tasks
             SET status = 'pending', claimed_by = NULL, claim_token = NULL,
                 lease_expires_at = NULL, error = ?, progress_message = ?,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(input.error, `Retry scheduled: ${input.error}`, now, row.id);
        this.appendEvent(row.id, 'retry_scheduled', row.claimed_by, input.error, {
          retryable: true,
          attempts: Number(row.attempts)
        });
      } else {
        const executionReport = parseJson(row.execution_json, null)
          ? composeExecutionReport({
              previous: parseJson(row.execution_json, null),
              items: [],
              now,
              claimedAt: row.claimed_at,
              finalize: true
            })
          : null;
        this.db
          .prepare(
            `UPDATE tasks
             SET status = 'failed', error = ?, claim_token = NULL, lease_expires_at = NULL,
                 execution_json = COALESCE(?, execution_json), finished_at = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(
            input.error,
            executionReport === null ? null : JSON.stringify(executionReport),
            now,
            now,
            row.id
          );
        this.appendEvent(row.id, 'failed', row.claimed_by, input.error, {
          retryable: false,
          attempts: Number(row.attempts)
        });
      }

      return {
        task: publicTask(this.getRaw(row.id)),
        retryable,
        status: retryable ? 'pending' : 'failed'
      };
    });
  }

  cancelTask(input) {
    const now = nowMs();

    return this.transaction(() => {
      const row = this.getRaw(input.task_id);
      if (!row) fail('TASK_NOT_FOUND', `Task '${input.task_id}' does not exist`);

      if (TERMINAL_STATUSES.includes(row.status) || row.status === 'cancelled') {
        return { task: publicTask(row), changed: false, status: row.status };
      }

      const leaseExpiresAt =
        row.lease_expires_at === null || row.lease_expires_at === undefined
          ? null
          : Number(row.lease_expires_at);
      const leaseRemainingSeconds =
        leaseExpiresAt === null ? null : Math.max(0, Math.round((leaseExpiresAt - now) / 1000));
      const leaseValid = leaseExpiresAt !== null && leaseExpiresAt > now;
      const force = Boolean(input.force);

      if ((row.status === 'claimed' || row.status === 'running') && leaseValid && !force) {
        fail(
          'WORKER_STILL_ACTIVE',
          `Task '${row.id}' is still leased by '${row.claimed_by ?? 'unknown'}'`,
          {
            task_id: row.id,
            status: row.status,
            claimed_by: row.claimed_by ?? null,
            lease_expires_at: toIso(row.lease_expires_at),
            lease_remaining_seconds: leaseRemainingSeconds,
            last_progress_at: toIso(row.updated_at),
            attempts: Number(row.attempts),
            hint:
              'Wait for the lease to expire, or retry with force=true after confirming the worker is gone.'
          }
        );
      }

      const tokenHash = claimTokenHash(row.claim_token);
      this.db
        .prepare(
          `UPDATE tasks
           SET status = 'cancelled',
               cancelled_claim_token_hash = COALESCE(?, cancelled_claim_token_hash),
               claim_token = NULL, lease_expires_at = NULL,
               finished_at = ?, updated_at = ?, error = COALESCE(?, error)
           WHERE id = ?`
        )
        .run(tokenHash, now, now, nullable(input.reason), row.id);

      this.appendEvent(row.id, 'cancelled', input.actor ?? 'orchestrator', input.reason ?? 'Cancelled', {
        previous_status: row.status,
        previous_worker: row.claimed_by ?? null,
        previous_attempts: Number(row.attempts),
        lease_expires_at: toIso(row.lease_expires_at),
        lease_remaining_seconds: leaseRemainingSeconds,
        lease_expired: leaseExpiresAt !== null && leaseExpiresAt <= now,
        last_progress_at: toIso(row.updated_at),
        claim_token_fingerprint: claimTokenFingerprint(row.claim_token),
        forced: force
      });

      return {
        task: publicTask(this.getRaw(row.id)),
        changed: true,
        status: 'cancelled',
        forced: force
      };
    });
  }

  submitLateResult(input) {
    const now = nowMs();

    return this.transaction(() => {
      const row = this.getRaw(input.task_id);
      if (!row) fail('TASK_NOT_FOUND', `Task '${input.task_id}' does not exist`);

      if (row.status !== 'cancelled' && row.status !== 'failed') {
        fail(
          'LATE_RESULT_NOT_ALLOWED',
          `Late results are only accepted for cancelled or failed tasks (status=${row.status})`,
          { task_id: row.id, status: row.status }
        );
      }

      const summary = input.summary;
      const result = input.result ?? summary;
      const artifacts = input.artifacts ?? [];

      if (row.late_submitted_at !== null && row.late_submitted_at !== undefined) {
        const same =
          row.late_result_summary === summary &&
          (row.late_result ?? '') === result &&
          JSON.stringify(parseJson(row.late_artifacts, [])) === JSON.stringify(artifacts);
        if (same) {
          return { task: publicTask(row), late: true, idempotent: true };
        }
        fail(
          'LATE_RESULT_ALREADY_RECORDED',
          `A late result is already recorded for '${row.id}'`,
          {
            task_id: row.id,
            submitted_at: toIso(row.late_submitted_at),
            submitted_by: row.late_submitted_by ?? null,
            hint:
              'Create a follow-up task or an explicit reconciliation record instead of overwriting the late result.'
          }
        );
      }

      let submittedBy = input.actor ? String(input.actor).trim() : null;
      let tokenAuthenticated = false;
      if (input.claim_token) {
        const hash = claimTokenHash(input.claim_token);
        if (!row.cancelled_claim_token_hash || hash !== row.cancelled_claim_token_hash) {
          fail('INVALID_CLAIM_TOKEN', 'claim_token does not match the cancelled claim', {
            task_id: row.id,
            status: row.status,
            late: true
          });
        }
        tokenAuthenticated = true;
        submittedBy = submittedBy || row.claimed_by || 'worker';
      } else {
        if (!submittedBy || !input.reason || String(input.reason).trim() === '') {
          fail(
            'LATE_RESULT_AUTH_REQUIRED',
            'Provide the original claim_token, or actor + reason for manual reconciliation',
            { task_id: row.id }
          );
        }
      }

      this.db
        .prepare(
          `UPDATE tasks
           SET late_result_summary = ?, late_result = ?, late_artifacts = ?,
               late_delivery_metadata = ?, late_publication_json = ?,
               late_submitted_at = ?, late_submitted_by = ?,
               late_reason = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          summary,
          result,
          JSON.stringify(artifacts),
          input.delivery_metadata === undefined ? null : JSON.stringify(input.delivery_metadata),
          input.publication === undefined ? null : JSON.stringify(input.publication),
          now,
          submittedBy,
          input.reason ?? null,
          now,
          row.id
        );

      this.appendEvent(row.id, 'late_result', submittedBy, summary, {
        status: row.status,
        late: true,
        artifacts: artifacts.length,
        publication: Boolean(input.publication),
        token_authenticated: tokenAuthenticated,
        reason: input.reason ?? null
      });

      return { task: publicTask(this.getRaw(row.id)), late: true, idempotent: false };
    });
  }

  reviewTask(input) {
    const now = nowMs();

    return this.transaction(() => {
      const row = this.getRaw(input.task_id);
      if (!row) fail('TASK_NOT_FOUND', `Task '${input.task_id}' does not exist`);
      if (row.status !== 'submitted') {
        fail('REVIEW_NOT_ALLOWED', `Task '${row.id}' is not awaiting review (status=${row.status})`, {
          task_id: row.id,
          status: row.status
        });
      }

      const reviewer = String(input.reviewer).trim();
      const worker = String(row.claimed_by ?? '').trim();
      if (
        worker &&
        reviewer.toLowerCase() === worker.toLowerCase() &&
        process.env.ACCIO_BRIDGE_ALLOW_SELF_REVIEW !== '1'
      ) {
        fail(
          'SELF_REVIEW_FORBIDDEN',
          'The reviewer must be independent from the worker that produced the result.',
          { reviewer, worker }
        );
      }

      const verdict = input.verdict;
      if (verdict !== 'approved' && verdict !== 'rejected') {
        fail('INVALID_ARGUMENT', "verdict must be 'approved' or 'rejected'");
      }

      if (row.publish_required && !row.publication_json) {
        fail(
          'PUBLICATION_EVIDENCE_REQUIRED',
          'A publish task cannot be reviewed without structured publication evidence.',
          { task_id: row.id, phase: row.phase ?? 'single' }
        );
      }
      if (row.publish_required || row.phase === 'publish') {
        const externalActions = parseJson(row.external_actions_json, []);
        const metadata = parseJson(row.metadata, {});
        if (!row.execution_provenance) {
          fail(
            'PROVENANCE_REQUIRED',
            'A publish task must record who executed it before review.',
            { task_id: row.id }
          );
        }
        if (row.execution_provenance === 'external_cli' && externalActions.length === 0) {
          fail(
            'PROVENANCE_REQUIRED',
            'External CLI execution requires at least one recorded external action.',
            { task_id: row.id, provenance: row.execution_provenance }
          );
        }
        if (
          row.execution_provenance === 'opencode_fallback' &&
          !['authorized', 'completed'].includes(row.fallback_status ?? 'none')
        ) {
          fail(
            'PROVENANCE_REQUIRED',
            'OpenCode fallback execution requires an authorized fallback record.',
            { task_id: row.id, fallback_status: row.fallback_status ?? 'none' }
          );
        }
        if (
          metadata.require_evidence === true &&
          parseJson(row.evidence_json, []).length === 0
        ) {
          fail(
            'EVIDENCE_REQUIRED',
            'This publish task requires attached review evidence before approval.',
            { task_id: row.id }
          );
        }
      }
      const reviewPhase =
        input.review_phase ??
        (row.phase === 'draft'
          ? 'draft'
          : row.publish_required || row.phase === 'publish'
            ? 'post_publish'
            : 'final');
      const allowedPhases =
        row.phase === 'draft'
          ? ['draft', 'pre_publish']
          : row.publish_required || row.phase === 'publish'
            ? ['post_publish']
            : ['final', 'post_publish'];
      if (!allowedPhases.includes(reviewPhase)) {
        fail('INVALID_ARGUMENT', `review_phase must be one of ${allowedPhases.join(', ')}`, {
          task_id: row.id,
          phase: row.phase ?? 'single',
          review_phase: reviewPhase
        });
      }

      const issues = Array.isArray(input.issues) ? input.issues : [];
      const evidence = Array.isArray(input.evidence) ? input.evidence : [];
      const remediation = Array.isArray(input.remediation) ? input.remediation : [];
      const quality =
        input.quality && typeof input.quality === 'object' && !Array.isArray(input.quality)
          ? input.quality
          : null;

      if (verdict === 'rejected' && (issues.length === 0 || remediation.length === 0)) {
        fail(
          'REVIEW_REMEDIATION_REQUIRED',
          'A rejected review must include at least one issue and at least one executable remediation action.',
          { task_id: row.id, issues: issues.length, remediation: remediation.length }
        );
      }

      this.db
        .prepare(
          `UPDATE tasks
           SET status = ?, review_status = ?, reviewer = ?, review_comment = ?,
               review_checklist = ?, review_issues = ?, review_evidence = ?,
               review_remediation = ?, review_quality = ?, review_phase = ?,
               reviewed_at = ?, finished_at = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          verdict,
          verdict,
          reviewer,
          input.comment ?? null,
          input.checklist === undefined ? null : JSON.stringify(input.checklist),
          JSON.stringify(issues),
          JSON.stringify(evidence),
          JSON.stringify(remediation),
          quality === null ? null : JSON.stringify(quality),
          reviewPhase,
          now,
          now,
          now,
          row.id
        );

      this.appendEvent(row.id, verdict, reviewer, input.comment ?? `Review ${verdict}`, {
        reviewer,
        worker: row.claimed_by,
        checklist: input.checklist ?? null,
        issues,
        evidence,
        remediation,
        quality,
        review_phase: reviewPhase
      });

      return { task: publicTask(this.getRaw(row.id)), verdict };
    });
  }

  requestFallback(input) {
    const now = nowMs();

    return this.transaction(() => {
      const row = this.getRaw(input.task_id);
      if (!row) fail('TASK_NOT_FOUND', `Task '${input.task_id}' does not exist`);

      if (row.fallback_status && row.fallback_status !== 'none') {
        if (row.fallback_status === 'authorized') {
          return { task: publicTask(row), fallback: publicTask(row).fallback, idempotent: true };
        }
        fail('FALLBACK_ALREADY_REQUESTED', `Fallback for '${row.id}' is already ${row.fallback_status}`, {
          task_id: row.id,
          status: row.fallback_status
        });
      }

      if (row.status !== 'rejected' && row.status !== 'failed') {
        fail(
          'FALLBACK_NOT_ALLOWED',
          `Fallback is only allowed after a rejected or failed delivery (status=${row.status})`,
          { task_id: row.id, status: row.status }
        );
      }

      const reviewRemediation = parseJson(row.review_remediation, []);
      const attempts = Array.isArray(input.attempted_remediations)
        ? input.attempted_remediations
        : [];
      const evidence = Array.isArray(input.evidence) ? input.evidence : [];

      if (
        row.status === 'rejected' &&
        (row.review_status !== 'rejected' || reviewRemediation.length === 0)
      ) {
        fail(
          'FALLBACK_PRECONDITIONS_NOT_MET',
          'A rejected delivery must have a rejected review with executable remediation before fallback.',
          {
            task_id: row.id,
            review_status: row.review_status ?? 'none',
            review_remediation: reviewRemediation.length
          }
        );
      }
      if (attempts.length === 0) {
        fail(
          'FALLBACK_PRECONDITIONS_NOT_MET',
          'Fallback requires at least one documented remediation attempt by Accio.',
          { task_id: row.id, attempted_remediations: 0 }
        );
      }
      if (evidence.length === 0) {
        fail('FALLBACK_EVIDENCE_REQUIRED', 'Fallback requires evidence of the failed delivery.', {
          task_id: row.id
        });
      }

      const fallbackId = `fb_${row.id}_${now.toString(36)}`;
      const actor = input.actor ?? 'opencode';
      this.db
        .prepare(
          `UPDATE tasks
           SET fallback_status = 'authorized', fallback_id = ?, fallback_reason = ?,
               fallback_attempts = ?, fallback_evidence = ?, fallback_authorized_at = ?,
               fallback_authorized_by = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          fallbackId,
          input.reason ?? null,
          JSON.stringify(attempts),
          JSON.stringify(evidence),
          now,
          actor,
          now,
          row.id
        );

      this.appendEvent(row.id, 'fallback_authorized', actor, input.reason ?? 'Fallback authorized', {
        fallback_id: fallbackId,
        attempted_remediations: attempts.length,
        evidence: evidence.length,
        review_remediation: reviewRemediation.length
      });

      const task = publicTask(this.getRaw(row.id));
      return { task, fallback: task.fallback, idempotent: false };
    });
  }

  recordFallbackResult(input) {
    const now = nowMs();

    return this.transaction(() => {
      const row = this.getRaw(input.task_id);
      if (!row) fail('TASK_NOT_FOUND', `Task '${input.task_id}' does not exist`);

      if (row.fallback_status === 'completed') {
        const same =
          row.fallback_result_summary === input.summary &&
          (row.fallback_result ?? '') === (input.result ?? input.summary) &&
          JSON.stringify(parseJson(row.fallback_artifacts, [])) ===
            JSON.stringify(input.artifacts ?? []);
        if (same) {
          return { task: publicTask(row), fallback: publicTask(row).fallback, idempotent: true };
        }
        fail('FALLBACK_ALREADY_COMPLETED', `Fallback for '${row.id}' is already completed`, {
          task_id: row.id,
          fallback_id: row.fallback_id ?? null
        });
      }

      if (row.fallback_status !== 'authorized') {
        fail('FALLBACK_NOT_AUTHORIZED', `Fallback for '${row.id}' has not been authorized`, {
          task_id: row.id,
          status: row.fallback_status ?? 'none'
        });
      }
      if (!input.fallback_id || input.fallback_id !== row.fallback_id) {
        fail('FALLBACK_NOT_AUTHORIZED', 'fallback_id does not match the authorized fallback', {
          task_id: row.id,
          expected: row.fallback_id ?? null
        });
      }

      const artifacts = input.artifacts ?? [];
      const actor = input.actor ?? 'opencode';
      this.db
        .prepare(
          `UPDATE tasks
           SET fallback_status = 'completed', fallback_result_summary = ?, fallback_result = ?,
               fallback_artifacts = ?, fallback_completion_evidence = ?,
               fallback_publication_json = ?,
               execution_provenance = 'opencode_fallback',
               execution_channel = 'bridge',
               fallback_completed_at = ?, fallback_completed_by = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          input.summary,
          input.result ?? input.summary,
          JSON.stringify(artifacts),
          JSON.stringify(Array.isArray(input.evidence) ? input.evidence : []),
          input.publication === undefined ? null : JSON.stringify(input.publication),
          now,
          actor,
          now,
          row.id
        );

      this.appendEvent(
        row.id,
        'fallback_completed',
        actor,
        input.summary,
        {
          fallback_id: row.fallback_id,
          handed_back_to: 'accio',
          artifacts: artifacts.length,
          evidence: Array.isArray(input.evidence) ? input.evidence.length : 0
        }
      );

      const task = publicTask(this.getRaw(row.id));
      return { task, fallback: task.fallback, idempotent: false };
    });
  }

  getAutomationCreation(userId, patternKey) {
    const row = this.db
      .prepare('SELECT * FROM automation_creations WHERE user_id = ? AND pattern_key = ?')
      .get(String(userId), String(patternKey));
    return publicAutomationCreation(row);
  }

  listAutomationCreations(input = {}) {
    const limit = Math.min(200, Math.max(1, Math.trunc(input.limit ?? 20)));
    const offset = Math.max(0, Math.trunc(input.offset ?? 0));
    const clauses = [];
    const params = [];
    if (input.user_id) {
      clauses.push('user_id = ?');
      params.push(String(input.user_id));
    }
    if (input.pattern_key) {
      clauses.push('pattern_key = ?');
      params.push(String(input.pattern_key));
    }
    if (input.status) {
      clauses.push('status = ?');
      params.push(String(input.status));
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const total = Number(
      this.db.prepare(`SELECT COUNT(*) AS c FROM automation_creations ${where}`).get(...params)?.c ?? 0
    );
    const rows = this.db
      .prepare(
        `SELECT * FROM automation_creations ${where}
         ORDER BY created_at DESC LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset);
    return {
      total,
      count: rows.length,
      limit,
      offset,
      creations: rows.map(publicAutomationCreation)
    };
  }

  createAutomationCreation(input) {
    const now = nowMs();
    return this.transaction(() => {
      const existing = this.db
        .prepare('SELECT * FROM automation_creations WHERE user_id = ? AND pattern_key = ?')
        .get(String(input.user_id), String(input.pattern_key));
      if (existing) {
        return { record: publicAutomationCreation(existing), created: false };
      }
      const id = input.id ?? `auto_${randomUUID()}`;
      this.db
        .prepare(
          `INSERT OR IGNORE INTO automation_creations (
             id, user_id, pattern_key, status, request_json, evidence_json,
             items_json, error, actor, idempotency_key, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          String(input.user_id),
          String(input.pattern_key),
          input.status ?? 'pending',
          JSON.stringify(input.request ?? null),
          JSON.stringify(input.evidence ?? null),
          JSON.stringify(input.items ?? []),
          input.error ?? null,
          input.actor ?? 'opencode',
          input.idempotency_key ?? null,
          now,
          now
        );
      const row = this.db
        .prepare('SELECT * FROM automation_creations WHERE user_id = ? AND pattern_key = ?')
        .get(String(input.user_id), String(input.pattern_key));
      return { record: publicAutomationCreation(row), created: row?.id === id };
    });
  }

  updateAutomationCreation(id, patch = {}) {
    const now = nowMs();
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM automation_creations WHERE id = ?').get(id);
      if (!row) fail('AUTOMATION_NOT_FOUND', `Automation creation '${id}' does not exist`);
      this.db
        .prepare(
          `UPDATE automation_creations
           SET status = ?, items_json = ?, error = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          patch.status ?? row.status,
          JSON.stringify(patch.items ?? parseJson(row.items_json, [])),
          patch.error === undefined ? row.error : patch.error,
          now,
          id
        );
      return publicAutomationCreation(
        this.db.prepare('SELECT * FROM automation_creations WHERE id = ?').get(id)
      );
    });
  }

  reviewFailure(input) {
    const now = nowMs();

    return this.transaction(() => {
      const row = this.getRaw(input.task_id);
      if (!row) fail('TASK_NOT_FOUND', `Task '${input.task_id}' does not exist`);
      const allowed =
        row.status === 'failed' ||
        row.status === 'cancelled' ||
        (row.status === 'pending' && row.error && Number(row.attempts) > 0);
      if (!allowed) {
        fail(
          'REVIEW_FAILURE_NOT_ALLOWED',
          `Failure review requires failed/cancelled or blocked-pending status (status=${row.status}).`,
          { task_id: row.id, status: row.status }
        );
      }

      const reviewer = String(input.reviewer).trim();
      const worker = String(row.claimed_by ?? '').trim();
      if (
        worker &&
        reviewer.toLowerCase() === worker.toLowerCase() &&
        process.env.ACCIO_BRIDGE_ALLOW_SELF_REVIEW !== '1'
      ) {
        fail('SELF_REVIEW_FORBIDDEN', 'The reviewer must differ from the worker.', {
          reviewer,
          worker
        });
      }

      const issues = Array.isArray(input.issues) ? input.issues : [];
      const evidence = Array.isArray(input.evidence) ? input.evidence : [];
      const remediation = Array.isArray(input.remediation) ? input.remediation : [];
      const quality =
        input.quality && typeof input.quality === 'object' && !Array.isArray(input.quality)
          ? input.quality
          : null;
      if (issues.length === 0 || remediation.length === 0) {
        fail(
          'REVIEW_REMEDIATION_REQUIRED',
          'A failure review must include at least one issue and one executable remediation action.',
          { task_id: row.id, issues: issues.length, remediation: remediation.length }
        );
      }

      this.db
        .prepare(
          `UPDATE tasks
           SET review_status = 'rejected', reviewer = ?, review_comment = ?,
               review_checklist = ?, review_issues = ?, review_evidence = ?,
               review_remediation = ?, review_quality = ?, review_phase = 'failure',
               reviewed_at = ?, updated_at = ?,
               blocked_reason = COALESCE(blocked_reason, ?)
           WHERE id = ?`
        )
        .run(
          reviewer,
          input.comment ?? null,
          input.checklist === undefined ? null : JSON.stringify(input.checklist),
          JSON.stringify(issues),
          JSON.stringify(evidence),
          JSON.stringify(remediation),
          quality === null ? null : JSON.stringify(quality),
          now,
          now,
          row.error ?? null,
          row.id
        );

      this.appendEvent(row.id, 'failure_review', reviewer, input.comment ?? 'Failure reviewed', {
        reviewer,
        worker: row.claimed_by ?? null,
        task_status: row.status,
        issues,
        evidence,
        remediation,
        quality,
        review_phase: 'failure'
      });

      return { task: publicTask(this.getRaw(row.id)), verdict: 'rejected' };
    });
  }

  verifyPublication(input) {
    const now = nowMs();

    return this.transaction(() => {
      const row = this.getRaw(input.task_id);
      if (!row) fail('TASK_NOT_FOUND', `Task '${input.task_id}' does not exist`);
      if (!row.publish_required && row.phase !== 'publish') {
        fail('VERIFICATION_NOT_ALLOWED', 'Task is not a publish task', {
          task_id: row.id,
          phase: row.phase ?? 'single'
        });
      }
      if (row.status !== 'approved' && row.status !== 'rejected') {
        fail('VERIFICATION_NOT_ALLOWED', 'Publication verification requires an approved/rejected task', {
          task_id: row.id,
          status: row.status
        });
      }
      if (!row.publication_json) {
        fail('PUBLICATION_EVIDENCE_REQUIRED', 'No publication evidence is recorded', {
          task_id: row.id
        });
      }
      const readback =
        input.readback && typeof input.readback === 'object' && !Array.isArray(input.readback)
          ? input.readback
          : null;
      if (!readback) fail('INVALID_ARGUMENT', 'readback must be an object');
      const verdict = input.verdict;
      if (verdict !== 'verified' && verdict !== 'rejected') {
        fail('INVALID_ARGUMENT', "verdict must be 'verified' or 'rejected'");
      }
      const evidence = Array.isArray(input.evidence) ? input.evidence : [];

      const existing = parseJson(row.verification_json, null);
      if (existing) {
        const same =
          existing.status === verdict &&
          existing.reviewer === (input.reviewer ?? 'opencode') &&
          JSON.stringify(existing.readback) === JSON.stringify(readback) &&
          JSON.stringify(existing.evidence) === JSON.stringify(evidence);
        if (same) return { task: publicTask(row), verification: existing, idempotent: true };
        fail('VERIFICATION_ALREADY_RECORDED', 'A different publication verification exists', {
          task_id: row.id,
          status: existing.status ?? null,
          verified_at: existing.verified_at ?? null
        });
      }

      const reviewer = String(input.reviewer ?? 'opencode').trim();
      const verification = {
        status: verdict,
        reviewer,
        comment: input.comment ?? null,
        evidence,
        readback,
        verified_at: toIso(now)
      };
      const reconciliation =
        verdict === 'rejected'
          ? {
              required: true,
              reason: input.comment ?? 'Publication verification rejected',
              created_at: toIso(now),
              reviewer
            }
          : null;
      this.db
        .prepare(
          `UPDATE tasks
           SET verification_json = ?, reconciliation_json = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          JSON.stringify(verification),
          reconciliation === null ? null : JSON.stringify(reconciliation),
          now,
          row.id
        );

      this.appendEvent(
        row.id,
        verdict === 'verified' ? 'publication_verified' : 'publication_verification_rejected',
        reviewer,
        input.comment ?? `Publication ${verdict}`,
        { verification, reconciliation }
      );

      return {
        task: publicTask(this.getRaw(row.id)),
        verification,
        reconciliation,
        idempotent: false
      };
    });
  }

  reportCheckpoint(input) {
    const now = nowMs();

    return this.transaction(() => {
      const row = this.getRaw(input.task_id);
      this.assertClaim(row, input.claim_token);
      const checkpoint = String(input.checkpoint).trim();
      if (!checkpoint) fail('INVALID_ARGUMENT', 'checkpoint is required');
      const status = input.status ?? 'passed';
      if (status !== 'passed' && status !== 'blocked') {
        fail('INVALID_ARGUMENT', "status must be 'passed' or 'blocked'");
      }
      const message = input.message ?? `Checkpoint ${checkpoint} ${status}`;
      this.db
        .prepare(
          `UPDATE tasks
           SET last_checkpoint = ?, last_checkpoint_status = ?, last_checkpoint_at = ?,
               blocked_reason = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          checkpoint,
          status,
          now,
          status === 'blocked' ? message : null,
          now,
          row.id
        );

      this.appendEvent(row.id, 'checkpoint', row.claimed_by, message, {
        checkpoint,
        status,
        evidence: Array.isArray(input.evidence) ? input.evidence : [],
        details: input.details ?? null
      });

      return {
        task_id: row.id,
        checkpoint,
        status,
        blocked: status === 'blocked',
        at: toIso(now)
      };
    });
  }

  recordExternalAction(input) {
    const now = nowMs();

    return this.transaction(() => {
      const row = this.getRaw(input.task_id);
      if (!row) fail('TASK_NOT_FOUND', `Task '${input.task_id}' does not exist`);

      const actor = String(input.actor ?? '').trim();
      const tool = String(input.tool ?? '').trim();
      const summary = String(input.summary ?? '').trim();
      const channel = String(input.channel ?? 'other').trim().toLowerCase();
      if (!actor) fail('INVALID_ARGUMENT', 'actor is required');
      if (!tool) fail('INVALID_ARGUMENT', 'tool is required');
      if (!summary) fail('INVALID_ARGUMENT', 'summary is required');
      if (!['bridge', 'cli', 'cdp', 'ui', 'mcp', 'other'].includes(channel)) {
        fail('INVALID_ARGUMENT', 'channel must be bridge, cli, cdp, ui, mcp or other');
      }

      const actions = parseJson(row.external_actions_json, []);
      const action = {
        id: `ext_${randomUUID().slice(0, 8)}`,
        actor,
        channel,
        tool,
        summary,
        fallback_id: input.fallback_id ?? null,
        started_at: input.started_at ?? null,
        finished_at: input.finished_at ?? null,
        evidence: normalizeEvidenceItems(input.evidence ?? []),
        details: input.details ?? null,
        recorded_at: toIso(now)
      };
      actions.push(action);
      if (actions.length > 100) actions.splice(0, actions.length - 100);

      const provenance = action.fallback_id ? 'opencode_fallback' : 'external_cli';
      this.db
        .prepare(
          `UPDATE tasks
           SET external_actions_json = ?, execution_provenance = ?,
               execution_channel = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(JSON.stringify(actions), provenance, channel, now, row.id);

      this.appendEvent(row.id, 'external_action', actor, summary, {
        action_id: action.id,
        channel,
        tool,
        fallback_id: action.fallback_id,
        provenance
      });

      return { task: publicTask(this.getRaw(row.id)), action };
    });
  }

  attachEvidence(input) {
    const now = nowMs();

    return this.transaction(() => {
      const row = this.getRaw(input.task_id);
      if (!row) fail('TASK_NOT_FOUND', `Task '${input.task_id}' does not exist`);

      const actor = String(input.actor ?? 'opencode').trim() || 'opencode';
      const items = normalizeEvidenceItems(input.evidence);
      if (items.length === 0) {
        fail('INVALID_ARGUMENT', 'evidence must contain at least one item');
      }
      const evidence = parseJson(row.evidence_json, []);
      evidence.push(
        ...items.map((item) => ({
          ...item,
          actor,
          kind: input.kind ?? item.kind ?? 'other',
          summary: input.summary ?? item.summary ?? null,
          attached_at: toIso(now)
        }))
      );
      if (evidence.length > 200) evidence.splice(0, evidence.length - 200);

      this.db
        .prepare('UPDATE tasks SET evidence_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(evidence), now, row.id);

      this.appendEvent(row.id, 'evidence_attached', actor, input.summary ?? 'Evidence attached', {
        count: items.length,
        total: evidence.length,
        kind: input.kind ?? null
      });

      return { task: publicTask(this.getRaw(row.id)), attached: items.length };
    });
  }

  listTasks(input = {}) {
    const limit = Math.min(200, Math.max(1, Math.trunc(input.limit ?? 20)));
    const offset = Math.max(0, Math.trunc(input.offset ?? 0));
    const clauses = [];
    const params = [];

    if (input.status) {
      const statuses = Array.isArray(input.status) ? input.status : [input.status];
      const invalid = statuses.filter((status) => !STATUSES.includes(status));
      if (invalid.length) {
        fail('INVALID_ARGUMENT', `Unknown status: ${invalid.join(', ')}`, { allowed: STATUSES });
      }
      clauses.push(`status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }
    if (input.worker) {
      clauses.push('claimed_by = ?');
      params.push(String(input.worker).trim());
    }
    if (input.parent_id) {
      clauses.push('parent_id = ?');
      params.push(input.parent_id);
    }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const total = Number(
      this.db.prepare(`SELECT COUNT(*) AS c FROM tasks ${where}`).get(...params)?.c ?? 0
    );
    const rows = this.db
      .prepare(
        `SELECT * FROM tasks ${where}
         ORDER BY created_at DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset);

    return {
      total,
      count: rows.length,
      limit,
      offset,
      tasks: rows.map(briefTask)
    };
  }

  summary() {
    const now = nowMs();
    const counts = Object.fromEntries(STATUSES.map((status) => [status, 0]));
    for (const row of this.db.prepare('SELECT status, COUNT(*) AS c FROM tasks GROUP BY status').all()) {
      counts[row.status] = Number(row.c);
    }

    const workers = this.db
      .prepare(
        `SELECT claimed_by AS worker, COUNT(*) AS active
         FROM tasks
         WHERE status IN ('claimed', 'running') AND claimed_by IS NOT NULL
         GROUP BY claimed_by
         ORDER BY active DESC`
      )
      .all()
      .map((row) => ({ worker: row.worker, active: Number(row.active) }));

    const pendingPreview = this.db
      .prepare(
        `SELECT * FROM tasks WHERE status = 'pending'
         ORDER BY priority DESC, created_at ASC LIMIT 10`
      )
      .all()
      .map(briefTask);

    const awaitingReview = this.db
      .prepare(
        `SELECT * FROM tasks WHERE status = 'submitted'
         ORDER BY submitted_at ASC LIMIT 10`
      )
      .all()
      .map(briefTask);

    const oldest = this.db
      .prepare(`SELECT MIN(created_at) AS oldest FROM tasks WHERE status = 'pending'`)
      .get()?.oldest;
    const lateResults = Number(
      this.db
        .prepare('SELECT COUNT(*) AS c FROM tasks WHERE late_submitted_at IS NOT NULL')
        .get()?.c ?? 0
    );
    const fallbacks = {
      authorized: Number(
        this.db
          .prepare("SELECT COUNT(*) AS c FROM tasks WHERE fallback_status = 'authorized'")
          .get()?.c ?? 0
      ),
      completed: Number(
        this.db
          .prepare("SELECT COUNT(*) AS c FROM tasks WHERE fallback_status = 'completed'")
          .get()?.c ?? 0
      )
    };
    const automations = { total: 0, created: 0, partial: 0, failed: 0, pending: 0 };
    for (const row of this.db
      .prepare('SELECT status, COUNT(*) AS c FROM automation_creations GROUP BY status')
      .all()) {
      automations[row.status] = Number(row.c);
      automations.total += Number(row.c);
    }
    const blocked = Number(
      this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM tasks
           WHERE status IN ('pending','claimed','running')
             AND (blocked_reason IS NOT NULL OR
                  (status = 'pending' AND error IS NOT NULL))`
        )
        .get()?.c ?? 0
    );
    const executionReports = {
      reported: 0,
      missing: 0,
      items: 0,
      by_type: summarizeExecutionItems([]).by_type,
      by_status: summarizeExecutionItems([]).by_status
    };
    const doneStatuses = new Set(['submitted', 'approved', 'rejected', 'failed', 'cancelled']);
    for (const row of this.db.prepare('SELECT status, execution_json FROM tasks').all()) {
      const report = parseJson(row.execution_json, null);
      if (report?.reported) {
        executionReports.reported += 1;
        const summary =
          report.summary && typeof report.summary === 'object'
            ? report.summary
            : summarizeExecutionItems(Array.isArray(report.items) ? report.items : []);
        executionReports.items += Number(summary.total ?? 0);
        for (const [type, value] of Object.entries(summary.by_type ?? {})) {
          executionReports.by_type[type] =
            Number(executionReports.by_type[type] ?? 0) + Number(value);
        }
        for (const [status, value] of Object.entries(summary.by_status ?? {})) {
          executionReports.by_status[status] =
            Number(executionReports.by_status[status] ?? 0) + Number(value);
        }
      } else if (doneStatuses.has(row.status)) {
        executionReports.missing += 1;
      }
    }

    return {
      db_path: this.dbPath,
      counts,
      total_tasks: Object.values(counts).reduce((sum, value) => sum + value, 0),
      late_results: lateResults,
      fallbacks,
      automations,
      blocked,
      execution_reports: executionReports,
      active_workers: workers,
      pending_preview: pendingPreview,
      awaiting_review: awaitingReview,
      oldest_pending_age_seconds:
        oldest === null || oldest === undefined ? null : Math.round((now - Number(oldest)) / 1000),
      checked_at: toIso(now)
    };
  }

  counts() {
    const counts = Object.fromEntries(STATUSES.map((status) => [status, 0]));
    for (const row of this.db.prepare('SELECT status, COUNT(*) AS c FROM tasks GROUP BY status').all()) {
      counts[row.status] = Number(row.c);
    }
    return counts;
  }
}
