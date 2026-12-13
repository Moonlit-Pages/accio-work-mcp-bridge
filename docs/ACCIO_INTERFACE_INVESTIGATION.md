# Accio Work local Agent interface investigation

**Scope:** the Accio Work desktop client installed on this machine (0.41.2), its local
Gateway, MCP facilities, automations, IM channels, and public documentation.
**Date:** 2026-12-13.
**Mode:** read-only. No Accio job, task, conversation, credential or business record was
created or modified. Local Gateway calls used Accio's own loopback Basic Auth; credentials
are not reproduced here.

The goal was to decide whether the current
[`accio-work-mcp-bridge`](../README.md) should be upgraded, rewritten, or left as-is.

## Executive summary

| Question | Finding |
| --- | --- |
| Public ACP / A2A / REST / SDK for third-party agent scheduling | **No public third-party API found.** Accio's marketing "ACP" means *AI Commerce Protocol*, not *Agent Client Protocol*. A2A appears only as an internal session type in the client bundle. |
| Local Gateway / HTTP / WS / SSE | **Exists and is rich**, but it is an internal loopback API used by Accio's own UI/remote clients. It is not a documented public integration contract. |
| Official MCP support | **Yes.** Custom stdio MCP servers are supported; Accio's own `accio-mcp-cli` manages them. Verified with a live 11-tool server. |
| Automation tool access | **Critical detail:** automation sessions see a Host tool `mcp_call`, not the custom `accio_*` tools directly. The current scheduled-task prompt needed a fix. |
| Webhook / manual trigger | **Supported.** Accio 0.40.0 added webhook-triggered automations and return of execution results. The local Gateway also exposes `POST /automations/:id/run`. |
| Scheduled minimum interval | **Minute-level is supported** (`*/5` cron example, 60 s scheduler poll). The UI warns that intervals below 30 minutes consume more credits; no hard 30-minute floor was found. |
| Existing bridge projects | **No direct equivalent found** on GitHub/npm/PyPI. Existing packages are connectors that expose external services *to* Accio, not task bridges. |
| Current implementation | **Core queue is sound.** Keep Node + SQLite. Needed: prompt fix for `mcp_call`, 30-minute cost-safe default, optional webhook/manual dispatcher. No Python/MCP-SDK rewrite justified. |

## Evidence rules

- A claim marked **verified** has a local file/route, a live read-only response, or an
  official documentation page.
- A claim marked **not found** means the installed bundle and public docs were searched;
  it is not proof that a private or future API cannot exist.
- Route strings come from the bundled `app.asar`. They are implementation evidence, not a
  promise of API stability.
- Automation tool access was verified with a **live automation run** on 2026-12-13:
  Accio 0.41.2 + 国际站生意助手 optimized product `1602019715292` through the bridge.
  The agent used the `accio-mcp-cli` fallback for some calls; both `mcp_call` and the
  CLI path are now documented.

## 1. Official ACP, A2A, REST API, SDK, CLI

### 1.1 What was searched

