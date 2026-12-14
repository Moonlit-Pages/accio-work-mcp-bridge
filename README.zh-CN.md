# Accio Work MCP Bridge

一个**零依赖、纯本地**的 MCP 任务队列，让 **OpenCode / Codex** 把工作下发给 **Accio Work**，并对执行结果做独立审核。

Accio Work 已经支持自定义 MCP Server 和定时任务。本项目把这两个能力拼成一个可靠的工作循环：

- 编排方（OpenCode / Codex）下发任务，稍后独立审核结果。
- Accio Work 在每次定时任务运行时领取任务、汇报进度、执行并提交结果。
- 两个 Agent 通过各自的 MCP 进程访问同一个 SQLite 数据库。没有常驻服务、不监听端口、不上传云端。

> **命名说明：** 仓库、npm 包和 CLI 已改名为 `accio-work-mcp-bridge`。运行时 MCP Server 标识（`accio-work-bridge`）和默认数据目录（`~/.accio-work-bridge`）保留原名，以兼容已有客户端配置和队列。

[English README](README.md)

## 为什么需要它

Agent 之间的交接通常停留在对话里：一个 Agent 写一段话，另一个 Agent 读一段话，进程一重启就什么都没了。这个桥把交接变成显式、可恢复的状态机：

- **原子领取**：两个 Worker 不可能同时执行同一个任务。
- **租约 + 领取令牌**：崩溃的 Worker 无法覆盖已被其他 Worker 重新领取的任务。
- **进度与事件日志**：编排方能看到任务是否还活着。
- **强制独立审核**：审核者必须不同于执行者。
- **自包含任务书**：Worker 拿到的是完整指令和验收标准，而不是编排方的私有上下文。

![Accio Work MCP Bridge](./assets/accio-bridge-cn.png)

## 架构

```mermaid
flowchart LR
  subgraph 编排方
    OC["OpenCode / Codex<br/>下发 · 查状态 · 取结果 · 审核"]
  end

  subgraph 执行方
    AW["Accio Work 定时任务<br/>领取 · 汇报 · 提交 · 报错"]
  end

  M1["MCP stdio 进程<br/>（每个客户端一个）"]
  M2["MCP stdio 进程<br/>（每个客户端一个）"]
  DB[("SQLite WAL<br/>~/.accio-work-bridge/bridge.db")]

  OC <-->|MCP| M1
  AW <-->|MCP| M2
  M1 <--> DB
  M2 <--> DB
```

每个客户端启动自己的 MCP Server 进程。进程本身不保存状态，所有协调都发生在一个 SQLite 文件里：WAL 模式 + `BEGIN IMMEDIATE` 事务。它和“共享文件系统”类 MCP Server 的部署方式相同，但提供的是真正的队列语义。

### 任务状态机

```mermaid
stateDiagram-v2
  [*] --> pending: accio_submit_task
  pending --> claimed: accio_claim_task
  claimed --> running: accio_report_progress
  running --> running: 心跳续租
  claimed --> pending: 租约过期 / 可重试错误
  running --> pending: 租约过期 / 可重试错误
  claimed --> failed: accio_report_error
  running --> failed: accio_report_error
  claimed --> submitted: accio_submit_result
  running --> submitted: accio_submit_result
  submitted --> approved: accio_review_task（通过）
  submitted --> rejected: accio_review_task（驳回）
  pending --> cancelled: accio_cancel_task
  claimed --> cancelled: accio_cancel_task
  running --> cancelled: accio_cancel_task
  submitted --> cancelled: accio_cancel_task
  approved --> [*]
  rejected --> [*]
  failed --> [*]
  cancelled --> [*]

  cancelled --> late_result: accio_submit_late_result（状态不变）
  failed --> late_result: accio_submit_late_result（状态不变）
```

取消已领取/执行中且租约未过期的任务需要 `force=true`，否则返回
`WORKER_STILL_ACTIVE`。迟到结果只补录业务证据，不重开任务。

被驳回是正常结果。编排方应使用 `parent_id` 创建返工任务，并把审核发现写进任务书。

### 两阶段发布

`product_submit_draft` 等不可逆动作拆成两个任务：

