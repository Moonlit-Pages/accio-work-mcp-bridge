# Team routing

Accio has both **experts** and **expert teams** (专家团). A team is a reusable set of agents
with a lead and members. Using a team is not the same as reusing an old team conversation:
the bridge reuses the team's **composition** and creates a fresh team session for the task.

## Decision policy

| Task shape | Decision |
| --- | --- |
| One capability; one expert is enough | `expert` |
| Multiple capabilities; an installed team covers enough of them | `existing_team` |
| Multiple capabilities; no installed team covers enough | `new_team` |
| Team name/ID is ambiguous, or the task has no clear capability | `ambiguous` → ask the user |

The router does not silently pick a team just because one member is relevant. It compares
the detected capabilities against each team's member agent types.

## Team registry

`node src/cli.js teams sync` scans the current Accio space's team conversations:

```text
~/.accio/accounts/<space>/conversations/team/*.json
```

Each record contains:

- `team_id` — the team conversation ID (stable lookup key)
- `name`
- `description` from the team template
- `lead_agent_id`
- `member_ids` and member names/roles
- `updated_at`

Only installed teams are routable. The same name can exist more than once (for example two
`市场机会与新品开发` instances); the resolver returns both and requires `team_id` to
disambiguate. The image's teams are only routable if they exist in the current space.

## `accio_route_task`

Inputs:

- `query` — title, goal, platform, required capabilities, deliverables
- optional `expert_id`, `team_id`, `team_name`, `team_agent_ids`
- optional `force_mode`: `auto | expert | existing_team | new_team`

Outputs:

```json
{
  "decision": "existing_team",
  "team": {
    "team_id": "CID-...",
    "name": "国际站SEO优化",
    "lead_agent_id": "MID-...",
    "member_ids": ["MID-...", "MID-...", "MID-..."]
  },
  "expert": null,
  "new_team": null,
  "domains": ["seo", "listing"],
  "ambiguous": false,
  "reason": "Existing team covers 2/2 detected capabilities."
}
```

For a new team:

```json
{
  "decision": "new_team",
  "new_team": {
    "name": "Bridge team: ...",
    "lead_agent_id": "MID-...",
    "agent_ids": ["MID-...", "MID-...", "MID-..."],
    "members": ["..."]
  }
}
```

The result is a recommendation. If `ambiguous` is true, show candidates and ask the user.

## Submitting a team task

Existing team:

```json
{
  "title": "SEO 与发品任务",
  "team_id": "CID-...",
  "instructions": "...",
  "acceptance_criteria": "...",
  "required_skill": "<exact-skill-id-if-any>"
}
```

New team:

```json
{
  "title": "SEO + 发品 + 设计 + 数据",
  "team_name": "Bridge team: international growth",
  "team_agent_ids": ["MID-...", "MID-...", "MID-..."],
  "team_lead_agent_id": "MID-...",
  "instructions": "..."
}
```

`expert_id` and a team selection are mutually exclusive. The bridge stores `team_id`,
`team_name`, `team_lead_agent_id`, `team_agent_ids` and `required_skill` in task metadata.

## Dispatch

Use `ACCIO_BRIDGE_DISPATCH_MODE=session`.

- Existing team: the bridge loads its member composition and creates a `team_new` automation
  with those members and `mode: "legacy"` (required by Accio's target schema). It does
  **not** reuse the old team conversation.
- New team: the bridge uses the explicit `team_agent_ids` and creates the same `team_new`
  automation.
- Gateway mode (fixed automation) rejects team tasks; teams need session mode.

This preserves session isolation: a new task gets a new team conversation, even when the
team composition is reused.

## Example decisions

| Query | Result |
| --- | --- |
| `国际站生意助手 优化商品 1600226543932 详情页` | `expert` |
| `国际站SEO优化 做 SEO 和发品` | `existing_team` (SEO team) |
| `同时做 SEO、发品、详情页设计和数据分析` | `new_team` with seller + SEO + design + data |

## Limits

- Only installed teams in the current space are routable.
- Duplicate names require an explicit `team_id`.
- The router uses capability signals and member agent types; it is conservative and returns
  `ambiguous` rather than guessing.
- Team members must be installed and available; the automation will fail or defer if a
  member is missing.
- Existing team conversations are not reused for new tasks; only their composition is.
