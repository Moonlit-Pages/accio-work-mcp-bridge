# Accio Work MCP Bridge

A local, zero-dependency MCP task queue that lets **OpenCode / Codex** delegate work to **Accio Work** — and independently review what comes back.

Accio Work can connect custom MCP servers and run scheduled tasks. This project uses those two features as a durable worker loop:

- The orchestrator (OpenCode / Codex) submits a task and later audits the result.
- Accio Work claims the task on its next scheduled run, reports progress, executes it, and submits the result.
- Both agents talk to the same SQLite database through separate MCP server processes. No daemon, no open port, no cloud service.

> **Naming:** the repository, npm package and CLI are named `accio-work-mcp-bridge`. The runtime MCP server identifier (`accio-work-bridge`) and the default data directory (`~/.accio-work-bridge`) keep their original names for compatibility with existing client configs and queues.

[中文说明](README.zh-CN.md)

## Why

Agent hand-off is usually chat-shaped: one agent writes a paragraph, another agent reads it, and nothing survives a restart. This bridge makes the hand-off explicit and durable:

- **Atomic claims** — two workers cannot execute the same task.
- **Leases + claim tokens** — a crashed worker cannot overwrite a task that was reclaimed by someone else.
- **Progress and event log** — the orchestrator can see that work is alive.
- **Independent review is enforced** — the reviewer must differ from the worker.
- **Self-contained briefs** — the worker gets instructions and acceptance criteria, not the orchestrator's private context.

![Accio Work MCP Bridge](./assets/accio-bridge-en.png)

## Architecture

```mermaid
flowchart LR
  subgraph Orchestrator
    OC["OpenCode / Codex<br/>submit · status · result · review"]
  end

  subgraph Worker
    AW["Accio Work scheduled run<br/>claim · progress · result · error"]
  end

  M1["MCP stdio process<br/>(one per client)"]
  M2["MCP stdio process<br/>(one per client)"]
  DB[("SQLite WAL<br/>~/.accio-work-bridge/bridge.db")]

  OC <-->|MCP| M1
  AW <-->|MCP| M2
  M1 <--> DB
  M2 <--> DB
```

Each client launches its own MCP server process. The processes are stateless; all coordination happens in one SQLite file using `BEGIN IMMEDIATE` transactions and WAL mode. This is the same pattern as a shared filesystem MCP server, but with a real queue.

### Task lifecycle

```mermaid
stateDiagram-v2
  [*] --> pending: accio_submit_task
  pending --> claimed: accio_claim_task
  claimed --> running: accio_report_progress
  running --> running: heartbeat
  claimed --> pending: lease expired / retryable error
  running --> pending: lease expired / retryable error
  running --> failed: accio_report_error
  claimed --> failed: accio_report_error
  claimed --> submitted: accio_submit_result
  running --> submitted: accio_submit_result
  submitted --> approved: accio_review_task (verdict=approved)
  submitted --> rejected: accio_review_task (verdict=rejected)
  pending --> cancelled: accio_cancel_task
  claimed --> cancelled: accio_cancel_task
  running --> cancelled: accio_cancel_task
  submitted --> cancelled: accio_cancel_task
  approved --> [*]
  rejected --> [*]
  failed --> [*]
  cancelled --> [*]

  cancelled --> late_result: accio_submit_late_result (status unchanged)
  failed --> late_result: accio_submit_late_result (status unchanged)
```

Cancelling a `claimed`/`running` task whose lease is still valid requires `force=true`;
otherwise the bridge returns `WORKER_STILL_ACTIVE`. A late result records business evidence
without reopening the task.

A rejected result is a normal outcome. Submit a follow-up task with `parent_id` set and the review findings in the brief.

### Two-phase publishing

Irreversible actions such as `product_submit_draft` use two tasks instead of one:

```mermaid
stateDiagram-v2
  [*] --> draft: accio_submit_task (phase=draft)
  draft --> draft_submitted: accio_submit_result (no publication evidence)
  draft_submitted --> draft_approved: accio_review_task (review_phase=draft)
  draft_approved --> publish: accio_submit_task (phase=publish, approved_task_id)
  publish --> publish_submitted: accio_submit_result (publication evidence required)
  publish_submitted --> publish_approved: accio_review_task (review_phase=post_publish)
  publish_approved --> verified: accio_record_publication_verification
  publish_approved --> reconciliation: verification rejected
```

