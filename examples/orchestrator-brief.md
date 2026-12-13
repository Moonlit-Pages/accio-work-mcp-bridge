# Task brief template

The worker cannot see the orchestrator's conversation. A good brief is self-contained and reviewable.

```markdown
## Goal

<One sentence describing the deliverable.>

## Workspace

- Path: C:\absolute\path\to\repo
- Branch / state: <branch, commit, or "do not commit">
- Allowed paths: <repo tree, or specific folders>
- Forbidden: <files, secrets, network, destructive commands>

## Context the worker cannot infer

- <architecture constraint, style rule, prior decision>
- <relevant issue link or spec excerpt>

## Steps

1. <reproduce / inspect>
2. <implement>
3. <verify>

## Deliverables

- <files to change or create>
- <artifact paths that must exist>
- <report format>

## Acceptance criteria

- [ ] <objective, checkable criterion>
- [ ] <test command and expected result>
- [ ] <no unrelated changes / no public API change>

## Verification commands

```text
<exact commands the worker must run and report>
```

## Reporting

Call `accio_submit_result` with:
- summary: outcome + deliverable location
- result: changed files, commands, verification output
- artifacts: absolute paths that exist

If blocked, call `accio_report_error` with what failed and whether retry helps.
```

## Example

```json
{
  "title": "Fix failing checkout tests",
  "instructions": "Repo: C:\\work\\shop, branch main, do not commit.\n\nGoal: make the checkout test suite pass without changing public APIs.\n\nSteps:\n1. Run `npm test -- checkout` and capture the failures.\n2. Fix the implementation, not the tests, unless a test is provably wrong; if so, explain why in the report.\n3. Rerun the full checkout suite.\n4. Write the complete output to C:\\work\\shop\\.bridge\\test-output.txt.\n\nAllowed: src/**, tests/**.\nForbidden: package.json dependency changes, public API changes, git commit/push.\n\nReport every changed file and the final test output.",
  "acceptance_criteria": "All checkout tests pass; no public API changes; .bridge/test-output.txt exists and ends with a passing summary.",
  "workspace": "C:\\work\\shop",
  "priority": 80,
  "metadata": { "repo": "shop", "branch": "main", "issue": "SHOP-142" }
}
```

## Anti-patterns

| Bad brief | Why it fails |
| --- | --- |
| “Fix the bugs we discussed.” | No context, no reproduction, no acceptance test. |
| “Make it better.” | Not reviewable. |
| “Use the API key in .env.” | Secrets end up in SQLite and logs. |
| “Refactor everything if needed.” | Unbounded blast radius. |
| “Run the tests and tell me if they pass.” | That is a read-only task; no deliverable, no artifact. |
| A brief that requires a conversation | The worker has no conversation history. |
