# Governance

This directory is the Accio-side governance record for the task bridge.

- `lessons.jsonl` — append-only lessons. Each record links `task_id`, the rejected
  review `event_id`, the constraint, the failed delivery issues, the remediation actions and
  a recheckable regression check.
- `CONSTRAINTS.md` — human-readable index of constraints added from rejected reviews.
- `REGRESSION.md` — human-readable regression checklist; each lesson adds one row.

`accio_record_lesson` writes these files after a rejected review. The tool is idempotent
for the same task/review.

The runtime directory can be overridden with `ACCIO_BRIDGE_GOVERNANCE_DIR` (used by the
end-to-end tests). The default is this repository's `governance/` directory.

Governance rules are also mirrored in `examples/AGENTS.md` and the scheduled-task prompts.
