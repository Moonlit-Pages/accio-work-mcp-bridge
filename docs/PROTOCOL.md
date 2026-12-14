# Protocol reference

The server implements MCP over stdio using newline-delimited JSON-RPC 2.0. It is compatible with protocol versions `2025-06-18`, `2025-03-26`, `2024-11-05` and `2024-10-07`.

## Transport

- Read: one JSON object per line from stdin.
- Write: one JSON object per line to stdout.
- Logs go to stderr only, and only when `ACCIO_BRIDGE_LOG=debug`.
- The process exits when stdin closes.

## Methods

| Method | Behavior |
| --- | --- |
| `initialize` | Returns protocol version, capabilities, server info and usage instructions. |
| `notifications/initialized` | No response. |
| `ping` | Returns `{}`. |
| `tools/list` | Returns all 28 tools with JSON Schemas. |
| `tools/call` | Executes a tool. Business failures are returned as `isError: true` with a JSON text payload. |
| `resources/list` | Empty list. |
| `resources/templates/list` | Empty list. |
| `prompts/list` | Empty list. |
| `logging/setLevel` | Accepted, no-op. |
| `completion/complete` | Empty completion. |

Unknown methods return JSON-RPC `-32601`.

## Tool errors

Business errors are normal MCP tool results:

```json
{
  "content": [
    {
      "type": "text",
      "text": "{\n  \"ok\": false,\n  \"error\": {\n    \"code\": \"INVALID_CLAIM_TOKEN\",\n    \"message\": \"claim_token does not match the active claim\",\n    \"details\": { \"task_id\": \"task_...\", \"status\": \"claimed\" }\n  }\n}"
    }
  ],
  "isError": true
}
```

| Code | Meaning |
| --- | --- |
| `INVALID_ARGUMENT` | Missing or malformed parameter. |
| `TASK_NOT_FOUND` | Unknown task id. |
| `TASK_NOT_AVAILABLE` | Task is not `pending` or was claimed concurrently. |
| `TASK_NOT_ACTIVE` | Worker operation on a non-active task. Cancelled/failed tasks point to `accio_submit_late_result`. |
| `CLAIM_TOKEN_REQUIRED` | Worker call without a token. |
| `INVALID_CLAIM_TOKEN` | Token does not match the current claim (or the cancelled claim for a late result). |
| `WORKER_BUSY` | The worker already has a `claimed`/`running` task. |
| `WORKER_STILL_ACTIVE` | Refusing to cancel a claimed/running task whose lease is still valid; retry with `force: true`. |
| `LATE_RESULT_NOT_ALLOWED` | Late result on a task that is not `cancelled` or `failed`. |
| `LATE_RESULT_AUTH_REQUIRED` | Late result without a token or manual `actor` + `reason`. |
| `LATE_RESULT_ALREADY_RECORDED` | A different late result already exists. |
| `DELIVERY_POLICY_VIOLATION` | Artifacts violate the task delivery policy (raw video, too few frames, missing metadata). |
| `REVIEW_REMEDIATION_REQUIRED` | A rejected review lacks issues or executable remediation. |
| `FALLBACK_NOT_ALLOWED` | Fallback requested before a rejected/failed delivery. |
| `FALLBACK_PRECONDITIONS_NOT_MET` | Missing rejected review remediation or documented remediation attempts. |
| `FALLBACK_EVIDENCE_REQUIRED` | Fallback requested without evidence. |
| `FALLBACK_NOT_AUTHORIZED` | Fallback result recorded without authorization or with a wrong fallback_id. |
| `FALLBACK_ALREADY_REQUESTED` | Fallback was already authorized/completed. |
| `FALLBACK_ALREADY_COMPLETED` | A different fallback result is already recorded. |
| `GOVERNANCE_LESSON_NOT_ALLOWED` | Lesson recorded without a rejected review with issues/remediation. |
| `AUTOMATION_NOT_ELIGIBLE` | Recurring automation gate failed; no creation attempted. |
| `AUTOMATION_CREATION_FAILED` | All required Accio resources failed. |
| `AUTOMATION_CREATION_PARTIAL` | Some resources were created and at least one failed. |
| `AUTOMATION_CREATION_EXISTS_FAILED` | Existing creation record is failed/partial; not reported as success. |
| `AUTOMATION_NOT_FOUND` | Unknown automation creation id. |
| `REVIEW_NOT_ALLOWED` | Review on a task that is not `submitted`. |
| `PUBLISH_PARENT_NOT_APPROVED` | `phase=publish` references a draft task that is not `approved`. |
| `PUBLICATION_EVIDENCE_REQUIRED` | A publish/destructive task is missing structured publication evidence or readback fields. |
| `PUBLICATION_NOT_ALLOWED_IN_DRAFT` | A `phase=draft` task tried to submit publication evidence. |
| `RECONCILIATION_REQUIRED` | A publish task for the same product is blocked by an open publication reconciliation. |
| `REVIEW_FAILURE_NOT_ALLOWED` | Failure review on a task that is not failed/cancelled or blocked-pending. |
| `VERIFICATION_NOT_ALLOWED` | Publication verification on a task that is not an approved/rejected publish task. |
| `VERIFICATION_ALREADY_RECORDED` | A different publication verification already exists. |
| `PROVENANCE_REQUIRED` | A publish task lacks execution provenance, external actions or a valid fallback record. |
| `EVIDENCE_REQUIRED` | A publish task with `metadata.require_evidence=true` has no attached evidence. |
| `SESSION_NOT_FOUND` | The requested Accio conversation JSONL file was not found. |
| `SESSION_READ_FAILED` | The Accio conversation file could not be read. |
| `SELF_REVIEW_FORBIDDEN` | Reviewer equals the claiming worker. |
| `BRIDGE_BUSY` | SQLite still busy after the timeout; retry. |
| `PAYLOAD_TOO_LARGE` | Result or brief exceeds `ACCIO_BRIDGE_MAX_RESULT_BYTES`. |
| `EXECUTION_REPORT_TOO_LARGE` | Execution report exceeds 200 items, 50 items per call or 256 KB. |
| `EXPERT_NOT_FOUND` | `expert_id` / `expert_name` is not an installed expert. |
| `EXPERT_REGISTRY_UNAVAILABLE` | Expert registry could not be synced or loaded. |
| `EXPERT_REGISTRY_EMPTY` | No installed experts found in the current Accio space. |
| `TEAM_NOT_FOUND` | `team_id` / `team_name` is not an installed team. |
| `TEAM_REGISTRY_UNAVAILABLE` | Expert-team registry could not be synced or loaded. |
| `INTERNAL_ERROR` | Unexpected failure. |

