# Delivery, review, fallback and governance

This document covers the 1.2.1 delivery/review extensions. Existing tools are unchanged; the
new tools are additive (20 tools total).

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
`task.review.quality`.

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
event id. Repeating the same call is idempotent.

`ACCIO_BRIDGE_GOVERNANCE_DIR` overrides the governance directory (used by tests).
