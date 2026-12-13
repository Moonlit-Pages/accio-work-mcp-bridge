# OpenCode setup

OpenCode (or Codex, or any MCP client) is the orchestrator: it submits tasks, watches progress, fetches results and performs the independent review.

## 1. Add the MCP server

Global config: `~/.config/opencode/opencode.jsonc`
Windows: `C:\Users\<you>\.config\opencode\opencode.jsonc`

Project config: `opencode.jsonc` in the project root (takes precedence for that project).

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

Get the exact paths from:

```bash
node src/cli.js config
```

Use the `opencode` object from that output. Do not guess the Node path if you have multiple Node installations.

## 2. Reload

```bash
opencode reload
```

or restart OpenCode. The 11 `accio_*` tools should appear. Verify:

```text
Call accio_health.
```

The returned `db_path` must match the path Accio reports.

## 3. Teach the orchestrator the workflow

Agents do better with an explicit procedure. Add a section like this to `AGENTS.md` (global or project-level):

```markdown
## Delegating to Accio Work

Use the `accio-work-bridge` MCP server for work that benefits from a separate
execution session: long test-fix loops, batch file edits, screenshot/UI chores,
or anything you want a second agent to attempt while you keep context.

Procedure:
1. `accio_submit_task` with a self-contained brief:
   - absolute workspace path
   - exact deliverable and constraints
   - concrete acceptance criteria
   - artifact paths the worker must produce
   Never reference "the conversation above"; the worker cannot see it.
2. Poll with `accio_get_status` / `accio_get_result` using `wait_seconds` (up to 110).
3. When status is `submitted`, perform an independent review:
   - read the changed files yourself
   - rerun the tests yourself
   - check every acceptance criterion
   Do not approve based only on the worker's summary.
4. Call `accio_review_task` with a checklist and a comment.
5. If rejected, create a follow-up task with `parent_id` and the concrete defects.

Never call `accio_review_task` from the same identity that claimed the task.
Never put credentials or private context in a task brief.
```

## 4. Orchestrator patterns

### Submit a well-scoped task

```json
{
  "title": "Fix failing checkout tests",
  "instructions": "Repo: C:\\work\\shop. Run `npm test -- checkout`. Fix the failing tests without changing public APIs. Do not commit. Write the full test output to .bridge/test-output.txt and report every changed file.",
  "acceptance_criteria": "All checkout tests pass; no public API changes; .bridge/test-output.txt exists and ends with a passing summary.",
  "workspace": "C:\\work\\shop",
  "priority": 80,
  "metadata": { "repo": "shop", "branch": "main" }
}
```

### Wait efficiently

```text
accio_get_result(task_id, wait_seconds=90)
```

Long-poll returns as soon as the task reaches `submitted`, `approved`, `rejected`, `failed` or `cancelled`. Prefer one 90-second wait over 18 five-second calls.

### Review with evidence

```json
{
  "task_id": "task_...",
  "verdict": "rejected",
  "reviewer": "opencode",
  "comment": "cart.ts still rounds with Math.round; the new test expects banker's rounding. Re-run `npm test -- checkout`; 1 test fails.",
  "checklist": {
    "tests_pass": false,
    "no_api_change": true,
    "artifact_exists": true
  }
}
```

### Rework

```json
{
  "title": "Rework: checkout rounding",
  "parent_id": "task_...",
  "instructions": "Your previous change used Math.round. The acceptance test expects banker's rounding for .5 values. Update the rounding helper, add a regression test, and rerun the full checkout suite.",
  "acceptance_criteria": "New rounding test passes; all 42 existing checkout tests pass.",
  "workspace": "C:\\work\\shop",
  "priority": 90
}
```

## 5. Multiple sessions and subagents

- Each OpenCode session starts its own MCP process. They share the queue safely through SQLite.
- Give sessions distinct `actor` names if you want readable audit logs: `opencode-main`, `opencode-frontend`.
- If you use subagents, decide explicitly which one is allowed to submit and review. A subagent that both submits and reviews the same task will hit `SELF_REVIEW_FORBIDDEN` unless it uses a different reviewer name (not recommended).

## 6. Permissions

If your OpenCode configuration uses permission rules, allow the bridge tools for the orchestrator agent:

```jsonc
{
  "permissions": [
    { "permission": "edit", "pattern": "**", "action": "allow" },
    { "permission": "mcp", "pattern": "accio-work-bridge/*", "action": "allow" }
  ]
}
```

Permission syntax varies by OpenCode version. If the rule is ignored, the tools still work; this section is only about reducing approval prompts.

## 7. Troubleshooting

| Symptom | Fix |
| --- | --- |
| Tools do not appear | Check JSONC syntax, run `opencode reload`, inspect OpenCode logs. |
| `accio_health` reports a different DB | Align `ACCIO_BRIDGE_HOME` with Accio. |
| `TASK_NOT_AVAILABLE` on claim | Another worker won the race; call again or check status. |
| `INVALID_CLAIM_TOKEN` | The lease expired and the task was reclaimed; use the new token. |
| `REVIEW_NOT_ALLOWED` | The task is not `submitted` yet. Fetch status/result first. |
| `SELF_REVIEW_FORBIDDEN` | Use a reviewer name different from the worker that claimed it. |
| `BRIDGE_BUSY` | Retry after a second; keep the DB on a local disk. |

## 8. What not to do

- Do not poll in a tight loop with `wait_seconds: 0`; use long-poll.
- Do not submit a second task to the same worker while the first is active.
- Do not approve a result you have not verified.
- Do not store API keys in `instructions` or `metadata`.
- Do not point two machines at the same database file over a network share; SQLite locking over SMB/NFS is unreliable.
