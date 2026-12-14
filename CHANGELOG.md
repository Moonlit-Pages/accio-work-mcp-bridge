# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.3.0] - 2026-12-14

### Added

- Execution provenance and external action audit: `accio_record_external_action` records
  work performed outside the Accio worker path, with actor, channel, tool, time, evidence and
  an optional fallback id. Publish reviews require provenance (`PROVENANCE_REQUIRED`).
- `accio_attach_evidence` attaches screenshots, readbacks and artifacts to a task without
  changing status. Publish tasks with `metadata.require_evidence=true` require evidence
  (`EVIDENCE_REQUIRED`).
- `accio_capabilities` read-only catalog: bridge tools plus installed Accio skills, plugins
  and agents.
- `accio_read_session` read-only, paginated, redacted conversation JSONL reader.
- Blocked checkpoint tasks are skipped by generic claims; explicit `task_id` retry is still
  possible.
- Tests for provenance gates, external actions, evidence attachment, blocked claims,
  capability catalog and session reading.

### Changed

- Schema version 7 adds `execution_provenance`, `execution_channel`,
  `external_actions_json` and `evidence_json`; migration is additive and idempotent.
- Tool count is 28.
- `accio_claim_task` records `worker` provenance and skips checkpoint-blocked tasks.
- `accio_record_fallback_result` records `opencode_fallback` provenance.

## [1.2.4] - 2026-12-13

### Fixed

- Execution reports no longer duplicate items that were reported during the run and
  resubmitted at completion without an `id`. Items without an `id` are now merged by
  `type + name + started_at + finished_at`, so the final report keeps one entry per call.
- Distinct calls to the same tool at different times are still kept separate.
- Added regression tests for automatic deduplication and same-tool/different-time items.

## [1.2.3] - 2026-12-13

### Added

- Structured execution reports: workers record the actual `tool`, `plugin`, `skill`, `mcp`,
  `cli` and `other` items used by a task, with name, start/end time, status, error summary
  and a minimal parameter summary.
- `accio_report_execution` appends items during a run; `accio_submit_result` accepts
  `execution_report.items` (or `executions`) and finalizes the report. Items are merged and
  deduplicated by `id`.
- `accio_get_status` returns the stable `execution_report` field per task; the queue summary
  returns `execution_reports` counters (`reported`, `missing`, `items`, `by_type`,
  `by_status`).
- Secret redaction for execution names, errors and parameters: tokens, cookies, keys,
  credentials and authorization values become `[REDACTED]`; long hex strings, JWTs and
  `Bearer` values are scrubbed.
- Tests for report generation, incremental reporting, finalization, redaction, validation,
  queue summaries, review visibility and v5→v6 legacy compatibility.

### Changed

- Schema version 6 adds `execution_json`; the migration is additive and idempotent and keeps
  `blocked_reason`, `phase` and `verification_json` intact.
- A submission without execution items stores `reported: false` with a note instead of
  omitting the field; legacy tasks remain readable with `execution_report: null`.

## [1.2.2] - 2026-12-13

### Added

- Two-phase publishing: `phase: "draft"` generates and reviews a draft without publishing;
  `phase: "publish"` requires an approved draft (`PUBLISH_PARENT_NOT_APPROVED`), forces
  `publish_required=true` and records `approved_task_id`.
- Structured publication evidence on `accio_submit_result` (`publication.tool`,
  `publication.result`, `publication.readback`). Publish tasks without it return
  `PUBLICATION_EVIDENCE_REQUIRED`; drafts cannot submit it
  (`PUBLICATION_NOT_ALLOWED_IN_DRAFT`).
- `review_phase` for `accio_review_task` (`draft`, `pre_publish`, `post_publish`, `final`)
  with per-phase validation, so draft approval and live publication approval are distinct.
- `accio_record_publication_verification`: independent online readback after a publish
  review. A rejected verification sets `reconciliation.required=true`; creating another
  publish task for the same product returns `RECONCILIATION_REQUIRED` until it is resolved.
- `accio_review_failure`: rejected quality review for failed, cancelled or blocked-pending
  tasks. Keeps the task status but enables remediation, governance lessons and
  `source: "failure_review"`.
- `accio_report_checkpoint`: worker checkpoints (`passed`/`blocked`) such as the JACC
  pre-publish gate. Blocked tasks expose `blocked: true`, `blocked_reason` and the last
  checkpoint in `accio_get_status`, `accio_list_tasks` and the queue summary.
