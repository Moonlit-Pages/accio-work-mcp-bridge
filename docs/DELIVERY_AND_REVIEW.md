# Delivery, review, fallback and governance

This document covers the delivery/review extensions from 1.2.1, the two-phase publication
lifecycle added in 1.2.2, execution reports added in 1.2.3, and provenance/evidence gates
added in 1.3.0. Existing tools are unchanged; the new tools are additive (28 tools total).

## Delivery policy

`accio_submit_task` accepts an optional `delivery` object:

```json
{
  "kind": "text | images | video_frames",
  "frame_count": 6,
  "frame_format": "jpg",
  "metadata_required": true,
  "min_images": 1
}
```

- `text` (default): text/markdown delivery. Images are allowed; raw video is not.
- `images`: at least `min_images` image artifacts (default 1).
- `video_frames`: at least `frame_count` extracted image artifacts plus frame metadata.
  The source video must not be delivered as an artifact.

Every submission (`accio_submit_result`, `accio_submit_late_result`,
`accio_record_fallback_result`) is validated against the task policy. Any artifact whose
path/URL/name has a video extension (`.mp4`, `.mov`, `.mkv`, `.webm`, `.avi`, `.m4v`,
etc.) or `video/*` MIME type is rejected with `DELIVERY_POLICY_VIOLATION` and
`VIDEO_ARTIFACT_FORBIDDEN`.

### Video frame metadata

For `video_frames`, pass `delivery_metadata`:

```json
{
  "frame_count": 6,
  "frame_format": "jpg",
  "frames": [
    { "index": 1, "timestamp_seconds": 0.5, "file": "C:\\work\\frames\\frame_0001.jpg" },
    { "index": 2, "timestamp_seconds": 1.5, "file": "C:\\work\\frames\\frame_0002.jpg" }
  ]
}
```

Each frame `file` must match one of the delivered image artifacts. Each frame must include
`timestamp_seconds`. The bridge checks counts and references; it does not decode the video.

### Frame extraction helper

Use `scripts/extract-video-frames.mjs` with `ffmpeg`/`ffprobe` available on PATH:

```bash
node scripts/extract-video-frames.mjs --input source.mp4 --out frames --count 6 --format jpg
```

Outputs `frame_0001.jpg` … and `frames.json`. The source video is **not** copied to the
output directory. Submit the image files plus `frames.json` and the inline
`delivery_metadata`.

## Review

`accio_review_task` records pass/fail plus structured evidence. A rejected review requires
both `issues` and executable `remediation`:

```json
{
  "task_id": "task_...",
  "verdict": "rejected",
  "reviewer": "opencode",
  "comment": "Delivery does not meet the acceptance criteria.",
  "issues": [
    {
      "id": "issue-1",
      "severity": "high",
      "requirement": "Use the approved skill and deliver the artifact.",
      "observed": "Wrong tool, missing artifact.",
      "expected": "Artifact produced by the approved skill.",
      "evidence": "work/task-output.txt"
    }
  ],
  "evidence": ["work/task-output.txt"],
  "remediation": [
    {
      "action": "Use the approved skill instead of the generic one.",
      "kind": "skill",
      "target": "JACC international product diagnosis and optimization",
      "acceptance": "Result names the approved skill and the artifact exists."
    },
    {
      "action": "Install the missing CLI dependency.",
      "kind": "cli",
      "command": "winget install ffmpeg",
      "acceptance": "ffmpeg -version succeeds."
    }
  ],
  "quality": { "score": 0.4, "delivery_ok": false }
}
```

`kind` may be `code`, `tool-call`, `skill`, `plugin`, `mcp`, `cli`, `github`, `install` or
`other`. A rejected review without issues or remediation returns
`REVIEW_REMEDIATION_REQUIRED`. The review is returned by `accio_get_result` as
`task.review.issues`, `task.review.evidence`, `task.review.remediation` and
`task.review.quality`. `task.review.phase` records which gate was reviewed.

## Two-phase publication