- `phase=draft` may not carry publication evidence (`PUBLICATION_NOT_ALLOWED_IN_DRAFT`).
- `phase=publish` requires an approved parent (`PUBLISH_PARENT_NOT_APPROVED`) and structured
  `publication` evidence (`PUBLICATION_EVIDENCE_REQUIRED`): tool, result and an online readback
  with `readback_at`; product tasks also need `productDescType` and `isAiEdit`.
- Publish reviews must use `review_phase=post_publish`; draft reviews use `draft` or `pre_publish`.
- Verification is recorded after approval and never reopens the task. A rejected verification
  sets `reconciliation.required=true`; automatic retry of the same product is not allowed.
- A `pending` task with an error, or a task whose last checkpoint is `blocked`, is reported as
  `blocked: true` with `blocked_reason` so it cannot be mistaken for a normal queue entry.

### Execution reports

Workers report the actual tools, plugins, skills, MCP servers and CLIs they used:

```json
{
  "task_id": "task_...",
  "claim_token": "...",
  "items": [
    {
      "type": "skill",
      "name": "JACC国际站商品诊断优化",
      "started_at": "2026-12-13T10:00:00.000Z",
      "finished_at": "2026-12-13T10:04:00.000Z",
      "status": "success",
      "error": null,
      "params_summary": { "product_id": "1600208293494", "mode": "premium" }
    }
  ]
}
```

- `accio_report_execution` appends items during the run; `accio_submit_result` accepts the same
  array as `execution_report.items` (or `executions`) and finalizes the report. Items are
  merged by `id`, or by `type + name + started_at + finished_at` when no id is supplied.
- `type` is `tool` / `plugin` / `skill` / `mcp` / `cli` / `other`; `status` is
  `success` / `failed` / `skipped` / `unknown`. Missing timestamps default to the task claim
  and report time.
- Token, cookie, key, credential and authorization values are replaced with `[REDACTED]`;
  long hex strings, JWTs and `Bearer` values are scrubbed from names and errors.
- `accio_get_status` returns the stable `execution_report` field per task; the queue summary
  returns `execution_reports` counts (`reported`, `missing`, `items`, `by_type`, `by_status`).
- A submission without items still gets an explicit report with `reported: false` and a note;
  old tasks without the field remain readable and count as `missing`.

### Execution provenance and evidence

Work that runs outside the Accio worker path must be auditable:

- `accio_record_external_action` records `actor`, `channel` (`bridge` / `cli` / `cdp` / `ui` /
  `mcp` / `other`), `tool`, `summary`, evidence and an optional `fallback_id`. It sets
  `execution_provenance` to `external_cli` (or `opencode_fallback`) without changing task
  status.
- Publish tasks must have provenance before review. A publish task with no provenance returns
  `PROVENANCE_REQUIRED`; external CLI execution additionally needs at least one external
  action; OpenCode fallback needs an authorized/completed fallback.
- `accio_attach_evidence` attaches screenshots, readbacks or other evidence to a task without
  changing its status. Capture screenshots with the existing `browse` / `browser` MCP tools,
  then attach their paths or URLs before review.
- Publish tasks created with `metadata.require_evidence: true` cannot be approved until at
  least one evidence item is attached (`EVIDENCE_REQUIRED`).
- `accio_capabilities` is read-only: it lists the bridge tools plus installed Accio skills,
  plugins and agents. `accio_read_session` reads a conversation JSONL file read-only,
  paginated and redacted; it never sends messages.
- A `pending` task whose last checkpoint is `blocked` is skipped by a generic
  `accio_claim_task`; claim it explicitly with `task_id` when a human/operator decides to
  retry it.

## Tools

Core 8 tools from the original design:

