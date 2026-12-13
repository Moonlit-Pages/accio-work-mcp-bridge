# Expert routing

Accio exposes many experts (国际站生意助手, 1688生意助手, 设计专家, 数据专家, personal
experts, ...). A task sent to the wrong expert can use the wrong skills, store context and
policy rules. The bridge therefore treats expert selection as an explicit, auditable step.

For decisions that involve multiple capabilities or an expert team, use the combined
[`accio_route_task`](TEAM_ROUTING.md) flow instead of selecting an expert in isolation.

## 1. What the bridge can route

Only **installed agents in the current Accio space** can receive a task. The registry is
built from:

- `~/.accio/accounts/<space>/agents/*/agent-core/agent.json`
- the agent's plugin manifest (skills, e.g. `alibaba-product-optimization`)
- Accio's local `POST /agent-hub/list` metadata (channel, author, package)

Marketplace experts that are not installed, or experts in another space, are **not**
routable. Install them or switch the Accio space first. The image's personal experts are
only available if they exist in the current space.

Sync:

```bash
node src/cli.js experts sync
node src/cli.js experts list
node src/cli.js experts resolve "优化国际站商品 1600226543932 详情页"
```

The cache is `~/.accio-work-bridge/experts.json` and is refreshed on demand.

## 2. Selection protocol

1. Call `accio_resolve_expert` with the task's title, goal, platform, artifact and key
   constraints. Include the exact expert name if the user named one.
2. Read `recommended`:
   - **recommended non-null** and the user did not name a different expert → use its
     `expert_id` in `accio_submit_task`.
   - **ambiguous: true** (or recommended null) → show the top candidates to the user and
     ask them to choose. Never guess.
3. If the user named an expert that is missing from the registry, report that it is not
   installed in the current space; do not substitute another expert.
4. Pass the exact `expert_id` (preferred) or exact `expert_name` to `accio_submit_task`.
   The bridge validates it against the registry and rejects unknown IDs with
   `EXPERT_NOT_FOUND`.
5. If the user named a skill, preserve its exact identifier in `required_skill` and in the
   task brief. Do not replace it with a generic skill.

Resolution is intentionally conservative: a generic keyword match without an exact or
strong expert name is **ambiguous**, even if one candidate scores highest. This prevents
silent misrouting.

## 3. Dispatching to the selected expert

### Session mode (recommended)

`ACCIO_BRIDGE_DISPATCH_MODE=session` creates a **new conversation** for the selected expert
and a one-off automation bound to it, then runs it:

```json
{
  "mode": "session",
  "worker_prompt_file": "C:/Users/you/accio-work-mcp-bridge/examples/scheduled-task-prompt.zh.md",
  "conversation_prefix": "Bridge task",
  "automation_prefix": "Bridge Worker",
  "session_timeout_seconds": 1800,
  "session_ttl_ms": 7200000
}
```

This is the mode that satisfies session isolation: every new task gets a fresh Accio
conversation, and the automation targets exactly the `expert_id` stored on the task. Keep
the temporary automation for audit or delete it after the run (there is no reliable
"delete after completion" guarantee; cleanup is explicit).

### Gateway mode (fixed workers)

`ACCIO_BRIDGE_DISPATCH_MODE=gateway` triggers a preconfigured automation. It must not be
used for an arbitrary expert. Either:

- map each expert to a dedicated automation:
  ```json
  {
    "mode": "gateway",
    "expert_automations": {
      "MID-12026419U1785721-C7B2B8-3274-3B77E4": "cron-..."
    }
  }
  ```
- or declare the fixed automation's `agent_id` and only use it when the selected expert
  matches. A mismatch returns an error instead of running the wrong worker.

If a selected expert has no mapping, the dispatcher refuses rather than falling back to a
different expert.

### Webhook mode

The webhook body includes `task_id`, `title`, `expert_id` and `reason`. The webhook handler
must route by `expert_id`; a single fixed endpoint that ignores it cannot guarantee expert
selection.

## 4. Task fields

`accio_submit_task` accepts:

| Field | Meaning |
| --- | --- |
| `expert_id` | Exact installed agent ID from `accio_resolve_expert` (preferred). |
| `expert_name` | Exact installed expert name, resolved against the registry. |
| `required_skill` | Exact skill identifier the user named; preserved verbatim. |

The bridge stores `expert_id`, `expert_name`, `expert_agent_type` and `required_skill` in
task metadata. The public task response includes the resolved expert.

## 5. Example

```text
accio_resolve_expert("国际站生意助手 优化并发布商品 1600226543932 详情页")
→ recommended: MID-12026419... / 国际站生意助手
```

```json
{
  "title": "优化并发布商品 1600226543932 详情页",
  "expert_id": "MID-12026419U1785721-C7B2B8-3274-3B77E4",
  "required_skill": "<exact-skill-id-from-user>",
  "instructions": "Use <exact-skill-id-from-user>; do not substitute a generic skill...",
  "acceptance_criteria": "优化完成并发布，线上 productDescType=5..."
}
```

If the query is only “优化商品 1600226543932 详情页” and the resolver returns multiple
candidates, ask the user which expert to use before submitting.

## 6. Audit checklist

- [ ] `experts sync` was run in the correct Accio space.
- [ ] The selected expert is installed and its `expert_id` matches the registry.
- [ ] Ambiguous resolution was confirmed by the user.
- [ ] `required_skill` (if any) is preserved exactly.
- [ ] The dispatcher used session mode, or an expert-specific automation mapping.
- [ ] The task metadata contains `expert_id` and the review notes mention the expert.