For irreversible actions such as `product_submit_draft`, never combine "generate the draft"
and "publish it" in one task.

### Phase A: draft

```json
{
  "title": "Generate product draft for 1600208293494",
  "phase": "draft",
  "risk": "write",
  "metadata": { "product_id": "1600208293494" }
}
```

The worker optimizes and reads back the draft but must not publish. Submitting publication
evidence in this phase returns `PUBLICATION_NOT_ALLOWED_IN_DRAFT`. Review with
`review_phase: "draft"` (or `pre_publish`). Approval means "the draft is safe to publish",
not "the product is live".

### Phase B: publish

```json
{
  "title": "Publish approved draft for 1600208293494",
  "phase": "publish",
  "approved_task_id": "task_...",
  "metadata": { "product_id": "1600208293494" }
}
```

The bridge rejects the task unless the draft is `approved` (`PUBLISH_PARENT_NOT_APPROVED`).
`accio_submit_result` must include:

```json
{
  "publication": {
    "tool": "product_submit_draft",
    "result": "success",
    "readback": {
      "readback_at": "2026-12-13T10:00:00.000Z",
      "productDescType": 5,
      "isAiEdit": true,
      "status": "published"
    }
  }
}
```

Missing or incomplete evidence returns `PUBLICATION_EVIDENCE_REQUIRED` and names the missing
fields. Publication reviews must use `review_phase: "post_publish"`.

### Independent verification

After the publish review, record an independent online readback:

```json
{
  "task_id": "task_...",
  "verdict": "verified",
  "readback": {
    "readback_at": "2026-12-13T10:05:00.000Z",
    "productDescType": 5,
    "isAiEdit": true,
    "status": "published"
  },
  "evidence": ["product detail URL or screenshot"]
}
```

The task status stays `approved`. A `rejected` verification writes
`reconciliation.required=true`; do not retry the same product automatically. Resolve the
mismatch manually and record the outcome. While reconciliation is open, creating another
publish task with the same `metadata.product_id` returns `RECONCILIATION_REQUIRED`.

Recurring automation ignores approved publish tasks that lack a `verified` publication
(`PUBLICATION_NOT_VERIFIED`), so "draft approved but never published" cannot justify
automation.

## Failure review and checkpoints

Tasks that fail before `submitted` cannot use `accio_review_task`. Use
`accio_review_failure` on a `failed`/`cancelled` task (or a `pending` task with an error) to
record issues and remediation. It keeps the task status but enables governance lessons and
preserves `blocked_reason`.

Long-running workers can call `accio_report_checkpoint`:

```json
{
  "task_id": "task_...",
  "claim_token": "...",
  "checkpoint": "pre_publish_gate",
  "status": "blocked",
  "message": "productSellingPoint and detailImage were not returned",
  "evidence": ["work/draft-readback.json"]
}
```

`blocked` tasks appear as `blocked: true` with `blocked_reason` in `accio_get_status`,
`accio_list_tasks` and the queue summary. This prevents a stuck retry from being mistaken
for a normal pending task. Use `status: "passed"` to clear the block.

## Execution reports

Every successful submission carries an execution report describing what actually ran. Workers
can append items during the run and/or include them in the final submission:

```json
{
  "execution_report": {
    "items": [
      {
        "type": "skill",
        "name": "JACC国际站商品诊断优化",
        "started_at": "2026-12-13T10:00:00.000Z",
        "finished_at": "2026-12-13T10:04:00.000Z",
        "status": "success",
        "params_summary": { "product_id": "1600208293494" }
      },
      {
        "type": "tool",
        "name": "product_submit_draft",
        "status": "success",
        "params_summary": { "product_id": "1600208293494" }
      }
    ]
  }
}
```

Rules:

- `type` is `tool`, `plugin`, `skill`, `mcp`, `cli` or `other`.
- `status` is `success`, `failed`, `skipped` or `unknown`.
- `name` is required; timestamps default to the claim and report time when omitted.
- `params_summary` records only the parameters needed to explain the call. Token, cookie,
  key, credential and authorization values become `[REDACTED]`; long hex strings, JWTs and
  `Bearer` values are scrubbed from names and errors.