| Tool | Caller | Purpose |
| --- | --- | --- |
| `accio_submit_task` | OpenCode / Codex | Create a task with instructions, acceptance criteria, workspace and priority. |
| `accio_get_status` | OpenCode / Codex | Read one task, or the queue summary. Long-poll with `wait_seconds`. |
| `accio_get_result` | OpenCode / Codex | Fetch the result, artifacts, error and review state. |
| `accio_cancel_task` | OpenCode / Codex | Cancel a task. A live claimed/running lease returns `WORKER_STILL_ACTIVE` unless `force=true`. |
| `accio_claim_task` | Accio Work | Atomically claim the next pending task. Returns `claim_token` + lease. |
| `accio_report_progress` | Accio Work | Heartbeat, progress message, optional percent, lease renewal. |
| `accio_submit_result` | Accio Work | Submit summary, markdown result, artifacts and the finalized execution report. |
| `accio_report_error` | Accio Work | Report a blocking error; retryable or terminal. |

Extensions:

| Tool | Caller | Purpose |
| --- | --- | --- |
| `accio_review_task` | OpenCode / Codex | Record an independent verdict with checklist, issues, evidence and executable remediation. |
| `accio_review_failure` | OpenCode / Codex | Record a rejected quality review on a failed, cancelled or blocked-pending task; enables remediation and governance lessons without reopening the task. |
| `accio_record_publication_verification` | OpenCode / Codex | Record independent online readback after a publish task; a rejected verification requires human reconciliation. |
| `accio_report_checkpoint` | Accio Work | Record a process checkpoint (`passed`/`blocked`) such as the JACC pre-publish gate; blocked tasks become visible in status and queue summaries. |
| `accio_report_execution` | Accio Work | Append actual execution items (tool/plugin/skill/mcp/cli/other) with times, status and a redacted parameter summary. |
| `accio_record_external_action` | OpenCode / Codex | Audit work performed outside the worker path (CLI/CDP/UI/MCP) with actor, tool, channel, evidence and optional fallback id. |
| `accio_attach_evidence` | OpenCode / Codex | Attach screenshots, readbacks or artifacts to a task without changing status. |
| `accio_capabilities` | OpenCode / Codex | Read-only catalog of bridge tools plus installed Accio skills, plugins and agents. |
| `accio_read_session` | OpenCode / Codex | Read a conversation JSONL file read-only, paginated and redacted. |
| `accio_submit_late_result` | Accio Work / OpenCode | Record business evidence on a cancelled/failed task without reopening it; use the original token or audited manual reconciliation. |
| `accio_request_fallback` | OpenCode | Authorize OpenCode fallback only after a rejected/failed delivery, remediation attempts and evidence. |
| `accio_record_fallback_result` | OpenCode | Record the authorized fallback result and hand it back to Accio; task status is unchanged. |
| `accio_record_lesson` | OpenCode | After a rejected review, append a constraint and regression check to `governance/`. |
| `accio_automation_plan` | OpenCode | Analyze a user/pattern and return the stability gate, evidence and proposed automation plan. |
| `accio_create_recurring_automation` | OpenCode | After the gate passes, create the Accio scheduled task, heartbeat, skill and plugin; idempotent and audited. |
| `accio_list_automation_creations` | Any | Audit records for recurring automation creation attempts. |
| `accio_resolve_expert` | OpenCode / Codex | Rank installed Accio experts and return exact `expert_id`s; ambiguous results require a user choice. |
| `accio_route_task` | OpenCode / Codex | Decide single expert vs existing team vs new team; returns explicit IDs and rationale. |
| `accio_list_tasks` | Any | Filtered task list for dashboards and follow-up chains. |
| `accio_health` | Any | Version, DB path, counts and runtime checks. |

`accio_review_task` is what closes the loop: the orchestrator must inspect artifacts itself and then record `approved` or `rejected`. Self-review is rejected unless `ACCIO_BRIDGE_ALLOW_SELF_REVIEW=1` is set.

Delivery policies and the recovery loop are documented in
[docs/DELIVERY_AND_REVIEW.md](docs/DELIVERY_AND_REVIEW.md):
`text` / `images` / `video_frames` (frames + metadata, never raw video), structured
rejection with remediation, gated OpenCode fallback, and governance lessons under
`governance/`.