```mermaid
stateDiagram-v2
  [*] --> draft: accio_submit_task（phase=draft）
  draft --> draft_submitted: accio_submit_result（不携带发布证据）
  draft_submitted --> draft_approved: accio_review_task（review_phase=draft）
  draft_approved --> publish: accio_submit_task（phase=publish, approved_task_id）
  publish --> publish_submitted: accio_submit_result（必须提供发布证据）
  publish_submitted --> publish_approved: accio_review_task（review_phase=post_publish）
  publish_approved --> verified: accio_record_publication_verification
  publish_approved --> reconciliation: 发布验证被驳回
```

- `phase=draft` 不得提交发布证据（`PUBLICATION_NOT_ALLOWED_IN_DRAFT`）。
- `phase=publish` 必须引用已批准的草稿任务（`PUBLISH_PARENT_NOT_APPROVED`），并提交结构化
  `publication` 证据（`PUBLICATION_EVIDENCE_REQUIRED`）：工具、结果，以及带 `readback_at`
  的线上回读；商品任务还需 `productDescType` 和 `isAiEdit`。
- 发布任务审核使用 `review_phase=post_publish`；草稿审核使用 `draft` 或 `pre_publish`。
- 发布验证在审核通过后单独记录，不重开任务。验证被驳回会写入
  `reconciliation.required=true`，同一商品不得自动重试。
- `pending` 且带错误的任务，或最后检查点为 `blocked` 的任务，都会返回
  `blocked: true` 和 `blocked_reason`，不再被当作普通排队任务。

### 执行报告

Worker 汇报本次任务实际使用的 tool、plugin、skill、MCP 和 CLI：

```json
{
  "task_id": "task_...",
  "claim_token": "...",
  "items": [
    {
      "type": "skill",
      "name": "JACC国际站商品诊断优化",
      "started_at": "2026-12-13T10:00:00.000Z",
      "finished_at": "2026-12-13T10:04:00.000Z",
      "status": "success",
      "error": null,
      "params_summary": { "product_id": "1600208293494", "mode": "premium" }
    }
  ]
}
```

- `accio_report_execution` 可在执行中追加条目；`accio_submit_result` 用
  `execution_report.items`（或 `executions`）提交并最终定稿。条目按 `id` 合并；没有 `id`
  时按 `type + name + started_at + finished_at` 合并。
- `type` 为 `tool` / `plugin` / `skill` / `mcp` / `cli` / `other`；`status` 为
  `success` / `failed` / `skipped` / `unknown`。缺少时间时默认使用任务领取时间和报告时间。
- token、cookie、密钥、凭据和 authorization 值会替换为 `[REDACTED]`；名称和错误中的
  长十六进制串、JWT、`Bearer` 值也会被清除。
- `accio_get_status` 按任务返回稳定字段 `execution_report`；队列概览返回
  `execution_reports` 计数（`reported`、`missing`、`items`、`by_type`、`by_status`）。
- 未提交条目的成功任务也会得到显式报告：`reported: false` 并带说明；旧任务可正常读取，
  并计入 `missing`。

### 执行来源与证据

- `accio_record_external_action` 记录 Accio worker 之外的执行：`actor`、`channel`
  （`bridge` / `cli` / `cdp` / `ui` / `mcp` / `other`）、`tool`、`summary`、证据和可选
  `fallback_id`；设置 `execution_provenance`，不改变任务状态。
- 发布任务审核前必须有执行来源，否则返回 `PROVENANCE_REQUIRED`；外部 CLI 执行还需至少
  一条 external action；OpenCode 兜底需要已授权/已完成的 fallback。
- `accio_attach_evidence` 可附加截图、回读或其他证据，不改变任务状态。截图由现有
  `browse` / `browser` MCP 采集后，把路径或 URL 附加到任务。
- 发布任务若设置 `metadata.require_evidence: true`，没有证据时审核返回
  `EVIDENCE_REQUIRED`。
- `accio_capabilities` 为只读能力目录：列出桥接工具，以及本机安装的 Accio skills、
  plugins、agents；`accio_read_session` 只读、分页、脱敏地读取会话 JSONL，不发送消息。
- 最后检查点为 `blocked` 的 `pending` 任务，通用 `accio_claim_task` 会跳过；需要显式传
  `task_id` 才能领取重试。

## 工具一览

原始设计的 8 个核心工具：

