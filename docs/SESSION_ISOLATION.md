# Session isolation policy

Accio conversations keep memory and context. Deploying an unrelated task into an existing
conversation contaminates that memory and can change how the worker interprets the brief.
This policy makes session selection explicit.

## Decision rule

| Situation | Evidence | Action |
| --- | --- | --- |
| **New task** | New goal, new deliverable, no `parent_id`; or a different product/repo/topic | Create a **new Accio conversation**, then dispatch. |
| **Continue existing task** | Same `parent_id`, same goal/scope/deliverable; a rework, retry, publish, or follow-up on the same artifact | Reuse the **same conversation**. |
| **Uncertain** | A conversation exists but the goal or deliverable changed; or only a vague reference such as “continue that thing” | **Ask the user first.** Do not silently reuse or silently create. |

Hard rules:

1. Never deploy an unrelated task into an existing conversation.
2. Never combine independent tasks, backgrounds, or acceptance criteria in one conversation.
3. Do not create a new conversation for a continuation of the same task.
4. If a new conversation cannot be created, say so explicitly: what is blocked, the impact,
   and the recommended alternative. Do not silently reuse the old conversation.
5. Preserve the original constraints, paths, commands, identifiers and `@file` references
   verbatim. Do not paraphrase identifiers or drop acceptance criteria.

## Applying it to Accio Work

### New task

1. Open a **new chat** with the target agent (for example 国际站生意助手).
2. Verify the agent and the active Alibaba.com store in that new conversation.
3. Send the worker prompt in the new conversation, or create an automation bound to it.
4. Only then submit the bridge task and trigger the worker.

Do not select an old conversation just because it has the right agent or store.

### Continuation

Use the same conversation only when all of these hold:

- the task has a `parent_id` (or an equivalent explicit link);
- the goal and acceptance criteria are continuous;
- the deliverable is the same artifact or the next step of the same artifact.

If any of these is missing, ask the user before dispatching.

### Current bridge limitation

`ACCIO_BRIDGE_DISPATCH_MODE=gateway` triggers one preconfigured automation id. That
automation may be bound to an **existing conversation**. The dispatcher is a wake-up
mechanism, not a session factory.

Consequences:

- For a **new task**, do not point the dispatcher at a fixed-conversation automation.
  Create a new conversation and a new automation (or run in the new chat), then trigger it.
- If that is not possible, report the limitation and ask. The periodic automation must not
  be allowed to silently claim an unrelated new task in an old conversation.
- For a **continuation**, a fixed-conversation automation is appropriate and preferred.

A future P2 dispatcher can create a conversation with
`POST /conversation` and a one-off automation per task. Until then, session creation is an
explicit orchestration step, not an implicit side effect.

## Prompt and task fields

When submitting a task, record the intent in `metadata` so the decision is auditable:

```json
{
  "metadata": {
    "session_mode": "new",
    "conversation_id": null,
    "goal": "optimize product 1602019715292 detail page"
  }
}
```

For a continuation:

```json
{
  "parent_id": "task_...",
  "metadata": {
    "session_mode": "continue",
    "conversation_id": "CID-..."
  }
}
```

The bridge does not yet enforce these fields; they are the orchestrator's contract. The
scheduled worker prompt claims exactly one task per run and must never invent a task.

## Audit checklist

Before dispatch:

- [ ] Is this a new task, a continuation, or uncertain?
- [ ] If new: is the target a new conversation?
- [ ] If continuation: do `parent_id`, goal and deliverable match?
- [ ] Are all identifiers, paths, commands and `@file` references preserved?
- [ ] If a new conversation is unavailable, is the limitation documented to the user?

After execution:

- [ ] Did the worker claim only one task?
- [ ] Did the result land in the intended conversation?
- [ ] Was the independent review done by the orchestrator, not the worker?