## Tools

### `accio_submit_task`

Required: `title`, `instructions`.

Optional: `acceptance_criteria`, `workspace`, `priority` (0–100, default 50), `parent_id`, `due_at` (ISO-8601), `metadata` (object), `idempotency_key`, `actor` (default `opencode`), `expert_id`, `expert_name`, `required_skill`, `team_id`, `team_name`, `team_agent_ids`, `team_lead_agent_id`.

`expert_id` / `expert_name` are validated against the installed-expert registry. `team_id` / `team_name` are validated against the installed expert-team registry; `team_agent_ids` creates a new team with at least two installed experts. Expert and team selections are mutually exclusive. Unknown selections return `EXPERT_NOT_FOUND` / `TEAM_NOT_FOUND`; the bridge never silently substitutes another worker. `required_skill` is preserved verbatim in task metadata.

Returns the created task, including `task_id` and `status: "pending"`. Reusing an `idempotency_key` returns the original task with `deduplicated: true`. The response also includes the resolved `expert` and a best-effort `dispatch` object:

```json
{ "attempted": true, "ok": true, "mode": "gateway", "http_status": 200 }
```

A failed dispatch does not fail task creation; the periodic automation remains the fallback.

Optional `delivery` policy: `{kind: "text"|"images"|"video_frames", frame_count, frame_format, metadata_required, min_images}`. The default is `text`. For `video_frames`, at least `frame_count` extracted images and `delivery_metadata` are required; raw video artifacts are rejected.

Optional execution policy:

- `risk`: `read_only` | `write` | `publish` | `destructive` (default `write`).
- `phase`: `single` | `draft` | `publish` | `verify` (default `single`).
- `publish_required`: boolean. `publish`/`destructive` risk forces it to true.
- `approved_task_id`: for `phase=publish`, the approved draft task. `parent_id` is used as a fallback.

`phase=publish` requires an approved parent (`PUBLISH_PARENT_NOT_APPROVED`), forces
`publish_required=true`, and stores `approved_task_id`. `phase=draft` may not set
`publish_required=true`. `read_only` tasks may not require publication.