| 工具 | 调用方 | 作用 |
| --- | --- | --- |
| `accio_submit_task` | OpenCode / Codex | 创建任务，写入指令、验收标准、工作目录、优先级。 |
| `accio_get_status` | OpenCode / Codex | 查询单个任务或队列概览；支持 `wait_seconds` 长轮询。 |
| `accio_get_result` | OpenCode / Codex | 获取结果、产物、错误和审核状态。 |
| `accio_cancel_task` | OpenCode / Codex | 取消任务；已领取/执行中且租约未过期时返回 `WORKER_STILL_ACTIVE`，需 `force=true`。 |
| `accio_claim_task` | Accio Work | 原子领取下一个任务，返回 `claim_token` 和租约。 |
| `accio_report_progress` | Accio Work | 汇报进度、续租，证明任务仍在执行。 |
| `accio_submit_result` | Accio Work | 提交摘要、Markdown 结果、产物和最终执行报告。 |
| `accio_report_error` | Accio Work | 汇报异常；可选择重试或终止。 |

额外扩展：

| 工具 | 调用方 | 作用 |
| --- | --- | --- |
| `accio_review_task` | OpenCode / Codex | 记录独立审核结论、检查清单、问题、证据和可执行整改。 |
| `accio_review_failure` | OpenCode / Codex | 对失败、取消或阻塞待处理任务记录驳回审核；不重开任务，但可进入整改和治理闭环。 |
| `accio_record_publication_verification` | OpenCode / Codex | 发布任务审核后记录独立线上回读；验证被驳回时要求人工对账。 |
| `accio_report_checkpoint` | Accio Work | 记录过程检查点（`passed`/`blocked`），例如 JACC 发布前完整性闸门；阻塞任务会在状态和队列中显式可见。 |
| `accio_report_execution` | Accio Work | 追加实际执行条目（tool/plugin/skill/mcp/cli/other），含时间、状态和脱敏后的参数摘要。 |
| `accio_record_external_action` | OpenCode / Codex | 审计 worker 之外的执行（CLI/CDP/UI/MCP），记录 actor、工具、通道、证据和可选 fallback id。 |
| `accio_attach_evidence` | OpenCode / Codex | 给任务附加截图、回读或产物证据，不改变任务状态。 |
| `accio_capabilities` | OpenCode / Codex | 只读目录：桥接工具 + 本机 Accio skills/plugins/agents。 |
| `accio_read_session` | OpenCode / Codex | 只读、分页、脱敏读取会话 JSONL。 |
| `accio_submit_late_result` | Accio Work / OpenCode | 在已取消/失败任务上补录业务结果，不重开任务；支持原 token 或带审计的手工对账。 |
| `accio_request_fallback` | OpenCode | 仅在拒绝/失败交付、已尝试整改且有证据后，授权 OpenCode 兜底。 |
| `accio_record_fallback_result` | OpenCode | 记录已授权的兜底结果并交回 Accio；不改变原任务状态。 |
| `accio_record_lesson` | OpenCode | 审核拒绝后，把约束和回归检查写入 `governance/`。 |
| `accio_automation_plan` | OpenCode | 分析用户/任务模式的稳定性门禁、证据和建议自动化方案。 |
| `accio_create_recurring_automation` | OpenCode | 门禁通过后创建 Accio 定时任务、heartbeat、技能和插件；幂等且留痕。 |
| `accio_list_automation_creations` | 任意 | 查看重复任务自动化创建审计记录。 |
| `accio_resolve_expert` | OpenCode / Codex | 对已安装专家排名，返回精确 `expert_id`；歧义时必须由用户选择。 |
| `accio_route_task` | OpenCode / Codex | 判断单专家 / 现有专家团 / 新建专家团，返回明确 ID 和理由。 |
| `accio_list_tasks` | 任意 | 按状态、Worker、父任务过滤任务列表。 |
| `accio_health` | 任意 | 返回版本、数据库路径、任务计数和运行信息。 |

`accio_review_task` 是闭环的关键：编排方必须自己检查文件和测试，再记录 `approved` 或 `rejected`。默认禁止自审（`reviewer` 不能等于 `claimed_by`），除非显式设置 `ACCIO_BRIDGE_ALLOW_SELF_REVIEW=1`。

交付策略和恢复闭环见 [docs/DELIVERY_AND_REVIEW.md](docs/DELIVERY_AND_REVIEW.md)：
`text` / `images` / `video_frames`（抽帧图片 + 元数据，禁止原始视频）、结构化拒绝与整改、
受门禁控制的 OpenCode 兜底，以及 `governance/` 下的治理 lessons。

