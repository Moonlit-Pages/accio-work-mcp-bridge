# Architecture

## Goals

1. Let two independent agent processes on one machine exchange work without a shared chat context.
2. Survive process restarts, crashes and overlapping runs.
3. Make the hand-off auditable: who claimed, what changed, who reviewed.
4. Stay dependency-free and local: no service to deploy, no port to expose.

Non-goals: distributed execution across machines, multi-tenant authentication, or replacing a general workflow engine.

## Process model

`src/server.js` is a standard MCP stdio server. Every MCP client — OpenCode, Accio Work, a test, or a script — launches its own OS process. The processes never talk to each other directly.

```
OpenCode  ──stdio──▶  server.js (pid A)  ──┐
                                           ├──▶  ~/.accio-work-bridge/bridge.db
Accio     ──stdio──▶  server.js (pid B)  ──┘
```

Consequences:

- No daemon lifecycle to manage. Clients own their server process.
- No port, no localhost token, no firewall rule.
- Coordination must be entirely in SQLite. There is no in-memory shared state.
- Running twenty clients means twenty small Node processes, which is acceptable for a desktop tool.

The database path is resolved from `ACCIO_BRIDGE_DB` or `ACCIO_BRIDGE_HOME`. Both clients must resolve the same path. `accio_health` returns the absolute path so a mismatch is easy to detect.

## Storage

SQLite in WAL mode. Key settings:

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
```

`busy_timeout` is set before WAL is enabled because simultaneous process start can contend for the brief exclusive lock required by `PRAGMA journal_mode = WAL`. The constructor retries that pragma instead of failing.

Two tables:

- `tasks` — one row per task, including claim state, result and review.
- `events` — append-only audit trail. Every transition appends an event in the same transaction as the state change.

JSON-valued columns (`metadata`, `artifacts`, `review_checklist`, event `data`) are stored as TEXT and parsed on read. Unknown or malformed JSON degrades to `{}` / `[]` / `null` rather than breaking queries.

Timestamps are Unix epoch milliseconds in SQLite and ISO-8601 strings in MCP responses.

## Concurrency and claiming

SQLite serializes writers. That is enough for a desktop queue if write transactions are short.

The claim algorithm:

```
BEGIN IMMEDIATE
  for each claimed/running row with lease_expires_at < now:
      status = pending
      clear claim_token / claimed_by / lease
      append lease_expired event

  if task_id given:
      row = select by id
      require status = pending
  else:
      row = select one row where status = pending
            order by priority desc, created_at asc

  if no row:
      COMMIT; return task=null

  token = random 24 bytes
  UPDATE ... SET status='claimed', claimed_by=?, claim_token=?,
                 lease_expires_at=?, attempts=attempts+1
  WHERE id=? AND status='pending'

  if changes != 1: rollback / TASK_NOT_AVAILABLE
  append claimed event
COMMIT
```

`BEGIN IMMEDIATE` takes the write lock at the start, so two processes cannot both read `pending` and then both update. The conditional `WHERE status='pending'` is a second line of defense.

All other writes are single-row updates inside `BEGIN IMMEDIATE` transactions. There are no long-running transactions and no network I/O inside a transaction.

If SQLite still reports `SQLITE_BUSY` after the timeout, the server returns a structured `BRIDGE_BUSY` tool error. The caller may retry; the operation is atomic, so retrying cannot half-apply it.

## Leases and claim tokens

A claim returns:

- `claim_token` — opaque secret, 32 URL-safe characters.
- `lease_expires_at` — default 30 minutes.
- `lease_expires_in_seconds` — convenience value.

Worker operations (`report_progress`, `submit_result`, `report_error`) require `task_id` + `claim_token`. The server verifies:

1. The task exists.
2. `claim_token` matches the stored token.
3. Status is `claimed` or `running`.

If the lease expired and another worker reclaimed the task, the stored token changed, so the stale worker receives `INVALID_CLAIM_TOKEN`. This is the core protection against a slow zombie worker overwriting newer work.

`report_progress` renews the lease (default 15 minutes). A worker performing a long operation should heartbeat at least once per lease window.

## State machine

States: `pending`, `claimed`, `running`, `submitted`, `approved`, `rejected`, `failed`, `cancelled`.

| From | Event | To |
| --- | --- | --- |
| — | submit | pending |
| pending | claim | claimed |
| claimed | progress | running |
| claimed/running | progress | running (lease renewed) |
| claimed/running | submit result | submitted |
| claimed/running | retryable error | pending |
| claimed/running | terminal error | failed |
| claimed/running | lease expiry | pending |
| pending/claimed/running/submitted | cancel | cancelled |
| submitted | review approved | approved |
| submitted | review rejected | rejected |

`submitted` is not a success state. It means "worker says it is done, waiting for an independent verdict." Only `approved` means the orchestrator accepted the result.

Rejected and failed tasks are terminal. Rework should be a new task with `parent_id` pointing at the original. This preserves the audit trail instead of overwriting history.

## Review independence

`accio_review_task` requires a `reviewer` field and rejects the call when it equals `claimed_by` (case-insensitive), unless `ACCIO_BRIDGE_ALLOW_SELF_REVIEW=1`.

This is an accident guard, not an identity system. Both agents run under the same OS user and could spoof a reviewer name. The real integrity comes from the orchestrator verifying artifacts directly: re-running tests, reading diffs, checking hashes.

A rejected review must include a comment. The expectation is concrete defects plus expected fixes, suitable for a follow-up task brief.

## Failure modes

| Failure | Behavior |
| --- | --- |
| Worker process dies mid-task | Lease expires; task returns to `pending`; next claim increments `attempts`. |
| Worker hangs but keeps lease | Orchestrator sees stale `progress_message` / updated_at and can cancel. |
| Stale worker submits after reclaim | `INVALID_CLAIM_TOKEN`. |
| Orchestrator dies after submit | Task remains `submitted`; any later orchestrator session can fetch and review. |
| Duplicate submit due to retry | Second call fails with `TASK_NOT_ACTIVE` because status is already `submitted` and the token was cleared. Use `idempotency_key` at task creation for duplicate submissions. |
| Two processes start simultaneously | WAL pragma is retried; migrations are idempotent; `busy_timeout` absorbs brief contention. |
| Disk full / DB corrupt | Tool error; `doctor` runs `PRAGMA integrity_check`. |
| Clock changes | Leases use wall-clock epoch ms. Large backward jumps lengthen leases; this is acceptable on a single desktop. |

## Data retention

Nothing is deleted automatically. The event log grows with usage. For a desktop queue this is usually negligible (thousands of events are still kilobytes).

Manual reset: stop clients, delete `bridge.db`, `bridge.db-wal`, `bridge.db-shm`.

A future `accio_prune` tool could delete terminal tasks older than N days. It is intentionally omitted from v1.

## Extension points

- **Notifications** — emit MCP `notifications/message` on submit so the orchestrator does not poll. Not implemented because many clients ignore server notifications.
- **HTTP transport** — the store layer is transport-independent; a Streamable HTTP adapter could expose the same tools to remote clients.
- **Tags / capabilities** — add a `tags` column and let `claim_task` filter by worker capability.
- **Artifact storage** — currently artifacts are references. A content-addressed blob store would let the orchestrator verify hashes without trusting paths.

## Why not a custom REST API?

MCP is the common denominator both products already speak. A stdio server is the smallest deployment unit: no port allocation, no auth token, no service manager. The shared database supplies the multi-process semantics that stdio alone lacks.