For product publish tasks, set `metadata.require_evidence=true` to require at least one
attached evidence item before review (`EVIDENCE_REQUIRED`).

### `accio_resolve_expert`

Required: `query` (task title plus goal, platform, artifact and constraints). Optional:
`limit` (1–10, default 5), `refresh` (re-sync installed experts first).

Returns `recommended` only for an exact or strong expert-name match; otherwise
`ambiguous: true` and a candidate list. The caller must ask the user to choose. Only
installed experts in the current Accio space are returned.

### `accio_route_task`

Required: `query`. Optional: `expert_id`, `team_id`, `team_name`, `team_agent_ids`,
`force_mode` (`auto` | `expert` | `existing_team` | `new_team`), `refresh`.

Decides between one expert, an existing team's composition, and a newly composed team.
`existing_team` returns the team's `lead_agent_id` and `member_ids`; `new_team` returns a
suggested name, lead and member IDs. `ambiguous` must be confirmed by the user. Team tasks
require session dispatch; gateway mode rejects them.

### `accio_get_status`

With `task_id`: returns the task, lease countdown, progress, `blocked`/`blocked_reason`, `checkpoint`, `execution_report`, `execution_provenance`, `external_actions`, `evidence`, review state and optionally the last 50 events.

Without `task_id`: returns queue counts, `blocked` count, `execution_reports` summary counts, `late_results`, `fallbacks`, active workers, up to 10 pending tasks, up to 10 tasks awaiting review and the age of the oldest pending task.

`execution_reports` contains `reported`, `missing`, `items`, `by_type` and `by_status`. `missing` counts `submitted`/`approved`/`rejected`/`failed`/`cancelled` tasks without reported items, including legacy tasks created before schema v6.

A task is `blocked: true` when its last checkpoint is `blocked`, or when it is `pending` with an error (for example after a retryable failure). Blocked tasks stay visible but a generic `accio_claim_task` skips them; pass `task_id` to retry explicitly.

`wait_seconds` (0–110) long-polls until `updated_at` changes. Use it instead of a busy loop.

### `accio_get_result`

Required: `task_id`. Optional: `wait_seconds` (0–110), `include_events`.

`ready` is true when status is one of `submitted`, `approved`, `rejected`, `failed`, `cancelled`, or when a late result has been recorded. The response includes `delivery`, `execution_report`, `late_result`/`late`, `fallback`, and `task.review` with structured issues/evidence/remediation. The full task is included so callers can inspect artifacts, error, execution report and review metadata.

### `accio_cancel_task`

Required: `task_id`. Optional: `reason`, `actor`, `force` (default false).

A `claimed`/`running` task with an unexpired lease returns `WORKER_STILL_ACTIVE` with `lease_remaining_seconds`, `last_progress_at` and `claimed_by`; retry with `force: true` only after confirming the worker is gone or the user explicitly cancels. The `cancelled` event records the previous status, worker, attempt, lease expiry, last progress time, a claim-token fingerprint and `forced`.

Idempotent. Terminal tasks are returned unchanged with `changed: false`.

### `accio_claim_task`

Required: `worker`. Optional: `task_id`, `lease_seconds` (30–86400, default 1800).

Selection order: highest `priority`, then oldest `created_at`. Returns:

```json
{
  "ok": true,
  "task": { "id": "task_...", "status": "claimed", "...": "..." },
  "claim_token": "opaque-secret",
  "lease_expires_at": "2026-12-13T07:30:00.000Z",
  "reclaimed": 0,
  "message": "Task claimed. Store claim_token; ..."
}
```

When the queue is empty:

```json
{ "ok": true, "task": null, "claim_token": null, "reclaimed": 0, "message": "No pending task." }
```

`reclaimed` is the number of expired leases returned to the queue during this call.

A worker may hold only one `claimed`/`running` task. A second claim returns `WORKER_BUSY` with the active task id; finish or report that task first.

### `accio_report_progress`

Required: `task_id`, `claim_token`, `message`. Optional: `percent` (0–100), `lease_seconds` (default 1800).

Moves `claimed` to `running`, stores the latest progress, renews the lease and appends a `progress` event. The response includes the new `lease_seconds` and `lease_expires_at`; the claim token is **not** rotated.

### `accio_report_execution`

