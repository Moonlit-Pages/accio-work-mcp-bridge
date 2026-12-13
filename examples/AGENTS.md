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

## Cancellation and late results

- A foreground shell timeout is not proof that the worker is dead. Check
  `accio_get_status` for the lease, last progress and `claimed_by` before cancelling.
- Do not cancel a `claimed`/`running` task while its lease is valid. The bridge returns
  `WORKER_STILL_ACTIVE`; wait for the lease to expire, for worker progress, or for a worker
  error. Use `force: true` only after the user explicitly cancels or you have confirmed the
  worker process is gone.
- If the business action already completed but the task was cancelled or failed, do **not**
  re-run the action. Record the evidence with `accio_submit_late_result` (original
  `claim_token`, or audited `actor` + `reason` for manual reconciliation). The task stays
  `cancelled`/`failed`; the late result is an addendum, not a status change.
- If `accio_claim_task` returns `WORKER_BUSY`, finish or report the active task first. Do
  not run two tasks concurrently under the same worker identity.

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
alternative; do not silently reuse an old conversation. A fixed-conversation gateway
automation is a wake-up mechanism, not a session factory; use session mode for new tasks.

## Expert routing for Accio Work

Before submitting to `accio-work-bridge`:

1. Call `accio_resolve_expert` with the task's title, goal, platform and key constraints.
2. If `recommended` is non-null and the user did not name another expert, use its exact
   `expert_id`.
3. If `ambiguous` is true, show the candidates and ask the user. Do not guess.
4. If the user names an expert that is missing from the registry, say it is not installed
   in the current Accio space; do not substitute another expert.
5. Preserve any exact skill identifier in `required_skill` and in the task brief.
6. Use `ACCIO_BRIDGE_DISPATCH_MODE=session` for new tasks so the selected expert gets a new
   conversation; gateway mode needs an `expert_automations` mapping.

See `docs/EXPERT_ROUTING.md` for the full policy.

## Team selection for Accio Work

Before submitting a multi-capability task:

1. Call `accio_route_task` (after `accio_resolve_expert` if you need more detail).
2. `decision: "expert"` → submit the recommended `expert_id`.
3. `decision: "existing_team"` → submit the recommended `team_id`. The bridge reuses the
   team's member composition but creates a fresh team session; it does not reuse the old
   conversation.
4. `decision: "new_team"` → confirm the proposed name, lead and `agent_ids`, then submit
   `team_name` + `team_agent_ids` (+ optional `team_lead_agent_id`).
5. `ambiguous` → show the candidates to the user and ask. Do not guess; duplicate team names
   require an explicit `team_id`.

Team tasks require `ACCIO_BRIDGE_DISPATCH_MODE=session`; gateway mode rejects them. See
`docs/TEAM_ROUTING.md`.

See `docs/SESSION_ISOLATION.md` for the full policy and audit checklist.
```

Optional: distinguish sessions in the audit trail.

```markdown
When submitting or reviewing, pass `actor` / `reviewer` = `opencode-main`.
```
