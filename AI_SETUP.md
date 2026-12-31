# ProjectShow External AI Self-Discovery & Zero-Config Setup Guide

本指南面向人类开发者与外部 AI 客户端（Claude Code、Claude Desktop、Cursor、Codex、Gemini CLI / Antigravity、DeepSeek-Harness 等），提供**下载即用、零手工配置、幂等安全**的自动注册与接口自发现说明。

---

## 1. v270101 启动与注册

建议使用 Git 和 Node.js 24。源码直接运行 `npm start` 即可启动服务。发行包首次启动会尝试写入已安装客户端的 MCP 配置。设置 `PROJECTSHOW_SKIP_MCP_REGISTER=1` 可跳过此步骤。可先用 `npm run register:mcp -- --dry-run` 预览变更。以下命令按需选择。

在 ProjectShow 根目录（或解压后的发行包目录）执行：

```bash
# 仅将 ProjectShow MCP 幂等注册到本机已安装的外部 AI 客户端
npm run register:mcp

# 一键完成双向注册：外部 AI 客户端 MCP 注册 + 本机已安装 AI 客户端成员探测握手
npm run bootstrap

# 启动 ProjectShow 本地编排服务（发行包首次启动会自动幂等注册 MCP）
npm start
```

常用参数（`scripts/register-mcp-clients.mjs`）：
- `--dry-run`：只预览即将写入的客户端配置，不修改磁盘文件。
- `--all`：即使目标客户端配置目录尚未存在，也全部生成注册条目。
- `--clients claude_code,cursor,codex,gemini_cli`：仅针对指定客户端执行注册。
- `--unregister`：安全移除 ProjectShow MCP 条目，保留其它所有已有配置。
- 设置环境变量 `PROJECTSHOW_SKIP_MCP_REGISTER=1` 可跳过首次启动时的自动 MCP 注册。

---

## 2. 动态运行时端口发现与本地鉴权

ProjectShow 仅监听本机回环地址（`127.0.0.1` / `localhost` / `::1`），首选端口为 `7899`，若被占用将自动避让至空闲端口，并将真实运行态元数据原子写入 `data/runtime.json`：

1. **发现真实服务地址**：
   - 优先读取 `<PROJECTSHOW_DATA_DIR>/runtime.json`（默认 `<PROJECTSHOW_ROOT>/data/runtime.json`），核验 `host` 为本机回环地址、同机 `pid` 存活，并取 `activePort`（或 `port` / `url`）。
   - 若文件不存在，回退默认地址 `http://127.0.0.1:7899`。
2. **本地令牌鉴权**：
   - 从 `<PROJECTSHOW_DATA_DIR>/.token`（默认 `<PROJECTSHOW_ROOT>/data/.token`，权限 `0600`）读取本机主令牌。
   - 调用所有 `/api/*` 端点时通过请求头 `x-ps-token: <LOCAL_TOKEN>` 或 `Authorization: Bearer <LOCAL_TOKEN>` 鉴权。
   - **安全纪律**：严禁将明文 `.token` 或第三方模型 API Key 写入外部客户端配置文件、日志或 Git 仓库。

---

## 3. HTTP 自描述端点与外部 AI 配置契约

外部 AI 可通过以下本地端点完成自发现与分级配置调用：

| 端点 | 说明 | 鉴权 |
| --- | --- | --- |
| `GET /health` | 公开健康检查、当前版本、PID 与活跃端口公告 | 无需鉴权 |
| `GET /api/runtime/endpoint` | 完整运行时端点公告与防伪校验 | 本机令牌 |
| `GET /api/ai-tools/manifest` | 外部 AI 配置工具清单、输入 Schema 与三级安全契约 | 本机令牌 |
| `GET /api/ai-tools/guide` | 自描述调用指南（支持 `?format=markdown`） | 本机令牌 |
| `POST /api/ai-tools/call` | 统一配置调用入口（支持分级作用域、幂等键与干跑预演） | 本机令牌 |

安全分级与请求头约束：
- **只读（`read`）**：查询状态、工程、成员与握手探测。
- **写入（`write`）**：幂等登记工程、配置非敏感成员属性与布局。
- **敏感（`sensitive`）**：写入 API Key、删除成员或切换 `direct_trust` 审批策略，必须显式确认（请求体 `confirm: true` 或请求头 `x-ps-confirm: confirm`）。
- 请求头 `x-ps-ai-scope` 可限定最小权限（`read` / `write` / `sensitive` / `full`）；`x-idempotency-key` 确保重放安全。

---

## 4. MCP Stdio Server 工具清单与手动配置参考

运行命令：`node <PROJECTSHOW_ROOT>/mcp-tools/mcp-server.mjs`

- **任务编排工具**：`td_claim_task`、`td_task_context`、`td_request_permission`、`td_ask_user`、`td_submit_delivery`
- **项目/成员/策略配置工具**：`get_status`、`discover_local_clients`、`list_projects`、`register_project`、`list_members`、`upsert_member`、`handshake_member`、`set_approval_policy`

### JSON 客户端参考（Claude Code / Claude Desktop / Cursor / Gemini CLI）

```json
{
  "mcpServers": {
    "projectshow": {
      "command": "node",
      "args": ["<PROJECTSHOW_ROOT>/mcp-tools/mcp-server.mjs"],
      "env": {
        "PROJECTSHOW_DATA_DIR": "<PROJECTSHOW_ROOT>/data"
      }
    }
  }
}
```

### TOML 客户端参考（Codex `~/.codex/config.toml`）

```toml
[mcp_servers.projectshow]
command = "node"
args = ["<PROJECTSHOW_ROOT>/mcp-tools/mcp-server.mjs"]
env = { PROJECTSHOW_DATA_DIR = "<PROJECTSHOW_ROOT>/data" }
```
