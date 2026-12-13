# Stable recurring automation

This is an incremental capability on top of 1.2.1 and the two-phase publication lifecycle
added in 1.2.2. It does not change existing tools or the
delivery/review/fallback/governance flows.

## Pattern identification

A recurring pattern is identified by:

- `user_id` — from task `metadata.user_id` (also accepts `userId`, `user`, `owner`), or the
  `created` event actor when metadata is absent.
- `pattern_key` — from task `metadata.pattern_key`, or a normalized title/workspace/delivery
  key when absent.

For reliable grouping, set both in task metadata:

```json
{
  "metadata": {
    "user_id": "user-a",
    "pattern_key": "product-check",
    "required_skill": "JACC-product-diagnosis",
    "plugin": "alibaba-com-seller-assistant"
  }
}
```

## Stability gate

`accio_automation_plan` is read-only. `accio_create_recurring_automation` is allowed only
when all checks pass:

- The latest **3** reviewed tasks for the same user and pattern are `approved`.
- Approved publish tasks also have a `verified` publication verification
  (`PUBLICATION_NOT_VERIFIED`); draft approval alone is not enough.
- No task in the pattern used the OpenCode fallback.
- No rejected review has unclosed remediation (a later approved review closes it).
- The same issue key does not appear in multiple rejected reviews in the recent window.

Blockers are returned as `blockers[]` with evidence. If not eligible, **no** scheduled
task, `hearbeat`, skill or plugin creation is attempted and no creation record is written.

## Tools

### `accio_automation_plan`

Optional: `user_id`, `pattern_key`, `schedule`, `limit`.

- With both `user_id` and `pattern_key`: returns the gate result, blockers, last-review
  evidence and proposed plan.
- Without them: scans recent tasks, groups by user/pattern, and returns candidates.

### `accio_create_recurring_automation`

Required: `user_id`, `pattern_key`. Optional: `schedule`, `heartbeat` (`auto` | `required`
| `disabled`; alias `hearbeat`), `heartbeat_schedule`, `skill`, `plugin`, `name`, `prompt`,
`agent_id`, `actor`.

Creation items:

| Item | When | Notes |
| --- | --- | --- |
| `scheduled_task` | Always | Accio scheduled task for the pattern |
| `heartbeat` | Recurring schedule and not disabled | One-off `at` schedules skip it |
| `skill` | Requested or discovered from latest task metadata | Skipped with a reason if absent |
| `plugin` | Requested or discovered from latest task metadata | Skipped with a reason if absent |

Each item records `status`, `external_id`, `error`/`code`, and the request basis. The
creation record stores the gate evidence and last-review IDs.

### `accio_list_automation_creations`

Filters: `user_id`, `pattern_key`, `status`, `limit`, `offset`.

## Idempotency

There is one creation record per `(user_id, pattern_key)`. Repeating the create call returns
the existing record and does not call Accio again. If the existing record is `failed` or
`partial`, the response is an error (`AUTOMATION_CREATION_EXISTS_FAILED`), never a success.

## Failure handling

Adapter failures are per item:

- `scheduled_task` failure does not get reported as success.
- `partial` means some resources were created and at least one failed.
- `failed` means no resource was created.
- The record retains `items[]` with error codes/messages and is returned in the tool error
  details.

## Adapter configuration (待接入点)

The default gateway adapter can create a scheduled task and heartbeat through the local
Accio `/automations` endpoint when `ACCIO_BRIDGE_AUTOMATION_AGENT_ID` (or `agent_id` in the
tool call) is set. Skill and plugin creation have no gateway endpoint in this repository, so
the default adapter returns `ADAPTER_NOT_CONFIGURED` for them; this is reported as a
failure, not success.

To wire all four resources, point the bridge at an HTTP adapter:

```text
ACCIO_BRIDGE_AUTOMATION_ADAPTER_URL=http://127.0.0.1:PORT
ACCIO_BRIDGE_AUTOMATION_ADAPTER_TOKEN=optional-bearer-token
```

Endpoints (POST JSON, success `{ok:true,id}`):

- `/scheduled-task`
- `/heartbeat`
- `/skill`
- `/plugin`

The test suite uses this HTTP adapter to verify scheduled task, heartbeat, skill and plugin
creation, idempotency and failure recording without touching the real Accio account.

## Environment variables

| Variable | Effect |
| --- | --- |
| `ACCIO_BRIDGE_AUTOMATION_ADAPTER_URL` | Use the HTTP adapter for all four resources |
| `ACCIO_BRIDGE_AUTOMATION_ADAPTER_TOKEN` | Optional bearer token |
| `ACCIO_BRIDGE_AUTOMATION_ADAPTER_TIMEOUT_MS` | Adapter request timeout |
| `ACCIO_BRIDGE_AUTOMATION_AGENT_ID` | Default Accio agent for the gateway adapter |

Schema version 4 adds the `automation_creations` table; existing task/review/fallback tables
are unchanged.
