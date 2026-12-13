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
```

Optional: distinguish sessions in the audit trail.

```markdown
When submitting or reviewing, pass `actor` / `reviewer` = `opencode-main`.
```