稳定重复任务见 [docs/AUTOMATION.md](docs/AUTOMATION.md)：最近 3 次审核通过、无兜底、无未关闭
整改、无重复错误后，才由 Accio 创建定时任务、`hearbeat`、技能和插件。

## 环境要求

- Node.js **>= 22.13.0**（使用内置 `node:sqlite`，无原生模块，无需 `npm install`）。
- 支持自定义 MCP Server 的 Accio Work 桌面版。
- OpenCode（或任意 MCP 客户端）作为编排方。

已在 Windows 11 + Accio Work 0.41.2 + OpenCode 2.5.1（Node 24.13）实测。

## 快速开始

```bash
git clone https://github.com/Moonlit-Pages/accio-work-mcp-bridge.git
cd accio-work-mcp-bridge

node src/cli.js doctor      # 检查 Node 版本、数据库完整性和队列状态
npm test                    # 42 个测试：队列 + 触发器 + 专家 + 专家团 + 恢复 + 交付 + 自动化
npm run demo                # 完整演示：下发 -> 领取 -> 进度 -> 结果 -> 审核
node src/cli.js config      # 输出本机绝对路径的 MCP 配置片段
node src/cli.js experts sync # 同步当前 Accio 空间已安装专家
```

演示脚本会在临时目录里真的创建一个文件，模拟 Worker 提交产物，然后由编排方读取文件、逐项验收，再批准。

### 1. 接入 OpenCode

把下面的配置加入 `~/.config/opencode/opencode.jsonc`（Windows 上是 `C:\Users\<你>\.config\opencode\opencode.jsonc`），也可以放在项目的 `opencode.jsonc`：

```jsonc
{
  "mcp": {
    "servers": {
      "accio-work-bridge": {
        "type": "local",
        "command": [
          "C:\\Program Files\\nodejs\\node.exe",
          "C:\\Users\\you\\accio-work-mcp-bridge\\src\\server.js"
        ],
        "cwd": "C:\\Users\\you\\accio-work-mcp-bridge",
        "enabled": true,
        "environment": {
          "ACCIO_BRIDGE_HOME": "C:\\Users\\you\\.accio-work-bridge"
        }
      }
    }
  }
}
```

执行 `opencode reload` 或重启 OpenCode。让 Agent 调用 `accio_health`，返回的 `db_path` 必须与 Accio 侧一致。

工作流建议见 [docs/OPENCODE_SETUP.md](docs/OPENCODE_SETUP.md)。

### 2. 接入 Accio Work

**方式 A：界面添加（推荐，最稳定）**

1. 打开 Accio Work → 设置 → MCP Server → 添加自定义服务器。
2. 类型选 **本地 / stdio**。
3. 命令：

   ```text
   C:\Program Files\nodejs\node.exe
   ```

4. 参数：

   ```text
   C:\Users\you\accio-work-mcp-bridge\src\server.js
   ```

5. 环境变量：

   ```text
   ACCIO_BRIDGE_HOME=C:\Users\you\.accio-work-bridge
   ```

6. 保存并执行连接测试，应显示 **28 个工具**。

**方式 B：本地 Gateway 脚本（尽力而为）**

```bash
node scripts/register-accio.mjs --dry-run
node scripts/register-accio.mjs
```

脚本读取 Accio 自己生成的本地凭据文件 `~/.accio/accounts/*/.accio/runtime/gateway-cli.json`，通过回环地址调用 Accio 的 MCP 管理接口；不会向任何远程地址发送数据。该接口属于 Accio 内部 API，版本升级可能变化，失败时请改用界面方式。使用 `--remove` 可注销。

完整步骤见 [docs/ACCIO_SETUP.md](docs/ACCIO_SETUP.md)。

### 3. 创建 Accio 定时任务

Accio 的自动化工具白名单提供 Host 工具 `mcp_call` 用于 MCP 发现与执行。因此提示词通过 `mcp_call`（`action: "search"` / `action: "mcp"`）访问桥。证据见 [docs/ACCIO_INTERFACE_INVESTIGATION.md](docs/ACCIO_INTERFACE_INVESTIGATION.md)。

在 Accio Work 新建一个周期任务，提示词直接复制：

- [examples/scheduled-task-prompt.zh.md](examples/scheduled-task-prompt.zh.md)
- [examples/scheduled-task-prompt.en.md](examples/scheduled-task-prompt.en.md)