Required: `task_id`, `claim_token`, `items` (1–50). Each item accepts `id`, `type`
(`tool` / `plugin` / `skill` / `mcp` / `cli` / `other`), `name`, `started_at`, `finished_at`,
`status` (`success` / `failed` / `skipped` / `unknown`), `error`, `params_summary`.

Appends items to the task's execution report, replacing an item when the same `id` is
reported again. Missing timestamps default to the claim time and the report time. The bridge
redacts tokens, cookies, keys, credentials and authorization values in names, errors and
parameters, and reports the redaction count. A `execution_reported` event is appended. The
task status is unchanged.

### `accio_submit_result`

Required: `task_id`, `claim_token`, `summary`. Optional: `result` (markdown), `artifacts` (array of strings or objects), `delivery_metadata` (object), `publication` (object), `execution_report` (object with `items`), `executions` (array alias).

Artifact objects may contain `name`, `path`, `url`, `description`, `mime_type`, `bytes`.

`execution_report.items` uses the same item shape as `accio_report_execution`. Final items are
merged with items reported during the run (by `id`, or by
`type + name + started_at + finished_at` when no id), sanitized again, summarized and finalized
with `finalized_at`. If no items are reported, the stored report has `reported: false`,
`items: []` and a note, so the field is still present and reviewable.

Before the state change, the bridge validates the artifacts against the task `delivery` policy. Raw video artifacts return `DELIVERY_POLICY_VIOLATION` with `VIDEO_ARTIFACT_FORBIDDEN`. For `video_frames`, `delivery_metadata` must contain `frame_count` and `frames[{index,timestamp_seconds,file}]`, and each `file` must match a delivered image.

Publish tasks (`publish_required=true` or `phase=publish`) must include structured
`publication` evidence, otherwise `PUBLICATION_EVIDENCE_REQUIRED`:

```json
{
  "tool": "product_submit_draft",
  "result": "success",
  "readback": {
    "readback_at": "2026-12-13T10:00:00.000Z",
    "productDescType": 5,
    "isAiEdit": true,
    "status": "published"
  }
}
```

`tool` (or `publish_tool`), `result` (or `publish_result`) and `readback.readback_at` are
required. When `metadata.product_id` is set, `readback.productDescType` and
`readback.isAiEdit` are also required. A `phase=draft` task must not submit publication
evidence (`PUBLICATION_NOT_ALLOWED_IN_DRAFT`).

Sets status `submitted`, `review_status` `pending`, progress 100, clears the claim token and lease, stores `publication`, and appends a `submitted` event. If the lease had already expired but the token still matched, the response includes `lease_expired: true`.

### `accio_submit_late_result`

Required: `task_id`, `summary`. Optional: `result` (markdown), `artifacts`, `claim_token`, `actor`, `reason`.

Records business evidence after a task reached `cancelled` or `failed`, **without changing the task status**. Use the original `claim_token` for worker-authenticated submission; the bridge stores only a SHA-256 hash of the cancelled claim. Alternatively, provide `actor` + `reason` for audited manual reconciliation. The same payload is idempotent; a different payload returns `LATE_RESULT_ALREADY_RECORDED`.

The task gains `late_result.summary`, `late_result.result`, `late_result.artifacts`, `late_result.submitted_at`, `late_result.submitted_by` and `late_result.reason`, and a `late_result` event records whether the token was authenticated.

### `accio_report_error`

Required: `task_id`, `claim_token`, `error`. Optional: `retryable` (default false), `details` (object).

`retryable: true` returns the task to `pending`, clears the claim and appends `retry_scheduled`. `retryable: false` sets `failed` and `finished_at`.

### `accio_review_task`

Required: `task_id`, `verdict` (`approved` | `rejected`), `reviewer`. Optional: `comment`, `checklist` (object), `issues` (array), `evidence` (array), `remediation` (array of executable actions), `quality` (object), `review_phase` (`draft` | `pre_publish` | `post_publish` | `final`).

Requires status `submitted`. Rejects self-review. `comment`, at least one `issues` item and at least one `remediation` action are required for `rejected`; otherwise `REVIEW_REMEDIATION_REQUIRED`.

Review phase defaults: `phase=draft` → `draft`; publish tasks → `post_publish`; other tasks → `final`. Draft tasks accept `draft`/`pre_publish`; publish tasks accept only `post_publish`; other tasks accept `final`/`post_publish`. A publish task without stored publication evidence cannot be reviewed (`PUBLICATION_EVIDENCE_REQUIRED`).