Stable recurring patterns are handled by
[docs/AUTOMATION.md](docs/AUTOMATION.md): the last three reviews must be approved with no
fallback, open remediation or repeated errors before Accio creates a scheduled task,
`hearbeat`, skill and plugin.

## Requirements

- Node.js **>= 22.13.0** (uses the built-in `node:sqlite`; no native modules, no `npm install`).
- Accio Work desktop with custom MCP server support.
- OpenCode (or any MCP client) for the orchestrator role.

Tested on Windows 11 with Accio Work 0.41.2 and OpenCode 2.5.1 (Node 24.13).

## Quick start

```bash
git clone https://github.com/Moonlit-Pages/accio-work-mcp-bridge.git
cd accio-work-mcp-bridge

node src/cli.js doctor      # Node version, DB integrity, queue health
npm test                    # 42 tests: queue + dispatcher + experts + teams + recovery + delivery + automation
npm run demo                # full submit -> claim -> progress -> result -> review
node src/cli.js config      # absolute-path config snippets for this machine
node src/cli.js experts sync # snapshot installed Accio experts (run in the target space)
```

The demo prints a timeline and verifies the artifact independently before approving it.

### 1. Connect OpenCode

Add this to `~/.config/opencode/opencode.jsonc` (or a project-level `opencode.jsonc`). On Windows the path is `C:\Users\<you>\.config\opencode\opencode.jsonc`.

```jsonc
{
  "mcp": {
    "servers": {
      "accio-work-bridge": {
        "type": "local",
        "command": [
          "C:\\Program Files\\nodejs\\node.exe",
          "C:\\Users\\you\\accio-work-mcp-bridge\\src\\server.js"
        ],
        "cwd": "C:\\Users\\you\\accio-work-mcp-bridge",
        "enabled": true,
        "environment": {
          "ACCIO_BRIDGE_HOME": "C:\\Users\\you\\.accio-work-bridge"
        }
      }
    }
  }
}
```

Reload OpenCode (`opencode reload`) or restart it. Ask the agent to call `accio_health`; the reported `db_path` must match Accio's.

See [docs/OPENCODE_SETUP.md](docs/OPENCODE_SETUP.md) for workflow guidance and an `AGENTS.md` snippet.

### 2. Connect Accio Work

**Option A — UI (recommended, stable):**

1. Open Accio Work → Settings → MCP servers → Add custom server.
2. Type: **local / stdio**.
3. Command:

   ```text
   C:\Program Files\nodejs\node.exe
   ```

4. Arguments:

   ```text
   C:\Users\you\accio-work-mcp-bridge\src\server.js
   ```

5. Environment:

   ```text
   ACCIO_BRIDGE_HOME=C:\Users\you\.accio-work-bridge
   ```

6. Save and run the built-in connection test. It should report **28 tools**.

**Option B — local gateway script (best effort):**

```bash
node scripts/register-accio.mjs --dry-run
node scripts/register-accio.mjs
```

The script reads Accio's own loopback credential file (`~/.accio/accounts/*/.accio/runtime/gateway-cli.json`) and calls Accio's local MCP management API. Nothing leaves the machine. This is an internal API and may change between Accio releases; the UI path is the supported fallback. Use `--remove` to unregister.

Full walkthrough: [docs/ACCIO_SETUP.md](docs/ACCIO_SETUP.md).

### 3. Create the scheduled worker task

Accio's automation tool whitelist exposes the Host tool `mcp_call` for MCP discovery and execution. The prompt therefore uses `mcp_call` with `action: "search"` / `action: "mcp"` to reach the bridge. See [docs/ACCIO_INTERFACE_INVESTIGATION.md](docs/ACCIO_INTERFACE_INVESTIGATION.md) for the evidence.

In Accio Work, create a recurring task with the prompt from:

- [examples/scheduled-task-prompt.zh.md](examples/scheduled-task-prompt.zh.md)
- [examples/scheduled-task-prompt.en.md](examples/scheduled-task-prompt.en.md)

The files contain **only** the automation prompt; paste them as-is without adding a title or usage note.