- `accio_report_execution` appends items during execution; `accio_submit_result` merges the
  final items (by `id`, or by `type + name + started_at + finished_at` when no id) and
  finalizes the report.
- `accio_get_status` returns `execution_report`; the queue summary returns
  `execution_reports` counters. A submission without items stores `reported: false` with a
  note instead of silently omitting the report.
- Old tasks without an execution report return `execution_report: null` and count as
  `missing` in the queue summary.

OpenCode should read the report before approving: unexpected or failed items are review
evidence, and repeated failed tool/skill items are candidates for optimization.

## Provenance and evidence

The bridge must be able to explain who executed a task and what evidence supports the review.

- `accio_record_external_action` records work performed outside the Accio worker path (CLI,
  CDP, UI, MCP or other). It stores actor, channel, tool, time, evidence and an optional
  `fallback_id`, sets `execution_provenance`, and appends an `external_action` event. It does
  not change task status.
- Publish tasks require provenance before review. A publish task with no provenance returns
  `PROVENANCE_REQUIRED`; `external_cli` work needs at least one external action;
  `opencode_fallback` work needs an authorized/completed fallback.
- `accio_attach_evidence` attaches screenshots, readbacks or other review evidence without
  changing task status. Capture screenshots with the existing `browse` / `browser` MCP tools,
  then attach their paths or URLs.
- Publish tasks with `metadata.require_evidence: true` cannot be approved until at least one
  evidence item is attached (`EVIDENCE_REQUIRED`). This is the recommended setting for product
  publish tasks.
- `accio_capabilities` lists bridge tools and installed Accio skills/plugins/agents read-only.
  `accio_read_session` reads a conversation JSONL file read-only, paginated and redacted.
- A `pending` task whose last checkpoint is `blocked` is skipped by a generic
  `accio_claim_task`; pass `task_id` to retry it explicitly.

This closes the operational gap where OpenCode could publish through a local Accio CLI without
an authorized fallback or an audit record. A direct CLI action must now be recorded with
`accio_record_external_action`; publish review rejects an external task without it.

## Fallback gate

Accio remains the default executor. OpenCode may execute only after
`accio_request_fallback` authorizes it:

1. The task must be `rejected` or `failed`.
2. A rejected delivery must have a rejected review with executable remediation.
3. The caller must document at least one attempted remediation and at least one evidence
   item.

The bridge records `fallback_status=authorized`, a `fallback_id`, the reason, attempts and
evidence. Without that authorization, `accio_record_fallback_result` returns
`FALLBACK_NOT_AUTHORIZED`; a normal task cannot be switched to OpenCode just by asking.

After OpenCode completes the work:

```json
{
  "task_id": "task_...",
  "fallback_id": "fb_...",
  "summary": "What OpenCode completed and where the evidence is.",
  "result": "Markdown result and independent verification.",
  "artifacts": ["..."],
  "evidence": ["independent test run"]
}
```

The original task status is unchanged (`rejected`/`failed`). The fallback result and the
`fallback_completed` event (with `handed_back_to: "accio"`) are recorded for Accio to verify.

## Governance closure

After a rejected review, call `accio_record_lesson`:

```json
{
  "task_id": "task_...",
  "constraint": "Video tasks must deliver extracted frames plus metadata; raw video is forbidden.",
  "regression_check": {
    "command": "npm test -- delivery",
    "expected": "all delivery tests pass"
  }
}
```

It appends a JSONL lesson to `governance/lessons.jsonl`, a bullet to
`governance/CONSTRAINTS.md`, a row to `governance/REGRESSION.md`, and a
`governance_lesson` event on the task. The lesson links the task id and rejected-review
event id. Repeating the same call is idempotent. Lessons from `accio_review_failure` use
`source: "failure_review"`; normal rejected reviews use `source: "rejected_review"`.

`ACCIO_BRIDGE_GOVERNANCE_DIR` overrides the governance directory (used by tests).