Publish tasks also require execution provenance: no provenance returns `PROVENANCE_REQUIRED`; `external_cli` requires a recorded external action; `opencode_fallback` requires an authorized/completed fallback. If `metadata.require_evidence=true`, at least one attached evidence item is required (`EVIDENCE_REQUIRED`). Sets `review_status`, `reviewer`, `review_comment`, `review_checklist`, structured review fields, `review_phase`, `reviewed_at`, `finished_at` and appends the verdict event.

### `accio_review_failure`

Required: `task_id`, `comment`. Optional: `reviewer`, `checklist`, `issues`, `evidence`,
`remediation`, `quality`.

Records a rejected quality review on a `failed`/`cancelled` task, or on a `pending` task
with an error. The task status is unchanged; `review_status` becomes `rejected`,
`review_phase` becomes `failure`, and `blocked_reason` is preserved. Issues and executable
remediation are required. This enables governance lessons and remediation tracking for
deliveries that never reached `submitted`.

### `accio_record_publication_verification`

Required: `task_id`, `verdict` (`verified` | `rejected`), `readback` (object with
`readback_at`). Optional: `reviewer`, `comment`, `evidence`.

Allowed only on an approved/rejected publish task with publication evidence. Records
`verification` (`status`, reviewer, comment, evidence, readback, verified_at) and appends
`publication_verified` or `publication_verification_rejected`. The task status is unchanged.
A rejected verification writes `reconciliation.required=true` and must not trigger an
automatic retry of the same product. The same payload is idempotent; a different one returns
`VERIFICATION_ALREADY_RECORDED`. Creating a new publish task with the same
`metadata.product_id` while reconciliation is open returns `RECONCILIATION_REQUIRED`.

### `accio_report_checkpoint`

Required: `task_id`, `claim_token`, `checkpoint`. Optional: `status` (`passed` | `blocked`),
`message`, `evidence`, `details`.

Records `last_checkpoint`, `last_checkpoint_status`, `last_checkpoint_at` and a `checkpoint`
event. `blocked` sets `blocked_reason` and exposes the task as blocked in status/queue views;
`passed` clears it. Checkpoints describe execution gates (for example JACC completeness or
platform category checks) and do not replace final review.

### `accio_record_external_action`

Required: `task_id`, `tool`, `summary`. Optional: `actor` (default `opencode`), `channel`
(`bridge` | `cli` | `cdp` | `ui` | `mcp` | `other`), `fallback_id`, `started_at`,
`finished_at`, `evidence`, `details`.

Audits work that ran outside the Accio worker path. Appends to `task.external_actions`, sets
`execution_provenance` to `external_cli` (or `opencode_fallback` when `fallback_id` is set) and
`execution_channel`, and appends an `external_action` event. Task status is unchanged.

### `accio_attach_evidence`

Required: `task_id`, `evidence` (1–100 strings or objects). Optional: `actor` (default
`opencode`), `kind` (`screenshot` | `readback` | `artifact` | `other`), `summary`.

Attaches review evidence without changing task status. Evidence strings are redacted;
objects may contain `path`, `url`, `description`, `sha256`, `mime_type`, `bytes`, `captured_at`
and `readback`. Appends an `evidence_attached` event. Capture screenshots with the existing
`browse` / `browser` MCP tools first.

### `accio_capabilities`

Optional: `include_installed` (default true), `limit` (1–500, default 200).

Read-only catalog. Returns the bridge tool list and, when enabled, installed Accio skills,
plugins and agents found under `ACCIO_BRIDGE_ACCIO_HOME` (default `~/.accio/accounts`). It
never invokes a tool and never returns credentials.

### `accio_read_session`

Required: `conversation_id`. Optional: `account_id`, `limit` (1–200, default 50), `offset`.

Read-only reader for an Accio conversation JSONL file under
`<ACCIO_BRIDGE_ACCIO_HOME>/<account>/conversations/dm/<conversation_id>*.jsonl`. Returns
paginated messages with role, status, sanitized text and timestamp. It never sends messages or
modifies the conversation. Missing files return `SESSION_NOT_FOUND`.

### `accio_request_fallback`

Required: `task_id`, `reason`, `attempted_remediations`, `evidence`. Optional: `actor` (default `opencode`).

