# 2026-12-13 `INVALID_CLAIM_TOKEN` 事件复盘

## 结论

任务 `task_mxlk55xx_03b16431aa` 的结果提交失败，**不是 claim token 被轮换或重复领取**，也不是任务桥把租约算错。

根因是：**OpenCode 在 worker 仍在执行、租约仍然有效时提前取消了任务**。worker 完成商品发布后提交结果，任务桥按 `cancelled` 状态拒绝，这是状态机的正确行为。

当时连接到的是 14:54 启动的旧 MCP 进程（`1.0.0`），它返回了误导性的 `INVALID_CLAIM_TOKEN`；当前 `1.2.x` 代码在同一场景返回 `TASK_NOT_ACTIVE`。

## 时间线（UTC）

| 时间 | 事件 |
| --- | --- |
| 08:04:10.197 | 创建任务 `task_mxlk55xx_03b16431aa` |
| 08:04:25.079 | `accio-work` 领取，`claim_token` 返回，租约到 08:34:25 |
| 08:04:58.745 | `accio_report_progress` 成功，`percent=30`，租约续到 08:19:58 |
| 08:14:29.076 | **OpenCode 取消任务**，actor=`opencode` |
| 08:14:32.985 | 创建延续任务 `task_mxlkiihl_7230a562e4` |
| 08:14:54.992 | worker 的 `product_submit_draft` 成功 |
| 08:15:00.696 | 线上回读 `productDescType=5`、`isAiEdit=true` |
| 08:15:06.477 | worker 向父任务提交结果，被拒绝 |
| 08:16:24.197 | 延续任务被取消（商品已发布，避免重复发布） |

## 审计回答

1. **谁取消的**：`events` 表中 `cancelled` 事件的 actor 是 `opencode`。
2. **取消时间**：`2026-12-13T08:14:29.076Z`。
3. **取消原因**：事件 message 为“Worker 的轮询脚本在前台超时后未完成发布；优化草稿已生成（taskId=303331672, status=2）。发布改为同一会话的延续任务。”
4. **是否重新领取**：没有。该任务只有一次 `claimed` 事件；没有 `lease_expired`，没有第二次 `claimed`。
5. **claim token 是否轮换**：没有。08:04:58 的 progress 和 08:15:06 的 submit 使用同一 token；`reportProgress` 不会轮换 token。
6. **租约为什么从 30 分钟变成 15 分钟**：领取使用默认 1800 秒；progress 当时默认 900 秒，因此续到 08:19:58。这不是时间戳错误。1.2.1 已把 progress 默认改为 1800 秒。
7. **是否需要定期续租**：需要。长任务应定期调用 `accio_report_progress`；1.2.1 会返回新的 `lease_seconds` 和 `lease_expires_at`，且不轮换 token。
8. **cancelled 状态是否允许提交结果**：不允许直接改回 `submitted`。1.2.1 新增 `accio_submit_late_result`，只记录业务结果，不改变状态。
9. **能否手工补录**：可以。使用 `accio_submit_late_result` 的 `actor` + `reason` 模式。
10. **是否需要幂等**：需要。late result 对同一 payload 幂等；不同的 late result 会被拒绝，避免覆盖。

## 业务变更对账

| 字段 | 值 |
| --- | --- |
| 商品 ID | `1600226543932` |
| 优化前 `productDescType` | `2` |
| 优化方案 | `premium` / `AI_DETAIL` |
| 优化任务 ID | `303331672` |
| AI 生成结果 | 成功；新增 6 张图，保留 0 张，升级 0 张 |
| `product_submit_draft` | 成功（`submit draft success`） |
| 发布后线上 `productDescType` | `5` |
| `isAiEdit` | `true` |

本任务不重新执行商品优化，只通过 `accio_submit_late_result` 补录上述业务证据；任务状态保持 `cancelled`。补录时间：`2026-12-13T09:10:13.459Z`，`late_result.submitted_by=opencode`，`token_authenticated=false`（人工对账模式）。

## 修复

- `accio_cancel_task`：claimed/running 且租约未过期时返回 `WORKER_STILL_ACTIVE`，需要 `force=true`。
- `accio_report_progress`：默认续租 1800 秒，返回新的租约截止时间；不轮换 token。
- `accio_claim_task`：同一 worker 只能有一个活动任务，重复领取返回 `WORKER_BUSY`。
- `accio_submit_late_result`：cancelled/failed 任务的迟到结果补录；支持原 token 或审计化人工对账。
- 取消事件补充 previous status/worker/attempt、租约、最近进度、token fingerprint、是否 force。
- 文档与测试覆盖上述路径。
