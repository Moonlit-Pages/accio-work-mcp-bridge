# AGENTS.md snippet for the orchestrator

Copy this section into your global or project-level `AGENTS.md` so OpenCode follows the intended workflow.

```markdown
## Delegating to Accio Work

Use the `accio-work-bridge` MCP server for work that benefits from a separate
execution session: long test-fix loops, batch file edits, screenshot/UI chores,
or anything you want a second agent to attempt while you keep context.

Procedure:

1. Submit with `accio_submit_task`. The brief must be self-contained:
   - absolute workspace path
   - exact deliverable and constraints
   - concrete acceptance criteria
   - artifact paths the worker must produce
   Never reference "the conversation above"; the worker cannot see it.
2. Poll with `accio_get_status` / `accio_get_result` using `wait_seconds`
   (up to 110) instead of a tight loop.
3. When status is `submitted`, review independently:
   - read the changed files yourself
   - rerun the tests yourself
   - check every acceptance criterion
   Do not approve based only on the worker's summary.
4. Call `accio_review_task` with a checklist and a concrete comment.
5. If rejected, create a follow-up task with `parent_id` and the defects.

Never approve without verification. Never put credentials in a task brief.
Never review a task claimed by the same identity.

## Session isolation for Accio Work

Before dispatching, classify the request:

- **New task** (new goal, new deliverable, no `parent_id`, different product/repo/topic):
  create a **new Accio conversation** first. Do not dispatch into an existing conversation.
- **Continuation** (same `parent_id`, same goal/scope/deliverable, rework/retry/publish):
  reuse the same conversation.
- **Uncertain**: ask the user before dispatching. Do not silently reuse or silently create.

Never put unrelated tasks or independent acceptance criteria in one conversation.
Preserve identifiers, paths, commands and `@file` references exactly.

If a new conversation cannot be created, state the limitation and the recommended
alternative; do not silently reuse an old conversation. A fixed-conversation dispatcher
automation is a wake-up mechanism, not a session factory.

See `docs/SESSION_ISOLATION.md` for the full policy and audit checklist.
```

Optional: distinguish sessions in the audit trail.

```markdown
When submitting or reviewing, pass `actor` / `reviewer` = `opencode-main`.
```