Allowed only for `rejected`/`failed` tasks. A rejected task must have a rejected review with
executable remediation. The caller must provide at least one attempted remediation and at
least one evidence item. On success sets `fallback_status=authorized`, a `fallback_id`, the
reason, attempts and evidence; appends `fallback_authorized`. OpenCode must not execute an
Accio task before this authorization.

### `accio_record_fallback_result`

Required: `task_id`, `fallback_id`, `summary`. Optional: `result`, `artifacts`,
`delivery_metadata`, `evidence`, `actor`.

Requires a matching authorized fallback. Validates the delivery policy, records the fallback
result/evidence and sets `fallback_status=completed` with a `fallback_completed` event
(`handed_back_to: "accio"`). The original task status is unchanged. Recording without
authorization returns `FALLBACK_NOT_AUTHORIZED`.

### `accio_record_lesson`

Required: `task_id`, `constraint`, `regression_check`. Optional: `event_id`, `notes`,
`actor`.

Allowed only after a rejected review with issues and remediation. Appends a lesson to
`governance/lessons.jsonl`, a constraint to `governance/CONSTRAINTS.md`, a row to
`governance/REGRESSION.md`, and a `governance_lesson` event on the task. The lesson links the
task id and rejected-review event id and is idempotent for the same review.

### `accio_automation_plan`

Optional: `user_id`, `pattern_key`, `schedule`, `limit` (1–200, default 200).

Read-only stability analysis. With `user_id` + `pattern_key`, returns `eligible`,
`blockers`, last-review evidence and an automation plan. Without them, returns candidate
patterns grouped by user/pattern. Never creates anything.

### `accio_create_recurring_automation`

Required: `user_id`, `pattern_key`. Optional: `schedule`, `heartbeat` (`auto` | `required`
| `disabled`; alias `hearbeat`), `heartbeat_schedule`, `skill`, `plugin`, `name`, `prompt`,
`agent_id`, `actor`.

Requires the stability gate: last 3 reviews approved, no fallback, no open remediation, no
repeated errors. Approved publish tasks additionally require a `verified` publication
verification (`PUBLICATION_NOT_VERIFIED`). Creates the Accio scheduled task, `heartbeat` only
for recurring schedules, and skill/plugin when requested or discovered. One record per
`(user_id, pattern_key)`; repeat calls return the existing record. Failures are recorded and
returned as errors, never as success.

### `accio_list_automation_creations`

Optional: `user_id`, `pattern_key`, `status`, `limit` (1–200), `offset`.

Returns creation audit records, including request/evidence/items and errors.

### `accio_list_tasks`

Optional: `status` (string or array), `worker`, `parent_id`, `limit` (1–200, default 20), `offset`.

Returns `total`, `count`, `limit`, `offset` and brief task rows.

### `accio_health`

Returns version, absolute database path, file size, counts, process id, Node version, platform, uptime and limits. Use it to confirm both clients point at the same file.

## Event types

`created`, `claimed`, `progress`, `execution_reported`, `external_action`, `evidence_attached`, `checkpoint`, `submitted`, `approved`, `rejected`, `failure_review`, `failed`, `retry_scheduled`, `cancelled`, `lease_expired`, `late_result`, `fallback_authorized`, `fallback_completed`, `governance_lesson`, `publication_verified`, `publication_verification_rejected`, `automation_created`, `automation_partial`, `automation_failed`.

Events are returned oldest first and include `id`, `task_id`, `type`, `actor`, `message`, `data` and `at`.

## Database schema

```sql
CREATE TABLE tasks (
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
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  claimed_at          INTEGER,
  submitted_at        INTEGER,
  reviewed_at         INTEGER,
  finished_at         INTEGER,
  due_at              INTEGER,
  execution_json      TEXT,
  execution_provenance TEXT,
  execution_channel   TEXT,
  external_actions_json TEXT,
  evidence_json       TEXT
);

CREATE UNIQUE INDEX idx_tasks_idempotency
  ON tasks(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX idx_tasks_status ON tasks(status);
CREATE INDEX idx_tasks_worker ON tasks(claimed_by, status);
CREATE INDEX idx_tasks_created ON tasks(created_at);

CREATE TABLE events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id    TEXT NOT NULL,
  type       TEXT NOT NULL,
  actor      TEXT,
  message    TEXT,
  data       TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_events_task ON events(task_id, id);
```