- Automation gate: approved publish tasks require `verification.status=verified`; otherwise
  `PUBLICATION_NOT_VERIFIED` blocks recurring automation.
- Tests covering the draft/publish gate, publication evidence validation, review phases,
  verification/reconciliation, blocked visibility, failure review and the automation gate.

### Changed

- `pending` tasks with an error are reported as blocked instead of indistinguishable queue
  entries.
- Schema version 5 adds publication, verification, reconciliation, checkpoint and phase
  columns; migration remains additive and idempotent.

## [1.2.1] - 2026-12-13

### Added

- Delivery policies for `text`, `images` and `video_frames`. Video delivery requires
  extracted image frames plus `delivery_metadata`; raw video artifacts are rejected with
  `VIDEO_ARTIFACT_FORBIDDEN`.
- `scripts/extract-video-frames.mjs` for deterministic ffmpeg frame extraction and
  `frames.json` metadata. It never copies the source video to the output directory.
- Structured reviews: `issues`, `evidence`, `remediation` and `quality`. A rejected review
  now requires executable remediation.
- Gated OpenCode fallback: `accio_request_fallback` and `accio_record_fallback_result`.
  Fallback requires a rejected/failed delivery, remediation attempts and evidence; the
  original task status is unchanged and the result is handed back to Accio.
- Governance closure: `accio_record_lesson` appends constraints and regression checks to
  `governance/lessons.jsonl`, `governance/CONSTRAINTS.md` and `governance/REGRESSION.md`.
- End-to-end delivery/review/fallback/governance tests, including ffmpeg frame extraction
  when ffmpeg is available.
- Stable recurring automation gate: `accio_automation_plan`,
  `accio_create_recurring_automation` and `accio_list_automation_creations`. Creation
  requires the last 3 approved reviews, no fallback, no open remediation and no repeated
  errors; it is idempotent per user/pattern.
- Accio automation adapter: scheduled task/heartbeat through the local gateway, with an
  HTTP adapter (`ACCIO_BRIDGE_AUTOMATION_ADAPTER_URL`) for scheduled task, heartbeat, skill
  and plugin creation and audited failure reporting.
- Session isolation policy (`docs/SESSION_ISOLATION.md`, Chinese version) and an
  orchestrator `AGENTS.md` snippet: new tasks get a new Accio conversation, only genuine
  continuations reuse a conversation, and uncertain requests require user confirmation.
- Documented that fixed-conversation dispatcher automations are wake-up mechanisms, not
  session factories, and must not claim unrelated new tasks.
- `accio_submit_late_result`: record business evidence on a `cancelled`/`failed` task
  without reopening it. Supports the original claim token or audited manual reconciliation
  (`actor` + `reason`), and is idempotent for the same payload.
- `accio_cancel_task` protects a live claim: a `claimed`/`running` task with an unexpired
  lease returns `WORKER_STILL_ACTIVE` unless `force=true`.
- `accio_claim_task` enforces one active task per worker and returns `WORKER_BUSY` instead
  of allowing a duplicate automation run to claim a second task.
- Cancellation audit data now includes previous status/worker/attempt, lease expiry,
  remaining lease, last progress time, a claim-token fingerprint and whether the cancel was
  forced.
- Incident report: `docs/INCIDENT_2026-12-13_CLAIM_TOKEN.md`.

### Fixed

- Team resolver now preserves `match_reasons`, so an exact team name is auto-recommended
  even when the team covers only part of the detected capabilities.
- Team session dispatch now sends `mode: "legacy"` in the `team_new` target. Accio's
  gateway target normalizer requires an explicit team mode and otherwise rejects the
  whole automation with `target is required`.
- `accio_report_progress` now renews the lease to the same 30-minute default as
  `accio_claim_task` (previously 15 minutes), and returns the new `lease_seconds` and
  `lease_expires_at`. Progress does not rotate the claim token.

## [1.2.0] - 2026-12-13

### Added

- Installed-expert registry and routing:
  - `accio_resolve_expert` ranks installed Accio experts with exact `expert_id`s.
  - Only exact/strong name matches are auto-recommended; keyword-only matches are
    ambiguous and require a user choice.
  - `accio_submit_task` accepts `expert_id`, `expert_name` and `required_skill`; unknown
    experts are rejected instead of silently substituted.
  - Task metadata records `expert_id`, `expert_name`, `expert_agent_type` and
    `required_skill`.
