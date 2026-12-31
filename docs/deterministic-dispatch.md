# T37 派工建议与额度重算

两条工程接口均使用现有本机鉴权。请求只读取当前工程、成员和额度快照，生成建议时不调用模型，不改派任务，不写入额度，不执行合并。每个方案都需要用户确认。

## 单个任务

`GET /api/projects/:id/model-affinity?taskId=...` 在原有画像上增加 `fallbackApplied` 和 `nodeDispatch`。可用候选至少两名时返回 `v2.node_dispatch_recommend`，否则双方案为 `null`。没有历史样本的成员仍可比较，任务树徽标保留五条真实执行样本或外部难度先验的门槛。

仅接受外部任务树提供的 0.1 到 1.0 难度。显式缺失、非法或重新导入时省略均回退到 `weight_only_no_difficulty`。此时 `taskDifficulty` 和指令窗双方案的 `estimatedComplexity` 均为 `null`，不按标题推断难度，不施加随难度变化的思考档惩罚。

算分先按个人偏好加权质量、费用、额度、速度和使用习惯。存在难度时，方向能力的权重为 0.35 + 0.60 × 难度，剩余权重用于费用和额度。匹配分占 85%，个人偏好分占 15%。没有难度时直接使用个人偏好分，若提供原始成员权重，原权重占 70%。有足够历史证据时历史表现占最终基础分的 65%。人工额度调整后分数限制在 0 到 100。

## 批量重算

向 `POST /api/projects/:id/pool-rebalance` 提交当前工程的任务编号。示例请求使用虚拟编号。

```json
{
  "taskIds": ["task_a", "task_b"],
  "triggerEvent": "quota_expiring",
  "quotaSnapshots": [
    { "memberId": "member_a", "quotaRemainPct": 60, "daysToExpiry": 3 }
  ]
}
```

`addedMembers` 可列出新接入的成员编号。已移除成员从任务原分配识别。可选的 `quotaSnapshots` 仅用于本次预览的成员副本，不写入成员档案或磁盘，也不会带入下一次请求。

每条快照只允许并必须同时提供 `memberId`、`quotaRemainPct`、`daysToExpiry`。`quotaRemainPct` 是 0–100 的有限数值百分比，例如 `78` 表示 78%，不会把 `0.78` 换算成 78%；`daysToExpiry` 是不小于 0 的有限数值天数，不接受数字字符串或 `recoverAt` 等替代字段。缺字段、未知字段、非法类型或范围、重复成员、未知成员均返回 HTTP 400。

快照不会绕过人工资格约束。`normal` 与 `ample` 下，78% / 2 天仍标记 `expiry_boost`，其中 `ample` 可将非零余额提高到 95%；`tight` 将余额限制在至多 20%，并应用稀缺并发上限；`exhausted`、停用、限流及实际零余额始终不得提权或接新任务。人工 `recoverAt` 只决定人工状态何时失效，`daysToExpiry` 只描述订阅临期，两者互不替代。恢复时若本次请求带快照则采用快照，否则恢复反馈前保存的原始余额。

7 天内到期且有效剩余额度至少 40% 时优先消化，剩余至多 25% 时并发上限为 1。忙碌成员不接新单。任务已有未合入提交时优先建议核验合入，运行中的任务保持原状。

返回的 `plan` 遵循 `v2.pool_rebalance`，按共享契约每批最多 8 位成员、12 个任务、6 条额度保护规则。没有可用成员时返回 `plan: null` 和 `reason: "no_available_members"`。