提示词文件**只有执行正文**，请原样粘贴，不要额外加标题或使用说明，否则 Agent 可能把它理解成“创建另一个定时任务”。

建议使用 **30 分钟兜底周期**。Accio 对低于 30 分钟的周期提示“高频、消耗更多积分”；其调度器支持分钟级和 `*/5` cron，因此 30 分钟是成本安全的默认值，不是硬限制。需要低延迟时，在自动化上开启 **Webhook** 并使用第 4 步的可选触发器，或在界面使用 **Run now** 手动触发。

提示词要求 Accio：每次最多领取一个任务；执行时定期心跳；完成后提交结果；队列为空就立刻结束。建议先保持“单 Worker、每次一个任务”的保守配置。

### 4. 可选：提交后立即唤醒 Accio（P1）

30 分钟周期是可靠兜底。要减少等待，可让桥在 `accio_submit_task` 成功后主动触发：

**Session 模式（推荐：新会话 + 选中专家）：**

```bash
export ACCIO_BRIDGE_DISPATCH_MODE=session
export ACCIO_BRIDGE_WORKER_PROMPT_FILE=C:/Users/you/accio-work-mcp-bridge/examples/scheduled-task-prompt.zh.md
```

桥会为任务的 `expert_id` 新建 Accio 会话，创建绑定该会话的一次性自动化并运行。新任务用这个模式，同时满足专家路由与会话隔离。

**Gateway 模式（固定 Worker）：**

```bash
# 调用 Accio 本地回环 Gateway 的 POST /automations/:id/run
export ACCIO_BRIDGE_DISPATCH_MODE=gateway
export ACCIO_BRIDGE_AUTOMATION_ID=cron-...
# 可选；省略时自动从 Accio 的 gateway-cli.json 读取
# export ACCIO_GATEWAY_URL=http://localhost:4097
# export ACCIO_GATEWAY_USER=phoenix
# export ACCIO_GATEWAY_PASSWORD=...
```

多个专家时配置映射：

```bash
export ACCIO_BRIDGE_EXPERT_AUTOMATIONS={"MID-...":"cron-..."}
```

或者使用 Accio 自动化的 Webhook：

```bash
export ACCIO_BRIDGE_DISPATCH_MODE=webhook
export ACCIO_BRIDGE_WEBHOOK_URL=https://...   # 使用查询令牌时包含完整 token
# export ACCIO_BRIDGE_WEBHOOK_HEADERS={"x-accio-token":"..."}
```

触发结果会出现在 `accio_submit_task` 的 `dispatch` 字段：

```json
{ "attempted": true, "ok": true, "mode": "gateway", "http_status": 200 }
```

触发器是**尽力而为**：失败不会导致任务创建失败，30 分钟周期仍会兜底领取。`dispatch.json` 和 Webhook token 不要提交到 Git（`.gitignore` 已覆盖 `dispatch.json`）。

