# 专家路由（Expert Routing）

Accio 里有很多专家（国际站生意助手、1688生意助手、设计专家、数据专家、个人专家等）。
任务发给错误的专家，会使用错误的技能、店铺上下文和策略。桥接层因此把“选专家”做成
显式、可审计的步骤。

涉及多能力或专家团时，使用组合路由 [`accio_route_task`](TEAM_ROUTING.zh-CN.md)，而不要
孤立地选一个专家。

## 1. 可路由的专家范围

只有**当前 Accio 空间里已安装的 Agent**能接收任务。注册表来自：

- `~/.accio/accounts/<space>/agents/*/agent-core/agent.json`
- Agent 的插件清单（技能，例如 `alibaba-product-optimization`）
- Accio 本地 `POST /agent-hub/list` 元数据（来源、作者、包）

市场里未安装的专家、或别的空间里的专家**不可路由**。图片里的个人专家，只有在当前空间
已安装时才会出现在注册表中。需要先安装或切换空间。

同步：

```bash
node src/cli.js experts sync
node src/cli.js experts list
node src/cli.js experts resolve "优化国际站商品 1600226543932 详情页"
```

缓存位于 `~/.accio-work-bridge/experts.json`，可按需刷新。

## 2. 选择协议

1. 用任务标题、目标、平台、交付物和关键约束调用 `accio_resolve_expert`；如果用户点名
   专家，把专家名原样放进 query。
2. 读取 `recommended`：
   - **recommended 非空**，且用户没有点名其他专家 → 用它的 `expert_id` 提交任务。
   - **ambiguous: true**（或 recommended 为空）→ 把候选专家给用户选择，**不得猜**。
3. 用户点名的专家不在注册表中 → 明确告知“当前空间未安装”，不要用别的专家替代。
4. 调用 `accio_submit_task` 时传精确的 `expert_id`（优先）或精确 `expert_name`。桥会按
   注册表校验，未知 ID 返回 `EXPERT_NOT_FOUND`。
5. 用户点名了技能时，把准确标识符原样写入 `required_skill` 和任务书，不得替换成普通
   技能。

解析是保守的：只有精确或强专家名匹配才会给出 `recommended`；仅靠通用关键词得分最高
也算 ambiguous，避免静默错配。

## 3. 按专家下发

### session 模式（推荐）

`ACCIO_BRIDGE_DISPATCH_MODE=session` 会为选中的专家**新建 Accio 会话**，创建一个绑定该
会话的一次性自动化并运行：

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

这同时满足会话隔离：每个新任务新会话，自动化精确绑定任务上的 `expert_id`。临时自动化
可以保留审计，或运行后手动删除（不要依赖“完成后自动删除”，清理是显式动作）。

### gateway 模式（固定 Worker）

`gateway` 只触发预配置自动化，不能用于任意专家。必须二选一：

- 为每个专家配置专用自动化：
  ```json
  {
    "mode": "gateway",
    "expert_automations": {
      "MID-12026419U1785721-C7B2B8-3274-3B77E4": "cron-..."
    }
  }
  ```
- 或声明固定自动化的 `agent_id`，仅当选中专家一致时才允许触发；不一致直接报错，而不是
  换成别的 Worker。

选中的专家没有映射时，触发器拒绝，不会回退到其他专家。

### webhook 模式

Webhook body 包含 `task_id`、`title`、`expert_id`、`reason`。Webhook 处理方必须按
`expert_id` 路由；忽略它的单一固定端点不能保证专家正确。

## 4. 任务字段

`accio_submit_task` 支持：

| 字段 | 含义 |
| --- | --- |
| `expert_id` | 来自 `accio_resolve_expert` 的精确已安装 Agent ID（优先）。 |
| `expert_name` | 精确的已安装专家名称，按注册表解析。 |
| `required_skill` | 用户点名的技能标识符，原样保存。 |

桥会把 `expert_id`、`expert_name`、`expert_agent_type`、`required_skill` 写入任务
metadata；任务响应会返回解析后的专家。

## 5. 示例

```text
accio_resolve_expert("国际站生意助手 优化并发布商品 1600226543932 详情页")
→ recommended: MID-12026419... / 国际站生意助手
```

```json
{
  "title": "优化并发布商品 1600226543932 详情页",
  "expert_id": "MID-12026419U1785721-C7B2B8-3274-3B77E4",
  "required_skill": "<用户指定的精确技能标识符>",
  "instructions": "使用 <用户指定的精确技能标识符>，不要用普通 skill 替代...",
  "acceptance_criteria": "优化完成并发布，线上 productDescType=5..."
}
```

如果 query 只有“优化商品 1600226543932 详情页”，解析出多个候选，必须先问用户选哪个
专家，再提交。

## 6. 调度前检查

- [ ] 在正确的 Accio 空间执行过 `experts sync`。
- [ ] 选中的专家已安装，`expert_id` 与注册表一致。
- [ ] 歧义解析已由用户确认。
- [ ] 用户点名的 `required_skill` 原样保留。
- [ ] 使用 session 模式，或专家专用 automation 映射。
- [ ] 任务 metadata 包含 `expert_id`，审核记录写明专家。
