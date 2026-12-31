# 疯狂模式（Crazy Mode）架构、安全护栏与离线回归指南

疯狂模式面向需要多模型、多轮自主推进的复杂研发任务，通过 **War-Room 结构化协作总线**、**四角色编排循环**、**受限工具沙箱**、**独立沙箱分支 `crazy/<runId>`** 以及**硬护栏熔断**实现可控自治，同时确保与常规开发者/创作者工作流零串扰。

## 1. 端到端闭环与四角色职责

单次疯狂模式会话绑定一个隔离沙箱分支 `crazy/<runId>`（从工程默认分支基线派生，绝不切换或修改 `main`），围绕以下四角色按轮次循环推进：

1. **Chair（主席）**：拆分子任务、定义 `allowedPaths` / `forbiddenPaths` / `verifyCommands`，通过 War-Room 总线发布 `PROPOSAL` 并以首决 `DECISION` 锁定策略。
2. **Worker（执行）**：在派生自 `crazy/<runId>` 的独立 Git Worktree 中实施改动。当绑定 `kind=api` 成员时，通过 `runApiSandboxToolLoop` 在严格受限的 4 工具白名单内运行多轮 tool-use 闭环（`read_file`、`write_file`、`run_test`、`post_bus_message`），全部调用经由 Scope Guard、符号链接防逃逸、白名单命令校验与 Token 账本逐轮入账。
3. **Critic（评审）**：每轮自动执行与送审预检同源的 `prereview-probe` 三项实证核验（`verifyCommands` 实跑、Scope 越界校验、`scanWorktreeForSecrets` 密钥扫描），并发表结构化 `VERDICT`。若预检未全绿或无新提交，即使评审输出 `PASS` 也会被调度器强制降级为 `REWORK` 并附返工意见退回。
4. **Chronicler（记录）**：在会话完成、熔断或紧急刹车后生成结构化复盘 `chronicle`（包含已完成/待办子任务、沙箱合入记录、累计 Token/费用及 `readyForHumanMainMerge` 标识）并写入总线 `EVIDENCE`。

## 2. 安全边界与硬隔离机制

| 防线 | 强制规则 | 拦截响应 / 行为 |
| --- | --- | --- |
| **GUI 通道禁入** | 仅允许 `api` / `cli` / `mcp` 且已启用成员参与四角色；`kind=gui` 桌面通道在成员注册表、调度器、HTTP 接口与前端配置窗全链路排除 | `HTTP 403`（`CRAZY_GUI_CHANNEL_FORBIDDEN`），不创建 `crazy/*` 分支 |
| **沙箱分支合入隔离** | `prereview-probe` 全绿且 `VERDICT=PASS` 后，仅允许 `confirmedBy: "crazy_quorum"` 将子任务分支合入 `crazy/<runId>` | 试图以 `crazy_quorum` 合入 `main` 时 `HTTP 403`（`USER_APPROVAL_REQUIRED`）；合入主干必须人工显式确认 |
| **War-Room 决策门** | 同一 `(projectId, taskId, topicId)` 作用域内仅首条 `DECISION` 生效并持久化至 SQLite `war_room_messages` 表 | 重复或冲突 `DECISION` 返回 `HTTP 409`（`code: "answer_conflict"`），重启服务后仍保持首决锁定 |
| **硬护栏自动熔断** | 实时监控最大轮次（`maxRounds`）、Token 上限（`maxTokens`）、费用上限（`maxCostUsd`）与文件 SHA-256 震荡回退（`thrashingMaxReturns`） | 触线即时切换 `halted`（`MAX_ROUNDS_EXCEEDED` / `BUDGET_TOKENS_EXCEEDED` / `BUDGET_COST_EXCEEDED` / `FILE_THRASHING_FUSE`），阻止合入并广播 SSE |
| **紧急刹车** | 用户可随时在只读战情室点击「⛔ 紧急刹车 / 暂停」或调用 `POST /api/crazy/sessions/:id/stop` | 触发 `AbortController` 立即中止在途执行，完整保留已合入 `crazy/<runId>` 的提交 |
| **常规模式零串扰** | 仅在 Git 工程中启用，所有 Worker 工作区位于独立 `crazy-<runId>-*` 路径，绝不触碰常规任务 `td/*` Worktree、审批策略或创作者非 Git 工程 | 非 Git 创作者工程发起疯狂模式返回 `HTTP 409`（`CRAZY_GIT_REQUIRED`），原文件零改动 |

## 3. 控制台只读战情室与主要接口

- **只读战情室入口**：顶部工具栏开发者区「⚡ 战情室」（`#btn-crazy-warroom`，`data-dev-only="true"`，创作者模式自动隐藏；实现位于 `web/console/crazy-warroom.js` 与 `web/console/crazy-warroom.css`）。
- **只读约束**：战情室时间线按 `topicId` 通过 `<details>` 折叠展示 6 类消息（`PROPOSAL` / `CHALLENGE` / `DECISION` / `CLAIM` / `EVIDENCE` / `VERDICT`）、四角色状态卡与护栏进度条，不包含任何写入或绕过决策门的表单；提供紧急刹车与沙箱分支 Diff 审阅入口（`git diff <base>..crazy/<runId>`）。
- **核心 HTTP 接口**：
  - `POST /api/projects/:id/crazy/sessions`：校验成员资格与护栏并启动疯狂模式会话
  - `GET /api/projects/:id/crazy/sessions` / `GET /api/crazy/sessions/:id`：查询会话与四角色进度
  - `POST /api/crazy/sessions/:id/stop`：紧急刹车中止会话
  - `POST|GET /api/projects/:id/war-room/messages`、`GET /api/projects/:id/war-room/topics`、`GET /api/war-room/decisions`：读写 War-Room 结构化协作总线

## 4. 离线全链路 E2E 与验收命令

`test/crazy-mode-e2e.test.mjs` 使用本地随机端口 Mock 多厂商 OpenAI 兼容服务端（DeepSeek / Kimi / ChatGPT / Gemini）与临时 Git 仓库、SQLite 数据库，无需任何外网连接或真实 API 密钥，覆盖：

1. **多厂商全链路闭环**：立项 → `PROPOSAL`/`CHALLENGE` 讨论 → `DECISION` 锁定与 `answer_conflict` 拦截 → Kimi Worker 多轮受限 API 工具闭环（含 Scope Guard 与命令白名单拦截、第 1 轮返工、第 2 轮测试通过与账本入账）→ Critic 评审 + `prereview-probe` → `crazy_quorum` 沙箱合入 → 战情室只读模型与 Chronicler 复盘 → 拒绝 `crazy_quorum` 写 `main` → 人工显式审批合入 `main` 并实跑主干单测。
2. **硬护栏全矩阵**：Token 预算、费用上限、最大轮次、文件 SHA-256 震荡熔断（含 `crazy.fuse_tripped` 事件）与主干零污染校验。
3. **GUI 通道全栈禁入**：成员注册表、四角色 HTTP 接口（403）与前端配置表单过滤。
4. **War-Room `answer_conflict` 与 SQLite 重启持久化**：验证服务重启后同议题冲突决策仍被 `HTTP 409` 拦截。
5. **常规模式零串扰隔离**：同一服务实例下开发者常规 Worktree 任务与创作者非 Git 工程完全不受疯狂模式影响。

在项目根目录或隔离工作区运行验收命令：

```sh
node --test test/crazy-mode-e2e.test.mjs && npm test && node scripts/ci-check.mjs --static
```