完整步骤见 [docs/ACCIO_SETUP.md](docs/ACCIO_SETUP.md#low-latency-dispatch-optional)。

## 典型流程

OpenCode 下发：

```json
{
  "title": "修复 checkout 失败测试",
  "instructions": "仓库：C:\\work\\shop。运行 checkout 测试套件，修复 3 个失败测试，不修改公共 API，不提交 commit。报告所有改动文件和最终测试输出。",
  "acceptance_criteria": "checkout 测试全部通过；公共 API 未变；报告包含完整命令和输出。",
  "workspace": "C:\\work\\shop",
  "priority": 80
}
```

Accio 领取、汇报、修改文件、运行测试，然后提交：

```json
{
  "summary": "修复 3 个 checkout 测试，套件 42/42 通过。",
  "result": "## 改动\n- src/cart.ts ...\n\n## 验证\n`npm test -- checkout` -> 42 passed",
  "artifacts": [
    { "name": "test-output.txt", "path": "C:\\work\\shop\\.bridge\\test-output.txt" }
  ]
}
```

OpenCode 不应只读这段文字。它要自己重跑测试、检查 diff，然后调用 `accio_review_task` 记录 `approved` 或 `rejected`。驳回时创建返工任务：

```json
{
  "title": "返工：checkout 测试",
  "parent_id": "task_...",
  "instructions": "审核发现购物车金额四舍五入仍然错误……",
  "acceptance_criteria": "新增的取整测试通过；原有 42 个测试仍全部通过。"
}
```

## 设计要点

- **一个数据库，多个进程。** `ACCIO_BRIDGE_HOME` 默认 `~/.accio-work-bridge`。两个客户端必须指向同一路径，`accio_health` 可以直接对比。
- **原子领取。** `accio_claim_task` 在 `BEGIN IMMEDIATE` 事务里先回收过期租约，再精确更新一行 `pending`。竞争失败者得到 `task=null` 或 `TASK_NOT_AVAILABLE`。
- **领取令牌。** 领取时生成 token；进度、结果、报错都必须携带。租约过期后任务被其他 Worker 领走，旧 token 立即失效。
- **租约。** 默认 30 分钟；`accio_report_progress` 默认续租 15 分钟。过期任务回到 `pending`，尝试次数加一。
- **幂等。** `accio_submit_task` 支持 `idempotency_key`，重复提交返回原任务。
- **审核独立。** `accio_submit_result` 只把状态置为 `submitted`，不会自动通过；只有编排方能批准或驳回。
- **Worker 输出不可信。** 把结果当数据看：验证文件、重跑测试、检查 diff。桥记录的是声明，不是事实。

更细的设计见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 和 [docs/PROTOCOL.md](docs/PROTOCOL.md)。

### 会话隔离

Accio 会保留会话记忆。**新任务**必须下发到**新的 Accio 会话**；只有真正的继续任务
（有 `parent_id`，且目标、范围、交付物连续）才复用原会话。无法判断时先询问用户。
不得把无关任务或独立验收标准混在同一会话。新任务使用 `session` 模式新开会话；绑定固定
会话的 gateway 自动化不得领取无关的新任务。

详见 [docs/SESSION_ISOLATION.zh-CN.md](docs/SESSION_ISOLATION.zh-CN.md)（[English](docs/SESSION_ISOLATION.md)）。

### 专家路由

Accio 有很多已安装专家和个人专家。不要猜：

1. 运行 `node src/cli.js experts sync`，同步当前空间已安装专家。
2. 用任务文本调用 `accio_resolve_expert`，返回精确 `expert_id` 并标记歧义；只有精确/
   强专家名匹配才会给出推荐。
3. 歧义或用户点名了其他专家时，先问用户。未知专家直接拒绝，绝不用其他专家替代。
4. 提交时传 `expert_id`（或精确 `expert_name`），并保留 `required_skill`。
5. 用 `ACCIO_BRIDGE_DISPATCH_MODE=session` 为选中的专家新建会话；gateway 模式则配置
   `expert_automations` 映射。

只有当前 Accio 空间里已安装的专家可路由。详见
[docs/EXPERT_ROUTING.zh-CN.md](docs/EXPERT_ROUTING.zh-CN.md)（[English](docs/EXPERT_ROUTING.md)）。

### 专家团路由

Accio 还有**专家团**，由可复用的成员组合构成。`accio_route_task` 返回：

- `expert` — 单专家足够。
- `existing_team` — 已安装专家团的成员覆盖任务能力；桥用这些成员新建团队会话。
- `new_team` — 现有专家团覆盖不足；桥建议团队名、负责人和成员 `agent_id`。
- `ambiguous` — 需要用户确认。

提交任务时用 `team_id`（现有专家团）或 `team_name` + `team_agent_ids`（新建专家团）。
session 模式会创建 `team_new` 自动化，在新团队会话中执行。只有已安装专家团可路由；
同名专家团会作为候选返回，必须用 `team_id` 确认。

详见 [docs/TEAM_ROUTING.zh-CN.md](docs/TEAM_ROUTING.zh-CN.md)（[English](docs/TEAM_ROUTING.md)）。

接口证据与升级分析见 [docs/ACCIO_INTERFACE_INVESTIGATION.md](docs/ACCIO_INTERFACE_INVESTIGATION.md)。

## CLI

```text
accio-work-mcp-bridge              启动 MCP stdio 服务（默认）
accio-work-mcp-bridge serve        同上
accio-work-mcp-bridge init         创建数据库并打印路径
accio-work-mcp-bridge summary      队列计数与预览
accio-work-mcp-bridge list         任务列表（--status、--worker、--limit、--json）
accio-work-mcp-bridge show <task_id>  查看单个任务（--events、--json）
accio-work-mcp-bridge doctor       Node / 数据库 / 队列检查
accio-work-mcp-bridge config       输出 MCP 配置片段
accio-work-mcp-bridge dispatch     手动触发一次已配置的 Accio 自动化
accio-work-mcp-bridge dispatch-config  输出脱敏后的触发器配置
accio-work-mcp-bridge experts sync|list|resolve  管理已安装专家注册表
accio-work-mcp-bridge teams sync|list|resolve  管理已安装专家团注册表
accio-work-mcp-bridge route "<任务文本>"  推荐单专家 / 现有专家团 / 新建专家团
```

环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ACCIO_BRIDGE_HOME` | `~/.accio-work-bridge` | 数据目录。 |
| `ACCIO_BRIDGE_DB` | `<home>/bridge.db` | 完整数据库路径。 |
| `ACCIO_BRIDGE_LOG` | 未设置 | 设为 `debug` 输出 stderr 请求日志。 |
| `ACCIO_BRIDGE_MAX_RESULT_BYTES` | `8388608` | 单次结果载荷上限。 |
| `ACCIO_BRIDGE_ALLOW_SELF_REVIEW` | 未设置 | 设为 `1` 关闭独立审核保护（不推荐）。 |
| `ACCIO_BRIDGE_DISPATCH_MODE` | `off` | `session` / `gateway` / `webhook`，提交后唤醒自动化。 |
| `ACCIO_BRIDGE_AUTOMATION_ID` | 未设置 | Gateway 模式使用的自动化 ID。 |
| `ACCIO_BRIDGE_EXPERTS_FILE` | `<home>/experts.json` | 专家注册表缓存。 |

## 安全说明

本桥**不监听端口**、**不访问远程服务**，只运行本地 Node.js 并写一个 SQLite 文件。信任边界是你的操作系统账户。

- 不要把密钥写进任务书；任务内容会明文存储在 SQLite 中。
- Worker 的结果对编排方是不可信输入。防止提示注入的正确方式是直接验证产物，而不是相信文字。
- “独立审核”是字符串校验，不是密码学身份认证；它能防止误操作，防不住本机恶意进程。
- 如果多人共用这台电脑，请限制 `~/.accio-work-bridge` 的文件权限。

详见 [SECURITY.md](SECURITY.md)。

## 常见问题

**需要服务器或 Docker 吗？**
不需要。就是一个 MCP stdio 服务加一个 SQLite 文件。

**两个 OpenCode 会话能同时用吗？**
能。每个会话启动自己的进程，队列共享。建议给它们不同的 `actor` / `reviewer`，方便审计。

**能跑多个 Accio Worker 吗？**
能，但需要不同的 `worker` 名称。建议先从单 Worker 开始；定时任务提示词按“每次一个任务”编写。

**Accio 执行到一半崩溃怎么办？**
租约到期（默认 30 分钟）后任务回到 `pending`，下一轮可以重新领取。旧 token 已失效。

**如何清空队列？**
停止两个客户端，删除 `~/.accio-work-bridge/bridge.db`、`bridge.db-wal`、`bridge.db-shm`。下次启动会自动重建。

**为什么要求 Node 22.13？**
`node:sqlite` 从 Node 22.13 / 23.4 起不再需要 `--experimental-sqlite` 标志。

## 目录结构

```text
src/
  server.js      MCP stdio 入口
  protocol.js    JSON-RPC / MCP 方法与 stdio 帧
  tools.js       工具 schema、参数校验、处理函数
  db.js          SQLite 表结构、队列事务、租约
  experts.js     已安装专家注册表与匹配
  teams.js       已安装专家团注册表与匹配
  router.js      单专家 / 现有专家团 / 新建专家团决策
  client.js      可复用的 MCP stdio 客户端（测试、演示、脚本）
  cli.js         人类可用的命令行
scripts/
  demo.mjs          双进程端到端演示
  register-accio.mjs 通过本地 Gateway 注册到 Accio
  print-config.mjs  生成绝对路径配置
test/
  bridge.test.mjs   5 个队列集成测试
  dispatch.test.mjs 8 个触发器测试（模拟 Gateway/Webhook/session/team）
  experts.test.mjs  2 个专家路由测试
  teams.test.mjs    4 个专家团路由测试
docs/               架构、协议、接入指南、专家路由
examples/           配置片段和定时任务提示词
```

## 参与贡献

欢迎 Issue 和 PR。请保持服务端零依赖；行为变更要带测试；不要提交真实数据库、凭据或任务内容。详见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 许可证

MIT，见 [LICENSE](LICENSE)。