- Installed bundle: `D:\Program Files\Accio\versions\0.41.2\resources\app.asar`
- Local CLI: `D:\Program Files\Accio\versions\0.41.2\resources\accio-mcp-cli\accio-mcp.mjs`
- Official docs:
  - [Automations Guide](https://www.accio.com/work/documents/en/automations-guide.html)
  - [Release Notes](https://www.accio.com/work/documents/en/changelog.html)
  - [Help Center](https://www.accio.com/wow/doc-help-center.html)
  - [Agent Tools Guide](https://www.accio.com/wow/doc-agent-tools-guide.html)

### 1.2 Findings

- **Agent Client Protocol (ACP):** no such integration point was found. A regex search
  for `Agent Client Protocol`, `agent-client-protocol` and `agent-to-agent` in `app.asar`
  returned no product API. The only `ACP` hit is unrelated; Accio's public marketing uses
  "AI Commerce Protocol (ACP)" for commerce negotiation. It is **not** the ACP agent
  execution protocol.
- **A2A:** one UI string mentions "A2A Session" when describing session-history
  limitations. No public A2A endpoint, agent card, discovery route or SDK was found.
  Treat this as an internal session type, not a usable external API.
- **REST API / SDK:** no public third-party agent-scheduling REST API, OpenAPI document or
  SDK was found. The client contains internal HTTP routes (section 2), but they are not
  documented as a public contract.
- **CLI:** `accio-mcp-cli` is a **local MCP tool client**, not an agent scheduling CLI. Its
  help lists `search`, `toolkit`, `call`, `list` and `server add/update/remove/test/tools/auth`.
  It talks to the desktop Gateway and requires the desktop process (`401` outside it).
- **npm:** `@accio-ai/ecommerce-cli` is an ecommerce automation toolkit.
  `@geoly/accio-mcp`, `@ds-mate/dsmate-mcp`, `sofreight-auth` and similar packages are
  **connectors** that expose an external service to Accio; they do not schedule Accio
  agents or provide a task queue.
- **PyPI:** no relevant `accio-work-mcp`, `accio-mcp` or `accio-work` package was found.

**Conclusion:** there is no verified, public, official agent-to-agent scheduling API.
A custom MCP bridge is the right integration point.

## 2. Local Gateway, HTTP, WebSocket, SSE, IPC, deep link

### 2.1 Verified local endpoints

| Evidence | Result |
| --- | --- |
| `Get-NetTCPConnection -State Listen` | `4097` (all interfaces) and `9236` (loopback) are owned by the Accio process. |
| `~/.accio/accounts/<account>/.accio/runtime/gateway-cli.json` | Accio writes a local Gateway URL, WebSocket URL, auth mode, username, password, relay port and pid. Metadata was inspected; values are not reproduced. |
| `app.asar` route strings | `/mcp/custom/servers`, `/mcp/custom/servers/:name/test`, `/mcp/tools/search`, `/mcp/tools/call`, `/mcp/proxy`, `/automations/*`, `/message/*`, `/local-agent/running-sessions`, `/workspace/*`, `/channels/*`. |
| WebSocket | Client code connects to `<gateway>/websocket/connect?clientId=...` for streaming/session traffic. |
| SSE | The bundle includes EventSource handling with `Accept: text/event-stream`. This is used internally for streaming; no public SSE endpoint documentation was found. |
| Deep link | `app.setAsDefaultProtocolClient(...)` and `accio://` / `enalibaba://` handling exist. This opens the app; it is not an agent task API. |
| Electron IPC | Renderer/main-process IPC exists but is internal to the app. |

Live read-only responses (summarized, no business content):

- `GET /mcp-servers` → custom server `accio-work-bridge`, `status: connected`,
  `transport: stdio`, `toolCount: 11` at investigation time. Current version adds
  `accio_resolve_expert`, so the count is 12.
- `GET /automations` → one disabled collection job; scheduler healthy.
- `GET /automations/status` → `scheduler.running: true`, `pollIntervalMs: 60000`.
- `GET /automations/tools` → 96 tools for automation sessions, including `mcp_call`.

### 2.2 Assessment

The Gateway is a legitimate local control surface, but it is **internal**:

- It uses Accio's own per-run Basic Auth credential.
- Routes and schemas change between releases.
- It is not documented for third-party use.

Using it for a read-only investigation is reasonable. Shipping a public product that
depends on it should be optional and clearly marked best-effort. The UI/custom-MCP path is
the stable contract.

## 3. `accio-mcp-cli`, MCP tool catalog, custom MCP

### 3.1 Verified capabilities

`node .../accio-mcp-cli/accio-mcp.mjs --help` documents:

- `search <keyword> [--server <name>]`
- `toolkit [keyword]`
- `call <tool-name> [--arg val ...]` and `call --server <server> <tool>`
- `server list`, `server add --json-file <path>`, `server update`, `server remove`,
  `server test`, `server tools`, `server auth`
- Custom server config in Claude/Cursor format; local stdio and remote streamable HTTP.

A live custom server test returned:

```json
{
  "connected": true,
  "toolCount": 11
}
```

and the gateway status showed:

```json
{
  "name": "accio-work-bridge",
  "type": "local",
  "source": "custom",
  "enabled": true,
  "status": "connected",
  "transport": "stdio",
  "toolCount": 11,
  "toolDiscoveryStatus": "ready"
}
```

### 3.2 The important automation detail

`GET /automations/tools` returns the tools available to an **automation** session. It
contains **96 entries**, including a generic Host tool:

```json
{
  "name": "mcp_call",
  "description": "Default Host entry for MCP discovery and execution...",
  "parameters": {
    "action": "mcp | search",
    "name": "server-side tool name",
    "arguments": "object",
    "server": "exact MCP server returned by search",
    "keyword": "search filter"
  }
}
```

It does **not** contain `accio_claim_task` or the other bridge tools by name. The
automation agent must use `mcp_call` to discover and invoke them.

This does not change the bridge's tools or SQLite queue. It changes the **prompt** and
documentation. The 1.1.0 prompt now does:

```json
{ "action": "search", "keyword": "accio_claim_task" }
```

once if needed, then:

```json
{
  "action": "mcp",
  "server": "accio-work-bridge",
  "name": "accio_claim_task",
  "arguments": { "worker": "accio-work", "lease_seconds": 1800 }
}
```

## 4. IM channels, Webhook, event triggers

### 4.1 Verified

- `~/.accio/accounts/<account>/channels/feishu` exists; the app bundles channel adapters
  for Feishu/Lark, DingTalk, WeCom, Telegram, Discord and WeChat.
- The official Help Center lists five IM channels: Telegram, Discord, DingTalk, WeChat,
  Lark/Feishu.
- Automation routes include:
  - `GET/POST /automations/:id/webhook-access` — read/manage a task's webhook URL and auth mode.
  - `POST /automations/test-webhook` — simulate a webhook trigger.
  - `POST /automations/:id/run` — run an automation immediately.
- Webhook auth modes: `QUERY_TOKEN`, `HEADER_TOKEN`, `HEADER_SIGNED`, `QUERY_SIGNED`.
- Official release notes 0.40.0: "Scheduled tasks can now be set to the exact minute ...
  automations can be triggered via Webhook and return execution results."
- Official release notes 0.25.0: Team scheduled tasks + Webhook notification support.
- Official release notes 0.19.0: automation results can be sent to DingTalk/Lark/WeCom
  group bots via Webhook.

### 4.2 Assessment

Webhook-triggered automation is the best low-latency upgrade path:

- It is officially documented (not just an internal route).
- It avoids polling every few minutes and the associated credit warning.
- The webhook secret is managed by Accio; the bridge should never store or print it.

IM channels are useful for notifications and human-in-the-loop, but they are not a
replacement for the task queue: they lack claim tokens, leases, structured artifacts and
idempotency.

## 5. Scheduled tasks: interval and external claim

### 5.1 Verified

- Local state: `~/.accio/accounts/<account>/automations/jobs.json`, schema version 2.
- Scheduler status: `pollIntervalMs: 60000` (one-minute tick), `running: true`.
- Schedule kinds found in code/schema: `cron`, `every` (with `everyMs`), `at`, `event`.
- Schedule examples in the bundle: `{ "kind": "cron", "expr": "*/5 * * * *" }` and
  `{ "kind": "in", "inMs": 600000 }`.
- UI string: tasks that run **more often than 30 minutes** are high-frequency and consume
  more credits. This is a warning, not a hard minimum.
- Official release notes 0.41.0: "minute-level frequency".
- Manual external trigger: `POST /automations/:id/run` (local Gateway), plus Webhook.
- Session continuation fields: `sessionHistoryMode` (`conversation` | `message`),
  `target.type` (`conversation`, `team_conversation`, `agent_sticky`, `team_new`), and
  `conversationId` on manual run for non-team targets.

### 5.2 Assessment

- **Minimum interval:** minute-level is supported; a 5-minute cron is a documented example.
  A 30-minute fallback is the cost-safe default.
- **External task claim:** the automation prompt can claim through `mcp_call`; a webhook or
  manual run can wake it immediately. There is no public "claim a bridge task" endpoint in
  Accio itself, but none is needed: the bridge owns the queue.
- **Session continuation:** Accio can keep conversation history per automation. The bridge
  currently models continuation at the task level (`parent_id`), not at the live
  conversation level. This is sufficient for one-shot work; multi-turn rework should use a
  follow-up task.

## 6. Existing bridge projects

GitHub API search (2026-12-13):

| Query | Result |
| --- | --- |
| `accio mcp bridge` | 1 repository: our `Moonlit-Pages/accio-work-mcp-bridge`. |
| `accio work mcp` | 9 repositories; mostly "Accio Work-inspired" GenPark skill packs, no task bridge. |
| `accio-work-mcp` | 2 repositories; ours and an unrelated Mercado Livre MCP server. |

npm:

- `@geoly/accio-mcp` — GEOly connector to Accio (stdio-to-HTTP MCP bridge for GEOly).
- `@ds-mate/dsmate-mcp` — DS-Mate connector.
- `@accio-ai/ecommerce-cli` — ecommerce automation toolkit.
- `sofreight-auth`, `esoul-auto-cli`, `yxyl-cli-plugin` — connector/auth helpers.

PyPI: no relevant `accio-work-mcp`, `accio-mcp` or `accio-work` package.

**Conclusion:** no existing project solves the OpenCode ↔ Accio task-queue problem.
Building a bridge is justified; the current one is the only direct implementation found.

## 7. Comparison with the current implementation

| Requirement | Current status | Verdict |
| --- | --- | --- |
| OpenCode submits tasks | `accio_submit_task` + SQLite | Complete |
| Accio claims tasks | `accio_claim_task`, atomic claim, lease | Complete |
| Status persistence | SQLite WAL, event log | Complete |
| Result return | `accio_submit_result` + artifacts | Complete |
| Exception handling | `accio_report_error`, retryable, lease expiry, cancel | Complete |
| Deduplication | `idempotency_key` + unique index | Complete |
| Independent review | `accio_review_task`, self-review guard | Complete |
| Automation tool access | Prompt used direct `accio_*` names | **Gap — fixed in 1.1.0 with `mcp_call` + CLI fallback** |
| Low-latency wake-up | Optional gateway/webhook dispatcher (1.1.0) | Implemented; periodic fallback remains |
| Session continuation | `parent_id` follow-up tasks | Partial by design; live conversation resume not implemented |
| Cost-safe cadence | Docs recommended 10 minutes | **Changed to 30-minute fallback** |
| Official interfaces | Custom MCP (official); gateway script (internal) | Good; keep gateway script optional |
| Python + MCP SDK | Node built-in `node:sqlite`, raw JSON-RPC | **No rewrite needed** |

## 8. Recommendation

### Do not rewrite

The Node.js implementation is:

- verified against Accio 0.41.2 and OpenCode 2.5.1;
- dependency-free, with Node 22/24 CI coverage;
- using SQLite WAL correctly for two-process access;
- already covering dedup, leases, tokens, retries, cancellation and review.

A Python + MCP SDK rewrite would add a runtime and dependencies without improving the
integration. The brief's Python suggestion applies only if a custom bridge is needed; it
does not mandate Python.

### P0 — applied in 1.0.1 / 1.1.0

1. Scheduled-task prompts use `mcp_call` with `action: "search"` / `"mcp"`, with a
   `bash` + `accio-mcp-cli` fallback if the Host tool is not exposed.
2. Documentation recommends a 30-minute fallback and explains the credit warning.
3. README/Docs distinguish the official custom-MCP path from the internal Gateway helper.
4. Prompt files contain only the execution body, so Accio does not mistake a usage header
   for a request to create another automation.

### P1 — implemented in 1.1.0

The bridge now supports an optional low-latency dispatcher:

- `ACCIO_BRIDGE_DISPATCH_MODE=gateway` calls Accio's local
  `POST /automations/:id/run` with the loopback credential.
- `ACCIO_BRIDGE_DISPATCH_MODE=webhook` posts to the automation webhook URL.
- Failure is best-effort and never fails task creation; the 30-minute cron remains
  the fallback.
- Secrets live in environment variables or `~/.accio-work-bridge/dispatch.json`,
  which is outside Git.

### P2 — session metadata

Add optional `session_id` / `conversation_id` to task metadata and propagate it when
triggering an automation. Keep `parent_id` as the durable rework mechanism. Do not depend
on Accio's internal A2A/remote-command protocol.

### P3 — official compatibility notes

Pin the tested Accio/OpenCode versions in docs and add a "verified on" note when a new
Accio release changes the automation tool list.

## 9. Remaining uncertainty

- Live validation covered one product and one skill (`alibaba-product-optimization`).
  Other skills, team conversations, and store configurations may behave differently.
- The live run used `accio-mcp-cli` as a fallback for parts of the bridge interaction;
  `mcp_call` was available in the automation whitelist but was not consistently selected
  by the model. The prompt now documents both paths.
- Accio's UI may impose account-specific limits below the generic minute-level support.
- The local Gateway is internal; route names can change without notice.
- No public A2A/ACP endpoint was found, but a private or future API cannot be ruled out.

## 10. Reproduction commands (sanitized)

```powershell
Get-Content "D:\Program Files\Accio\active.json"
Get-NetTCPConnection -State Listen | Where-Object { $_.LocalPort -in 4097,9236 }
node "D:\Program Files\Accio\versions\0.41.2\resources\accio-mcp-cli\accio-mcp.mjs" --help
```

Route strings and tool schemas were read from `app.asar` with `rg -a -o`. Live Gateway
responses were read with Accio's own loopback Basic Auth; credential values are omitted.
