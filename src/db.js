import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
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

const SCHEMA_VERSION = 1;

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
  review_status       TEXT NOT NULL DEFAULT 'none',
  reviewer            TEXT,
  review_comment      TEXT,
  review_checklist    TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  claimed_at          INTEGER,
  submitted_at        INTEGER,
  reviewed_at         INTEGER,
  finished_at         INTEGER,
  due_at              INTEGER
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

  const task = {
    id: row.id,
    parent_id: row.parent_id ?? null,
    title: row.title,
    instructions: row.instructions,
    acceptance_criteria: row.acceptance_criteria ?? null,
    workspace: row.workspace ?? null,
    priority: Number(row.priority),
    status: row.status,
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
    error: row.error ?? null,
    metadata: parseJson(row.metadata, {}),
    review: {
      status: row.review_status ?? 'none',
      reviewer: row.reviewer ?? null,
      comment: row.review_comment ?? null,
      checklist: parseJson(row.review_checklist, null),
      reviewed_at: toIso(row.reviewed_at)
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
  return {
    id: row.id,
    parent_id: row.parent_id ?? null,
    title: row.title,
    status: row.status,
    priority: Number(row.priority),
    claimed_by: row.claimed_by ?? null,
    attempts: Number(row.attempts),
    progress_percent: row.progress_percent === null ? null : Number(row.progress_percent),
    review_status: row.review_status ?? 'none',
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
    submitted_at: toIso(row.submitted_at),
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

      this.db
        .prepare(
          `INSERT INTO tasks (
             id, parent_id, title, instructions, acceptance_criteria, workspace, priority,
             status, attempts, metadata, idempotency_key, review_status,
             created_at, updated_at, due_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, 'none', ?, ?, ?)`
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
          now,
          now,
          nullable(input.due_at)
        );

      this.appendEvent(id, 'created', input.actor ?? 'orchestrator', 'Task submitted', {
        parent_id: input.parent_id ?? null,
        priority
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
               claimed_at = ?, attempts = attempts + 1, updated_at = ?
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
        attempt: Number(row.attempts) + 1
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
        status: row.status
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
      Math.max(MIN_LEASE_SECONDS, Math.trunc(input.lease_seconds ?? 900))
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
        lease_expires_at: toIso(leaseExpiresAt)
      });

      return {
        task_id: row.id,
        status: 'running',
        percent,
        lease_expires_at: toIso(leaseExpiresAt)
      };
    });
  }

  submitResult(input) {
    const now = nowMs();

    return this.transaction(() => {
      const row = this.getRaw(input.task_id);
      this.assertClaim(row, input.claim_token);
      const leaseExpired =
        row.lease_expires_at !== null &&
        row.lease_expires_at !== undefined &&
        Number(row.lease_expires_at) < now;

      const artifacts = input.artifacts ?? [];
      this.db
        .prepare(
          `UPDATE tasks
           SET status = 'submitted', review_status = 'pending', result_summary = ?,
               result = ?, artifacts = ?, error = NULL, progress_percent = 100,
               progress_message = ?, submitted_at = ?, updated_at = ?,
               claim_token = NULL, lease_expires_at = NULL
           WHERE id = ?`
        )
        .run(
          input.summary,
          input.result ?? input.summary,
          JSON.stringify(artifacts),
          input.summary,
          now,
          now,
          row.id
        );

      this.appendEvent(row.id, 'submitted', row.claimed_by, input.summary, {
        artifacts: artifacts.length,
        lease_expired: leaseExpired
      });

      return {
        task: publicTask(this.getRaw(row.id)),
        lease_expired: leaseExpired,
        next: 'The orchestrator will fetch this result and run an independent review.'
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
        this.db
          .prepare(
            `UPDATE tasks
             SET status = 'failed', error = ?, claim_token = NULL, lease_expires_at = NULL,
                 finished_at = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(input.error, now, now, row.id);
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

      this.db
        .prepare(
          `UPDATE tasks
           SET status = 'cancelled', claim_token = NULL, lease_expires_at = NULL,
               finished_at = ?, updated_at = ?, error = COALESCE(?, error)
           WHERE id = ?`
        )
        .run(now, now, nullable(input.reason), row.id);

      this.appendEvent(row.id, 'cancelled', input.actor ?? 'orchestrator', input.reason ?? 'Cancelled', {
        previous_status: row.status,
        previous_worker: row.claimed_by ?? null
      });

      return { task: publicTask(this.getRaw(row.id)), changed: true, status: 'cancelled' };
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

      this.db
        .prepare(
          `UPDATE tasks
           SET status = ?, review_status = ?, reviewer = ?, review_comment = ?,
               review_checklist = ?, reviewed_at = ?, finished_at = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          verdict,
          verdict,
          reviewer,
          input.comment ?? null,
          input.checklist === undefined ? null : JSON.stringify(input.checklist),
          now,
          now,
          now,
          row.id
        );

      this.appendEvent(row.id, verdict, reviewer, input.comment ?? `Review ${verdict}`, {
        reviewer,
        worker: row.claimed_by,
        checklist: input.checklist ?? null
      });

      return { task: publicTask(this.getRaw(row.id)), verdict };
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

    return {
      db_path: this.dbPath,
      counts,
      total_tasks: Object.values(counts).reduce((sum, value) => sum + value, 0),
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