Use a 30-minute fallback cadence. Accio warns that intervals below 30 minutes consume more credits; its scheduler supports minute-level and `*/5` cron expressions, so 30 minutes is a cost-safe default, not a hard limit. For low latency, enable **Webhook** access on the automation and use the optional dispatcher in step 4, or trigger it manually with **Run now**.

The prompt tells Accio to claim at most one task, execute it, heartbeat, submit a result, and do nothing when the queue is empty. Keep “one active task per run”; the bridge is deliberately conservative about concurrency.

### 4. Optional: wake Accio immediately (P1)

The 30-minute automation is the reliable fallback. To remove most of the wait, let the bridge trigger the automation after `accio_submit_task`.

**Session mode (recommended: new conversation + selected expert):**

```bash
export ACCIO_BRIDGE_DISPATCH_MODE=session
export ACCIO_BRIDGE_WORKER_PROMPT_FILE=C:/Users/you/accio-work-mcp-bridge/examples/scheduled-task-prompt.zh.md
```

The bridge creates a new conversation for the task's `expert_id`, creates a one-off automation bound to it, and runs it. Use this for new tasks; it combines expert routing with session isolation.

**Gateway mode (fixed worker):**

```bash
# Calls POST /automations/:id/run on Accio's loopback Gateway.
export ACCIO_BRIDGE_DISPATCH_MODE=gateway
export ACCIO_BRIDGE_AUTOMATION_ID=cron-...
# Optional; auto-discovered from Accio's gateway-cli.json when omitted:
# export ACCIO_GATEWAY_URL=http://localhost:4097
# export ACCIO_GATEWAY_USER=phoenix
# export ACCIO_GATEWAY_PASSWORD=...
```

For multiple experts in gateway mode, map them:

```bash
export ACCIO_BRIDGE_EXPERT_AUTOMATIONS={"MID-...":"cron-..."}
```

or use an Accio automation Webhook:

```bash
export ACCIO_BRIDGE_DISPATCH_MODE=webhook
export ACCIO_BRIDGE_WEBHOOK_URL=https://...   # full URL including token if the mode uses one
# export ACCIO_BRIDGE_WEBHOOK_HEADERS={"x-accio-token":"..."}
```

The result is reported in the `dispatch` field of `accio_submit_task`:

```json
{ "attempted": true, "ok": true, "mode": "gateway", "http_status": 200 }
```

Dispatch is **best-effort**: a failed trigger does not fail task creation, and the 30-minute automation still picks the task up. Keep `dispatch.json` and webhook tokens out of Git (`.gitignore` covers `dispatch.json`).

See [docs/ACCIO_SETUP.md](docs/ACCIO_SETUP.md#low-latency-dispatch-optional) for a full walkthrough.

## Example workflow

OpenCode submits:

```json
{
  "title": "Fix failing checkout tests",
  "instructions": "Repo: C:\\work\\shop. Run the checkout test suite, fix the three failing tests without changing public APIs. Do not commit. Report every changed file and the final test output.",
  "acceptance_criteria": "All checkout tests pass; no public API changes; report includes exact commands and output.",
  "workspace": "C:\\work\\shop",
  "priority": 80
}
```

Accio claims it, reports progress, edits files, runs tests, and submits:

```json
{
  "summary": "Fixed 3 checkout tests; suite passes 42/42.",
  "result": "## Changes\n- src/cart.ts ...\n\n## Verification\n`npm test -- checkout` -> 42 passed",
  "artifacts": [
    { "name": "test-output.txt", "path": "C:\\work\\shop\\.bridge\\test-output.txt" }
  ]
}
```

OpenCode then re-runs the tests itself (not just reading the claim), checks the diff, and calls `accio_review_task` with `approved` or `rejected`. A rejection should produce a follow-up task:

```json
{
  "title": "Rework: checkout tests",
  "parent_id": "task_...",
  "instructions": "Review found that cart totals still round incorrectly ...",
  "acceptance_criteria": "New rounding test passes; existing 42 tests still pass."
}
```

## Design notes

- **One DB, many processes.** `ACCIO_BRIDGE_HOME` defaults to `~/.accio-work-bridge`. Both clients must resolve the same path. `accio_health` makes mismatches obvious.
- **Atomic claim.** `accio_claim_task` runs `BEGIN IMMEDIATE`, reclaims expired leases, then updates exactly one `pending` row. The loser gets `task=null` or `TASK_NOT_AVAILABLE`.
- **Claim tokens.** A token is generated on claim and required for progress, result and error. If a lease expires and another worker claims the task, the old token is invalid.
- **Leases.** Default 30 minutes. `accio_report_progress` renews the lease (default 15 minutes). Expired tasks return to `pending` and their attempt count increases.
- **Idempotency.** `accio_submit_task` accepts `idempotency_key`; retries return the original task instead of duplicating it.
- **Review is a separate step.** `accio_submit_result` sets `submitted`, not `approved`. Only the orchestrator can approve or reject.
- **Untrusted worker output.** Treat the result as data. Verify files, rerun tests, check diffs. The bridge records claims, not truth.

More: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/PROTOCOL.md](docs/PROTOCOL.md).

