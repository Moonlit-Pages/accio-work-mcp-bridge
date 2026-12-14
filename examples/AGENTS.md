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

## Delivery and review

- Set the task `delivery` policy when submitting: `text` (default), `images`, or
  `video_frames`.
- For `video_frames`, require extracted image frames plus `delivery_metadata`
  (`frame_count`, `frames[{index,timestamp_seconds,file}]`). Never submit the source video
  as an artifact; raw video artifacts are rejected by the bridge.
- Review every delivery against `acceptance_criteria`. A rejected review must include
  `issues` and executable `remediation` (code, tool call, skill, plugin, MCP, CLI, install,
  GitHub). Include evidence paths/readback values.
- After a rejected review, record a governance lesson with `accio_record_lesson`: a
  constraint and a recheckable regression command. The lesson links the task and rejected
  review event and is written under `governance/`.

## Two-phase publishing

- Never combine draft generation and publication in one task. Use
  `phase: "draft"` first; the worker must not call `product_submit_draft`.
- Review the draft with `review_phase: "draft"` (or `pre_publish`). Approval means the draft
  is safe to publish, not that the product is live.
- Create the publish task with `phase: "publish"` and `approved_task_id`. The bridge refuses
  it unless the draft is `approved`.
- The publish result must include `publication` with `tool`, `result` and a `readback`
  containing `readback_at`; product tasks also need `productDescType` and `isAiEdit`.
- Review the publish result with `review_phase: "post_publish"`, then record an independent
  readback with `accio_record_publication_verification`. If verification is rejected, do not
  retry the same product automatically; resolve `reconciliation` first.
- A `pending` task with `blocked: true` is not normal queue work. Read `blocked_reason`
  before claiming or resubmitting. Workers should call `accio_report_checkpoint` with
  `status: "blocked"` when a gate (for example JACC completeness) fails.
- Failed tasks can be reviewed with `accio_review_failure`; this keeps the failure but
  enables remediation and governance lessons.

## Execution reports

- The worker must report the actual execution items it used: `type` (`tool`, `plugin`,
  `skill`, `mcp`, `cli`, `other`), `name`, `started_at`, `finished_at`, `status`, `error`
  and a minimal `params_summary`.
- Report during the run with `accio_report_execution`, and/or pass
  `execution_report.items` to `accio_submit_result`. Include the exact skill name (for
  example `JACC国际站商品诊断优化`) and publication tools such as `product_submit_draft`.
- Never put tokens, cookies, keys or credentials in names, errors or parameters. The bridge
  redacts obvious secrets, but the worker must still minimize what it sends.
- OpenCode must read `task.execution_report` before approving. Failed or missing tools,
  plugins and skills are review evidence; recurring failures are candidates for a
  governance lesson or an optimization suggestion.

## Provenance and evidence

- Never execute a bridge task outside the worker path without recording it. If you use a
  local CLI, CDP or UI action, call `accio_record_external_action` with actor, channel, tool,
  summary and evidence. Publish tasks without provenance are rejected.
- Capture screenshots with the existing `browse` / `browser` MCP tools, then attach them with
  `accio_attach_evidence` before review. For product publish tasks, set
  `metadata.require_evidence: true` so approval fails until evidence exists.
- Use `accio_capabilities` for a read-only catalog and `accio_read_session` for a read-only,
  redacted conversation transcript. Never use them to send messages or invoke tools.
- A `pending` task whose last checkpoint is `blocked` is not claimable by a generic worker run;
  retry it explicitly with `task_id` only after the blocking condition is resolved.

## Fallback gate

Accio is the default executor. OpenCode may complete a task only after
`accio_request_fallback` authorizes it. The gate requires a rejected/failed delivery, a
rejected review with remediation, at least one documented remediation attempt and evidence.
Record the OpenCode result with `accio_record_fallback_result`; the original task status is
unchanged and the result is handed back to Accio for verification. Never run an Accio task
by default, and never record a fallback result without authorization.

## Recurring automation after stability

When the same user/pattern has delivered high quality repeatedly, use
`accio_automation_plan` first. Creation is allowed only when the latest three reviews are
approved, with no fallback, no open remediation and no repeated errors. Approved publish
tasks must also have a `verified` publication verification; a draft approval alone is not
enough. Then call `accio_create_recurring_automation`; it is idempotent per user+pattern. A
heartbeat is created only for recurring schedules, never for a one-off `at` schedule.
Skill/plugin creation uses the configured automation adapter; an `ADAPTER_NOT_CONFIGURED`
result is a failure, not success. Do not create a recurring automation before the gate passes.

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
