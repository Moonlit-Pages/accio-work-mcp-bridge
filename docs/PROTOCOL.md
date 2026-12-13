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
| `tools/list` | Returns all 13 tools with JSON Schemas. |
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
| `TASK_NOT_ACTIVE` | Worker operation on a non-active task. |
| `CLAIM_TOKEN_REQUIRED` | Worker call without a token. |
| `INVALID_CLAIM_TOKEN` | Token does not match the current claim. |
| `REVIEW_NOT_ALLOWED` | Review on a task that is not `submitted`. |
| `SELF_REVIEW_FORBIDDEN` | Reviewer equals the claiming worker. |
| `BRIDGE_BUSY` | SQLite still busy after the timeout; retry. |
| `PAYLOAD_TOO_LARGE` | Result or brief exceeds `ACCIO_BRIDGE_MAX_RESULT_BYTES`. |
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

With `task_id`: returns the task, lease countdown, progress, review state and optionally the last 50 events.

Without `task_id`: returns queue counts, active workers, up to 10 pending tasks, up to 10 tasks awaiting review and the age of the oldest pending task.

`wait_seconds` (0–110) long-polls until `updated_at` changes. Use it instead of a busy loop.

### `accio_get_result`

Required: `task_id`. Optional: `wait_seconds` (0–110), `include_events`.

`ready` is true when status is one of `submitted`, `approved`, `rejected`, `failed`, `cancelled`. The full task is included so callers can inspect artifacts, error and review metadata.

### `accio_cancel_task`

Required: `task_id`. Optional: `reason`, `actor`.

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

### `accio_report_progress`

Required: `task_id`, `claim_token`, `message`. Optional: `percent` (0–100), `lease_seconds` (default 900).

Moves `claimed` to `running`, stores the latest progress, renews the lease and appends a `progress` event.

### `accio_submit_result`

Required: `task_id`, `claim_token`, `summary`. Optional: `result` (markdown), `artifacts` (array of strings or objects).

Artifact objects may contain `name`, `path`, `url`, `description`, `mime_type`, `bytes`.

Sets status `submitted`, `review_status` `pending`, progress 100, clears the claim token and lease, and appends a `submitted` event. If the lease had already expired but the token still matched, the response includes `lease_expired: true`.

### `accio_report_error`

Required: `task_id`, `claim_token`, `error`. Optional: `retryable` (default false), `details` (object).

`retryable: true` returns the task to `pending`, clears the claim and appends `retry_scheduled`. `retryable: false` sets `failed` and `finished_at`.

### `accio_review_task`

Required: `task_id`, `verdict` (`approved` | `rejected`), `reviewer`. Optional: `comment`, `checklist` (object).

Requires status `submitted`. Rejects self-review. `comment` is required for `rejected`. Sets `review_status`, `reviewer`, `review_comment`, `review_checklist`, `reviewed_at`, `finished_at` and appends the verdict event.

### `accio_list_tasks`

Optional: `status` (string or array), `worker`, `parent_id`, `limit` (1–200, default 20), `offset`.

Returns `total`, `count`, `limit`, `offset` and brief task rows.

### `accio_health`

Returns version, absolute database path, file size, counts, process id, Node version, platform, uptime and limits. Use it to confirm both clients point at the same file.

## Event types

`created`, `claimed`, `progress`, `submitted`, `approved`, `rejected`, `failed`, `retry_scheduled`, `cancelled`, `lease_expired`.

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

Schema version is stored in `PRAGMA user_version` (currently `1`).

## Environment variables

| Variable | Default | Effect |
| --- | --- | --- |
| `ACCIO_BRIDGE_HOME` | `~/.accio-work-bridge` | Data directory. |
| `ACCIO_BRIDGE_DB` | `<home>/bridge.db` | Full database path, overrides home. |
| `ACCIO_BRIDGE_LOG` | unset | `debug` logs requests to stderr. |
| `ACCIO_BRIDGE_MAX_RESULT_BYTES` | `8388608` | Result/brief payload limit. |
| `ACCIO_BRIDGE_ALLOW_SELF_REVIEW` | unset | `1` disables the self-review guard. |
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