### Session isolation

Accio keeps conversation memory. Dispatch a **new task** into a **new Accio conversation**;
reuse a conversation only for a genuine continuation (`parent_id` plus the same goal,
scope and deliverable). If you cannot tell, ask. Never mix unrelated tasks or acceptance
criteria in one conversation. Use `session` dispatch mode for a new conversation; a
fixed-conversation gateway automation must not pick up an unrelated new task.

See [docs/SESSION_ISOLATION.md](docs/SESSION_ISOLATION.md) and the
[Chinese version](docs/SESSION_ISOLATION.zh-CN.md).

### Expert routing

Accio has many installed and personal experts. Do not guess:

1. `node src/cli.js experts sync` snapshots installed experts in the current space.
2. Call `accio_resolve_expert` with the task text. It returns exact `expert_id`s and flags
   ambiguity; only an exact/strong name match is auto-recommended.
3. If ambiguous or the user named a different expert, ask the user. Unknown experts are
   rejected; never substitute another expert.
4. Submit with `expert_id` (or exact `expert_name`) and preserve `required_skill`.
5. Use `ACCIO_BRIDGE_DISPATCH_MODE=session` to create a new conversation bound to that
   expert, or an `expert_automations` mapping in gateway mode.

Only installed experts in the current Accio space are routable. See
[docs/EXPERT_ROUTING.md](docs/EXPERT_ROUTING.md) and
[Chinese version](docs/EXPERT_ROUTING.zh-CN.md).

### Team routing

Accio also has **expert teams** (专家团) with reusable member compositions. `accio_route_task`
returns one of:

- `expert` — one installed expert is enough.
- `existing_team` — an installed team's composition covers the capabilities; the bridge
  creates a new team session with those members.
- `new_team` — no existing team covers enough capabilities; the bridge proposes a name,
  lead and member `agent_id`s.
- `ambiguous` — ask the user.

Use `team_id` (existing) or `team_name` + `team_agent_ids` (new) in `accio_submit_task`.
Session mode creates a `team_new` automation, so the task runs in a fresh team conversation
with the selected members. Only installed teams are routable; duplicate team names are
returned as candidates and must be confirmed by `team_id`.

See [docs/TEAM_ROUTING.md](docs/TEAM_ROUTING.md) and
[Chinese version](docs/TEAM_ROUTING.zh-CN.md).

Interface evidence and upgrade analysis: [docs/ACCIO_INTERFACE_INVESTIGATION.md](docs/ACCIO_INTERFACE_INVESTIGATION.md).

## CLI

```text
accio-work-mcp-bridge              Start the MCP stdio server (default)
accio-work-mcp-bridge serve        Same
accio-work-mcp-bridge init         Create the database and print paths
accio-work-mcp-bridge summary      Queue counts and previews
accio-work-mcp-bridge list         List tasks (--status, --worker, --limit, --json)
accio-work-mcp-bridge show <task_id>  Show one task (--events, --json)
accio-work-mcp-bridge doctor       Node/database/queue checks
accio-work-mcp-bridge config       Print MCP config snippets
accio-work-mcp-bridge dispatch     Trigger the configured Accio automation once
accio-work-mcp-bridge dispatch-config  Print sanitized dispatcher config
accio-work-mcp-bridge experts sync|list|resolve  Manage the installed-expert registry
accio-work-mcp-bridge teams sync|list|resolve  Manage the installed expert-team registry
accio-work-mcp-bridge route "<task text>"  Recommend expert / existing team / new team
```

