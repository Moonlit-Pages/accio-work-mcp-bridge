# 专家团路由（Team Routing）

Accio 同时有**专家**和**专家团**。专家团是可复用的成员组合，有负责人和成员。使用专家团
不等于复用旧的团队会话：桥复用团队的**成员组合**，但会为任务新建团队会话。

## 决策规则

| 任务形态 | 决策 |
| --- | --- |
| 单一能力，单专家足够 | `expert` |
| 多能力，已安装专家团覆盖足够多 | `existing_team` |
| 多能力，现有专家团覆盖不足 | `new_team` |
| 专家团名称/ID 歧义，或任务能力不清晰 | `ambiguous` → 询问用户 |

路由器不会因为某个成员相关就静默选择专家团；它会把检测到的能力与每个团队的成员类型
做覆盖比较。

## 专家团注册表

`node src/cli.js teams sync` 扫描当前 Accio 空间的团队会话：

```text
~/.accio/accounts/<space>/conversations/team/*.json
```

每条记录包含：

- `team_id` — 团队会话 ID（稳定查找键）
- `name`
- 团队模板的 `description`
- `lead_agent_id`
- `member_ids` 及成员名称/角色
- `updated_at`

只有已安装专家团可路由。同名专家团可能不止一个（例如两个“市场机会与新品开发”），
解析会返回多个候选，必须用 `team_id` 确认。图片中的专家团只有在当前空间存在时才可路由。

## `accio_route_task`

输入：

- `query` — 标题、目标、平台、所需能力、交付物
- 可选 `expert_id`、`team_id`、`team_name`、`team_agent_ids`
- 可选 `force_mode`：`auto | expert | existing_team | new_team`

输出示例：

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

新建团队：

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

结果只是推荐。`ambiguous` 为 true 时，把候选给用户选择。

## 提交团队任务

使用现有专家团：

```json
{
  "title": "SEO 与发品任务",
  "team_id": "CID-...",
  "instructions": "...",
  "acceptance_criteria": "...",
  "required_skill": "<用户指定的精确技能标识符>"
}
```

新建专家团：

```json
{
  "title": "SEO + 发品 + 设计 + 数据",
  "team_name": "Bridge team: international growth",
  "team_agent_ids": ["MID-...", "MID-...", "MID-..."],
  "team_lead_agent_id": "MID-...",
  "instructions": "..."
}
```

`expert_id` 和团队选择不能同时使用。桥会把 `team_id`、`team_name`、
`team_lead_agent_id`、`team_agent_ids`、`required_skill` 写入任务 metadata。

## 下发

使用 `ACCIO_BRIDGE_DISPATCH_MODE=session`。

- 现有专家团：桥读取成员组合，创建 `team_new` 自动化，使用这些成员并带上
  `mode: "legacy"`（Accio 的目标 schema 要求）；**不复用旧团队会话**。
- 新建专家团：使用显式 `team_agent_ids` 创建同样的 `team_new` 自动化。
- Gateway 固定 Worker 模式拒绝团队任务；团队必须用 session 模式。

这样既复用团队能力，又保持会话隔离：新任务得到新的团队会话。

## 示例决策

| Query | 结果 |
| --- | --- |
| `国际站生意助手 优化商品 1600226543932 详情页` | `expert` |
| `国际站SEO优化 做 SEO 和发品` | `existing_team`（SEO 团） |
| `同时做 SEO、发品、详情页设计和数据分析` | `new_team`，成员含国际站生意助手、SEO、设计、数据 |

## 限制

- 只有当前空间已安装的专家团可路由。
- 同名专家团需要显式 `team_id`。
- 路由器基于能力信号和成员 Agent 类型，保守返回 `ambiguous`，不猜。
- 团队成员必须已安装且可用；缺成员时自动化会失败或延迟。
- 新任务不复用旧团队会话，只复用成员组合。
