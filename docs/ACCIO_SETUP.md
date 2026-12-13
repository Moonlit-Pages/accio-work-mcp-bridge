# Accio Work setup

This guide connects Accio Work as the worker. OpenCode is covered in [OPENCODE_SETUP.md](OPENCODE_SETUP.md).

## Prerequisites

- Accio Work desktop running on the same machine as the bridge.
- Node.js >= 22.13 installed. Accio does not need Node on `PATH`; the config uses an absolute path.
- This repository checked out somewhere stable, for example `C:\Users\you\accio-work-mcp-bridge`.

Get the exact values for your machine:

```bash
node src/cli.js config
```

Use the `accio` object from that output. It contains the absolute Node executable, server entry and data directory.

## Option A: add through the Accio UI (recommended)

Menu labels vary slightly between Accio versions; look for **MCP**, **Connectors** or **自定义 MCP Server** in Settings.

1. Open **Settings → MCP servers**.
2. Choose **Add custom server**.
3. Fill in:
   - **Name:** `accio-work-bridge`
   - **Type:** Local / stdio
   - **Command:** `C:\Program Files\nodejs\node.exe` (use the `node` value from `config`)
   - **Arguments:** `C:\Users\you\accio-work-mcp-bridge\src\server.js`
   - **Environment:**
     ```
     ACCIO_BRIDGE_HOME=C:\Users\you\.accio-work-bridge
     ```
4. Save and run **Test connection**.
5. Expect **11 tools** and a connected status.

If your Accio version has only a single “command” field, enter:

```text
"C:\Program Files\nodejs\node.exe" "C:\Users\you\accio-work-mcp-bridge\src\server.js"
```

## Option B: register through Accio's local gateway

Accio exposes a loopback-only gateway for its own UI. The helper script reads Accio's own credential file and calls the MCP management endpoints. Nothing leaves the machine.

```bash
node scripts/register-accio.mjs --dry-run   # inspect the payload first
node scripts/register-accio.mjs             # create or update
node scripts/register-accio.mjs --remove    # unregister
```

Expected output ends with:

```json
{
  "connected": true,
  "toolCount": 11
}
```

Notes:

- The credential file is `~/.accio/accounts/*/.accio/runtime/gateway-cli.json`, created by Accio. The script never copies it into the repository.
- This is an **internal** API, not a public Accio interface. A future Accio release may change it. The UI path is the supported fallback.
- If the script reports `401`, start Accio Work and retry; the gateway credential rotates per app start.
- If Accio is installed for multiple accounts, the script picks the most recently created gateway credential. Use `ACCIO_GATEWAY_URL` to override the URL if needed.

## Verify the connection

### From Accio

Ask the Accio agent in a normal chat:

```text
Call the accio_health tool and show the result.
```

In an automation session, use the Host wrapper instead:

```json
{ "action": "mcp", "server": "accio-work-bridge", "name": "accio_health", "arguments": {} }
```

The response must include:

```json
{
  "status": "ok",
  "db_path": "C:\\Users\\you\\.accio-work-bridge\\bridge.db"
}
```

### From OpenCode

Call `accio_health` there too. Both `db_path` values must match. If they differ, one side is using a different `ACCIO_BRIDGE_HOME`.

### From a terminal

```bash
node src/cli.js doctor
node src/cli.js summary
```

## Create the scheduled worker task

### Session isolation first

Accio keeps conversation memory. Before configuring or triggering the worker:

- **New task:** create a **new conversation** with the target agent (for example
  国际站生意助手) and create/bind the automation or run the prompt there. Do not reuse an
  old conversation just because the agent/store match.
- **Continuation:** reuse the same conversation only with a `parent_id` and the same goal,
  scope and deliverable.
- **Uncertain:** ask the user. Do not guess.

A dispatcher automation bound to a fixed conversation is a wake-up mechanism, not a
session factory. Do not let it claim an unrelated new task. If you cannot create a new
conversation, report the limitation and the alternative instead of silently reusing the old
one. Full policy: [SESSION_ISOLATION.md](SESSION_ISOLATION.md).

The worker is driven by an Accio recurring task. Each run is a short, bounded agent session.

1. In Accio Work, open **Scheduled tasks / 定时任务**.
2. Create a task with a **30-minute fallback cadence**. Accio supports minute-level schedules and `*/5` cron, but warns that intervals below 30 minutes consume more credits. Use a webhook trigger or **Run now** for low latency.
3. Paste the prompt from [examples/scheduled-task-prompt.zh.md](../examples/scheduled-task-prompt.zh.md) or [examples/scheduled-task-prompt.en.md](../examples/scheduled-task-prompt.en.md). The file contains **only** the automation prompt; do not prepend a title or usage note, or the agent may interpret it as a request to create another scheduled task.
4. Automation sessions reach custom MCP tools through the Host tool `mcp_call`, not by direct `accio_*` tool names. The prompt performs `mcp_call {action:"search", keyword:"accio_claim_task"}` once, then `mcp_call {action:"mcp", server:"accio-work-bridge", name:"...", arguments:{...}}`. If `mcp_call` is unavailable, the same prompt allows `bash` + `accio-mcp-cli call --server accio-work-bridge ...`.
5. Run it once manually. With an empty queue it should claim `task: null` and stop.

