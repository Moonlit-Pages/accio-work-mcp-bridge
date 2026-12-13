# Governance constraints

Each entry links a constraint to the task and rejected-review event that produced it.
Append-only via `accio_record_lesson`.
- [lesson_d625042636f89e57] JACC AI 详描草稿只有在 productSellingPoint、detailImage、companyImage、companyDesc、faqs 等模块回读到实际内容，且 copy productDescType 与草稿一致时，才允许创建 phase=publish 任务或调用 product_submit_draft；仅有 productDescType=5/isAiEdit=true 的元数据回读必须视为 blocked。 (task=task_mxlsd7jj_2daf175d9b, event=48)