- `session` dispatcher mode: creates a new Accio conversation bound to the selected expert,
  creates a one-off automation for that conversation, and runs it. This combines expert
  routing with session isolation.
- Gateway mode supports `expert_automations` mappings and refuses to run a fixed automation
  for a different selected expert.
- Expert-team registry and routing:
  - `accio_route_task` decides between one expert, an existing team's composition, or a
    newly composed team.
  - `accio_submit_task` accepts `team_id`, `team_name`, `team_agent_ids` and
    `team_lead_agent_id`; expert/team conflicts and unknown teams are rejected.
  - Session mode creates a fresh `team_new` conversation from the selected team's member
    composition; it does not reuse the old team conversation.
- CLI: `experts sync`, `experts list`, `experts resolve`, `teams sync`, `teams list`,
  `teams resolve`, `route`.
- Expert and team routing docs and tests (19 total).

## [1.1.0] - 2026-12-13

### Added

- Optional low-latency dispatcher after `accio_submit_task`:
  - `gateway` mode calls Accio's local `POST /automations/:id/run` using the
    loopback Gateway credential, or explicit `ACCIO_GATEWAY_*` variables.
  - `webhook` mode posts to an Accio automation webhook URL with optional headers/body.
  - Dispatch is best-effort: a trigger failure never fails task creation, and the
    30-minute automation remains the fallback.
- `accio_submit_task` now returns a `dispatch` object with `attempted`, `ok`, `mode`,
  HTTP status and error (when any).
- CLI commands `dispatch` and `dispatch-config`.
- Six dispatcher tests, including an MCP submit-to-trigger integration test.
- `examples/dispatcher.env.example` and `examples/dispatch.json.example`.
- Scheduled-task prompt files now contain only the execution body, preventing Accio from
  interpreting a title/usage header as a request to create another automation.
- Live validation with Accio 0.41.2 + 国际站生意助手: product `1602019715292`,
  `productDescType=4`, premium optimization task `303316954`, draft became `productDescType=5`,
  live page unchanged and unpublished; OpenCode independently approved the result.

## [1.0.1] - 2026-12-13

### Changed

- Renamed the repository, npm package and CLI to `accio-work-mcp-bridge`.
  The runtime MCP server identifier (`accio-work-bridge`) and default data directory
  (`~/.accio-work-bridge`) remain unchanged for compatibility with existing configs and queues.
- Scheduled-task prompts now reach the bridge through Accio's Host tool `mcp_call`
  (`action: "search"` / `action: "mcp"`), because automation sessions do not expose
  custom `accio_*` tools directly.
- Documentation now recommends a 30-minute fallback cadence (Accio warns below 30 minutes)
  and describes Webhook / Run now as the low-latency trigger.

### Added

- `docs/ACCIO_INTERFACE_INVESTIGATION.md`: read-only investigation of Accio 0.41.2 local
  interfaces, evidence, comparison with the current bridge and a prioritized upgrade plan.

## [1.0.0] - 2026-12-13

### Added

- MCP stdio server with 8 core tools:
  `accio_submit_task`, `accio_get_status`, `accio_get_result`, `accio_cancel_task`,
  `accio_claim_task`, `accio_report_progress`, `accio_submit_result`, `accio_report_error`.
- Extensions: `accio_review_task`, `accio_list_tasks`, `accio_health`.
- Shared SQLite WAL queue with atomic claims, leases and claim tokens.
- Independent review guard (reviewer must differ from the claiming worker).
- Long-polling status/result reads (up to 110 seconds).
- Event log for every task transition.
- Zero-dependency CLI: `init`, `summary`, `list`, `show`, `doctor`, `config`, `serve`.
- Reusable MCP stdio client for tests and scripts.
- Two-process end-to-end demo.
- Accio Work registration helper (best effort, local gateway only).
- OpenCode and Accio setup guides, scheduled-task prompts, architecture and protocol docs.
- Five integration tests, including two independent MCP client processes.
- GitHub Actions test workflow for Node 22 and 24.

[1.2.0]: https://github.com/Moonlit-Pages/accio-work-mcp-bridge/releases/tag/v1.2.0
[1.1.0]: https://github.com/Moonlit-Pages/accio-work-mcp-bridge/releases/tag/v1.1.0
[1.0.1]: https://github.com/Moonlit-Pages/accio-work-mcp-bridge/releases/tag/v1.0.1
[1.0.0]: https://github.com/Moonlit-Pages/accio-work-mcp-bridge/releases/tag/v1.0.0