Additional columns track delivery (`delivery_kind`, `delivery_policy`, `delivery_metadata`, `late_delivery_metadata`), structured review (`review_issues`, `review_evidence`, `review_remediation`, `review_quality`), the fallback gate (`fallback_status`, `fallback_id`, reason/attempts/evidence, result and completion evidence), publication (`phase`, `publish_required`, `publication_json`, `verification_json`, `reconciliation_json`), execution reports (`execution_json`) and execution provenance/evidence (`execution_provenance`, `execution_channel`, `external_actions_json`, `evidence_json`). Schema version 4 also adds `automation_creations` for recurring automation audit records. See `src/db.js` for the full DDL.

Schema version is stored in `PRAGMA user_version` (currently `7`). Migrations from v1–v6 are
additive and idempotent; existing fields such as `blocked_reason`, `phase`,
`verification_json` and `execution_json` are preserved.

## Environment variables

| Variable | Default | Effect |
| --- | --- | --- |
| `ACCIO_BRIDGE_HOME` | `~/.accio-work-bridge` | Data directory. |
| `ACCIO_BRIDGE_DB` | `<home>/bridge.db` | Full database path, overrides home. |
| `ACCIO_BRIDGE_LOG` | unset | `debug` logs requests to stderr. |
| `ACCIO_BRIDGE_MAX_RESULT_BYTES` | `8388608` | Result/brief payload limit. |
| `ACCIO_BRIDGE_ALLOW_SELF_REVIEW` | unset | `1` disables the self-review guard. |
| `ACCIO_BRIDGE_GOVERNANCE_DIR` | `<repo>/governance` | Directory for lessons/constraints/regression checks. |
| `ACCIO_BRIDGE_ACCIO_HOME` | `~/.accio/accounts` | Read-only root for capability catalog and conversation JSONL reading. |
| `ACCIO_BRIDGE_AUTOMATION_ADAPTER_URL` | unset | HTTP adapter for scheduled task/heartbeat/skill/plugin creation. |
| `ACCIO_BRIDGE_AUTOMATION_ADAPTER_TOKEN` | unset | Optional bearer token for the adapter. |
| `ACCIO_BRIDGE_AUTOMATION_ADAPTER_TIMEOUT_MS` | `30000` | Adapter timeout. |
| `ACCIO_BRIDGE_AUTOMATION_AGENT_ID` | unset | Default gateway agent for scheduled task/heartbeat. |
| `ACCIO_BRIDGE_DISPATCH_MODE` | `off` | `session`, `gateway` or `webhook` to wake an Accio automation after submit. |
| `ACCIO_BRIDGE_AUTOMATION_ID` | unset | Accio automation id for gateway dispatch. |
| `ACCIO_GATEWAY_URL` | auto-discovered | Local Gateway URL override. |
| `ACCIO_GATEWAY_USER` / `ACCIO_GATEWAY_PASSWORD` | auto-discovered | Local Gateway Basic Auth override. |
| `ACCIO_BRIDGE_WEBHOOK_URL` | unset | Automation webhook URL for webhook dispatch. |
| `ACCIO_BRIDGE_WEBHOOK_HEADERS` | unset | JSON object of extra webhook headers. |
| `ACCIO_BRIDGE_WEBHOOK_BODY` | unset | Raw or JSON webhook body. |
| `ACCIO_BRIDGE_DISPATCH_TIMEOUT_MS` | `10000` | Dispatch HTTP timeout. |
| `ACCIO_BRIDGE_DISPATCH_CONFIG` | `<home>/dispatch.json` | Optional local dispatch config file. |
| `ACCIO_BRIDGE_WORKER_PROMPT_FILE` | repo `examples/scheduled-task-prompt.zh.md` | Prompt used by session-mode automations. |
| `ACCIO_BRIDGE_EXPERT_AUTOMATIONS` | unset | JSON map of `expert_id` → automation id for gateway mode. |
| `ACCIO_BRIDGE_AGENT_ID` | unset | Fixed automation agent; mismatched expert is rejected. |
| `ACCIO_BRIDGE_EXPERTS_FILE` | `<home>/experts.json` | Expert registry cache path. |
| `ACCIO_BRIDGE_TEAMS_FILE` | `<home>/teams.json` | Expert-team registry cache path. |