Recommended settings:

| Setting | Value | Why |
| --- | --- | --- |
| Cadence | 30 minutes | Cost-safe fallback; Accio warns below 30 minutes. |
| Immediate trigger | Webhook or Run now | Avoids waiting for the next slot; webhook is supported since Accio 0.40.0. |
| Tasks per run | 1 | Keeps leases and artifact review simple. |
| Approval mode | Ask for risky actions, auto-allow bridge reads | The bridge is read-mostly for the orchestrator; worker actions still need normal Accio approvals. |
| Workspace | The path in the task brief | Prevent accidental edits outside the intended repo. |

### Low-latency dispatch (optional)

The automation's periodic schedule is the fallback. To wake it immediately after
`accio_submit_task`, configure one of two dispatch modes.

**Gateway mode (recommended for this desktop):**

```bash
export ACCIO_BRIDGE_DISPATCH_MODE=gateway
export ACCIO_BRIDGE_AUTOMATION_ID=cron-...
# Optional overrides. When omitted, the bridge reads Accio's local
# ~/.accio/accounts/*/.accio/runtime/gateway-cli.json.
# export ACCIO_GATEWAY_URL=http://localhost:4097
# export ACCIO_GATEWAY_USER=phoenix
# export ACCIO_GATEWAY_PASSWORD=...
```

The bridge calls `POST /automations/:id/run` with Accio's loopback Basic Auth.

**Webhook mode:**

```bash
export ACCIO_BRIDGE_DISPATCH_MODE=webhook
export ACCIO_BRIDGE_WEBHOOK_URL=https://...
# For HEADER_TOKEN mode:
# export ACCIO_BRIDGE_WEBHOOK_HEADERS={"x-accio-token":"..."}
# export ACCIO_BRIDGE_WEBHOOK_BODY={"event":"wake"}
```

The webhook URL/token are managed by Accio (automation → Webhook access). Do not
commit them. A local config file is also supported:

```text
~/.accio-work-bridge/dispatch.json
```

```json
{
  "mode": "gateway",
  "automation_id": "cron-...",
  "gateway_url": "http://localhost:4097",
  "gateway_username": "phoenix",
  "gateway_password": "local-only"
}
```

The `accio_submit_task` response includes:

```json
{
  "dispatch": {
    "attempted": true,
    "ok": true,
    "mode": "gateway",
    "automation_id": "cron-...",
    "http_status": 200,
    "duration_ms": 42
  }
}
```

Dispatch is best-effort: a failure is reported but task creation still succeeds,
and the periodic automation remains the fallback. Test without creating a task:

```bash
node src/cli.js dispatch-config
node src/cli.js dispatch
```

### What the prompt enforces

- Reach the bridge through `mcp_call` and confirm the server name if discovery is ambiguous.
- Claim exactly one task, or stop when `task: null`.
- Never invent a task or a result.
- Send a heartbeat every few minutes for long work.
- Submit a concrete summary, markdown result and artifact paths.
- Use `accio_report_error` with `retryable: true` for transient failures, `false` for real blockers.
- Never call `accio_review_task`; review belongs to the orchestrator.

### Handling long jobs

The default lease is 30 minutes. If a job can run longer, either:

- call `accio_report_progress` at least every 20 minutes (recommended), or
- claim with a larger `lease_seconds` (up to 24 hours).

If Accio crashes, the lease expires and the task returns to `pending`. The next scheduled run can claim it again. The old `claim_token` is invalid, so a zombie session cannot submit over the new attempt.

### Cancellation

If OpenCode cancels a task while Accio is working, the worker discovers it on its next `accio_report_progress` or `accio_submit_result` call: the call fails with `TASK_NOT_ACTIVE`. The prompt instructs the worker to stop immediately in that case.

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `connected: false` | Wrong Node path or server path | Run the exact command from `node src/cli.js config` in a terminal. |
| `toolCount: 0` | Server started but failed during initialization | Run `node src/server.js` manually and check stderr; or `node src/cli.js doctor`. |
| Tools exist but `db_path` differs from OpenCode | Different `ACCIO_BRIDGE_HOME` | Use the same absolute path in both configs. |
| `accio_claim_task` always returns `null` | Queue is empty, or all tasks are claimed/submitted | Check `accio_get_status` from OpenCode. |
| `BRIDGE_BUSY` repeatedly | Another process holds a long write, or the DB is on a slow network drive | Keep the DB on a local disk; retry. |
| `SELF_REVIEW_FORBIDDEN` | Reviewer name equals worker name | Use a distinct `reviewer`, for example `opencode`. |
| Accio update loses the server | Custom config was reset | Re-run `node scripts/register-accio.mjs` or re-add in the UI. |
| Gateway script 401 | Accio not running, or credential rotated | Start/restart Accio and retry; fall back to the UI. |

## Security notes

- The Accio worker can read task briefs stored in SQLite. Do not put secrets in briefs.
- Worker output is untrusted. The orchestrator must verify artifacts, not just read the summary.
- The bridge itself does not grant shell access. Accio's own approvals and sandbox still apply to the commands the worker runs.
- Keep `ACCIO_BRIDGE_HOME` inside your user profile. Do not place the database in a synced or shared folder.