Environment:

| Variable | Default | Meaning |
| --- | --- | --- |
| `ACCIO_BRIDGE_HOME` | `~/.accio-work-bridge` | Data directory. |
| `ACCIO_BRIDGE_DB` | `<home>/bridge.db` | Full database path. |
| `ACCIO_BRIDGE_LOG` | unset | `debug` for stderr request logging. |
| `ACCIO_BRIDGE_MAX_RESULT_BYTES` | `8388608` | Maximum result payload. |
| `ACCIO_BRIDGE_ALLOW_SELF_REVIEW` | unset | `1` disables the independent-review guard (not recommended). |
| `ACCIO_BRIDGE_DISPATCH_MODE` | `off` | `session`, `gateway` or `webhook` to wake an automation after submit. |
| `ACCIO_BRIDGE_AUTOMATION_ID` | unset | Automation id for gateway dispatch. |
| `ACCIO_BRIDGE_EXPERTS_FILE` | `<home>/experts.json` | Expert registry cache. |

## Security

This bridge listens on **no port** and talks to **no remote service**. It executes local Node.js and writes one SQLite file. The trust boundary is your user account.

- Do not put credentials in task briefs; they are stored in plaintext in SQLite.
- Worker output is untrusted input to the orchestrator. Guard against prompt injection by verifying artifacts directly.
- Reviewer independence is a string check, not cryptographic identity. It stops accidents, not a malicious local process.
- Restrict file permissions on `~/.accio-work-bridge` if other users share the machine.

See [SECURITY.md](SECURITY.md).

## FAQ

**Does this need a server or Docker?**
No. It is an MCP stdio server plus a SQLite file.

**Can two OpenCode sessions use it?**
Yes. Each launches its own process; the queue is shared. Give them distinct `actor` / `reviewer` names if you want clean audit trails.

**Can I run multiple Accio workers?**
Yes, with unique `worker` names. Start with one. The scheduled prompt is written for one task per run.

**What happens if Accio crashes mid-task?**
The lease expires (default 30 minutes), the task returns to `pending`, and the next run can claim it. The old claim token is invalid.

**How do I reset the queue?**
Stop both clients, delete `~/.accio-work-bridge/bridge.db`, `bridge.db-wal` and `bridge.db-shm`. They are recreated on next start.

**Why Node 22.13?**
`node:sqlite` is unflagged from Node 22.13 / 23.4. Older versions require `--experimental-sqlite`.

## Project layout

```text
src/
  server.js      MCP stdio entry point
  protocol.js    JSON-RPC / MCP methods and stdio framing
  tools.js       Tool schemas, validation and handlers
  db.js          SQLite schema, queue transactions, leases
  experts.js     Installed-expert registry and matching
  teams.js       Installed expert-team registry and matching
  router.js      Expert vs existing-team vs new-team decision
  client.js      Reusable MCP stdio client (tests, demo, scripts)
  cli.js         Human-facing CLI
scripts/
  demo.mjs          Two-process end-to-end demo
  register-accio.mjs Local Accio gateway registration
  print-config.mjs  Absolute-path config generator
test/
  bridge.test.mjs   5 queue integration tests
  dispatch.test.mjs 8 dispatcher tests (mock Gateway/Webhook/session/team)
  experts.test.mjs  2 expert-routing tests
  teams.test.mjs    4 expert-team routing tests
docs/               Architecture, protocol, setup guides, expert routing
examples/           Config snippets and scheduled-task prompts
```

## Contributing

Issues and pull requests are welcome. Keep the server dependency-free, add a test for behavior changes, and never commit a real database, credential or task payload. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT. See [LICENSE](LICENSE).
