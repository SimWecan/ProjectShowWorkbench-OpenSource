# TerraFin ProjectShow Workbench

[简体中文](#zh) · [English](#en) · [MITNC-1.0](LICENSE)

<a id="zh"></a>
## 简体中文

[产品页](https://software.terrafin.top/projectshow.html)

**v270101** ｜ 本地优先的多 AI 编程工作台。把开发需求拆成任务树，为并行任务分配独立的 Git 工作树，在合入前检查代码差异和验证结果。控制台还提供 Token 账本、灵感采集与 MCP 工具接入。

### 2027 年 1 月 1 日发布

这是专用内嵌模型训练成功前的最后一个版本。主要功能已接近完备，下一阶段聚焦底层架构、性能、稳定性与模型验证。本版改进了大型工程切换和 macOS 长页面会话采集，账本支持按生效日期计价和重算历史费用。专用模型尚未训练成功。

[下载 Full 或 Lite](https://github.com/SimWecan/ProjectShowWorkbench-OpenSource/releases/tag/v270101) · [升级与回退](docs/release-v270101.md) · [客户端配置](AI_SETUP.md)

两个下载包都不含模型权重。解压后运行 `npm start`，首次启动会尝试注册已安装的 MCP 客户端。设置 `PROJECTSHOW_SKIP_MCP_REGISTER=1` 可跳过注册。可先运行 `npm run register:mcp -- --dry-run` 预览。对公源码包含应用、构建工具与对应测试，内部训练数据、机器配置与验收记录不随版本公开。

> **对公发布与隐私声明**
>
> 仅在确认发布新版本时统一更新对公仓库。严禁公开个人信息、开发者私人邮箱、本机路径、设备和内网标识、访问凭证、对话或运行记录。发布前须检查源码、文档、图片元数据及 Git 历史。提交作者、提交者及附注标签创建者均须使用 GitHub noreply 邮箱。

### 从源码启动

准备 Git 和 Node.js（`^22.13.0 || >=23.4.0`），推荐 Node.js 24。运行完整测试另需 Python 3.12。核心服务没有需要额外安装的 npm 运行依赖。

```sh
git clone https://github.com/SimWecan/ProjectShowWorkbench-OpenSource.git
cd ProjectShowWorkbench-OpenSource
npm start
```

打开[工作台](http://127.0.0.1:7899/console)，添加一个本地 Git 工程，创建任务并选择执行成员。可从[悬浮条](http://127.0.0.1:7899/floatbar)查看状态。服务默认仅监听回环地址，运行数据写入 `data/`。可通过 `PROJECTSHOW_PORT` 和 `PROJECTSHOW_DATA_DIR` 指定端口和数据目录。

- **本地模型**适用于 Apple Silicon Mac。权重单独安装，详见[本地部署](docs/local-slm.md)。
- **外接 API** 可在设置中使用自己的服务与密钥。外接请求会把所选内容发送给对应提供方，请先检查数据范围。
- **工程介绍**可下载源码后直接打开 [index.html](index.html)，浏览交互原型、[架构说明](ai-task-command-center-design.html)和[扩展设计](ai-task-command-center-extensions.html)。原型展示设计目标，实际功能见[发行说明](docs/release-v270101.md)。

### 检查与打包

```sh
npm run ci:check -- --static
npm test
node scripts/package-release.mjs --edition both --no-model
```

输出位于 `dist/release/`。Full 包保留模型工具，Lite 默认使用外部 API。上述命令不打包模型权重。Windows 原生宿主未完成真机发布验证。

自有代码采用 [MIT + NO CLAUDE License](LICENSE)（`LicenseRef-MITNC-1.0`）。这是源码可用许可，第 2 条列明的排除方不获授权。复制和分发须保留版权、许可及排除条款。第三方组件、模型和数据遵循各自许可。

---

<a id="en"></a>
## English

[Product page](https://software.terrafin.top/projectshow.html)

**v270101** | A local-first workspace for coordinating AI coding tools. Break a project into tasks, isolate parallel changes in Git worktrees, and review diffs and verification results before merging. The console includes a token ledger, idea capture and MCP tools.

### January 1, 2027 release

This is the last release before successful training of the dedicated embedded model. Core features are nearly complete. The next phase focuses on architecture, performance, reliability and model validation. This release improves large-project switching and capture of long pages on macOS. The ledger supports effective-dated rates and recalculation of historical charges. Training of the dedicated model has yet to succeed.

[Download Full or Lite](https://github.com/SimWecan/ProjectShowWorkbench-OpenSource/releases/tag/v270101) · [Upgrade and rollback](docs/release-v270101.md) · [Client setup](AI_SETUP.md)

Both downloads exclude model weights. Extract and run `npm start`. The launcher attempts to register installed MCP clients on first start. Set `PROJECTSHOW_SKIP_MCP_REGISTER=1` to skip registration or preview changes with `npm run register:mcp -- --dry-run`. The public source includes the application, build tools and related tests. Training data, machine settings and internal evaluation records stay private.

> **Public releases and privacy**
>
> The public repository is updated only when a new release is confirmed. Never publish personal information, private developer email addresses, local paths, device or network identifiers, credentials, conversations or runtime records. Review source files, documentation, image metadata and Git history before publication. Authors, committers and annotated tag creators must use GitHub noreply addresses.

### Run from source

Install Git and Node.js (`^22.13.0 || >=23.4.0`). We recommend Node.js 24. Use Python 3.12 for the full test suite. The core service needs no additional npm runtime dependencies.

```sh
git clone https://github.com/SimWecan/ProjectShowWorkbench-OpenSource.git
cd ProjectShowWorkbench-OpenSource
npm start
```

Open the [console](http://127.0.0.1:7899/console), add a local Git project, create a task and select an agent. Use the [floating bar](http://127.0.0.1:7899/floatbar) to monitor progress. The server listens on loopback by default. Runtime data stays in `data/`. Set `PROJECTSHOW_PORT` and `PROJECTSHOW_DATA_DIR` to override the port and data directory.

- **Local model** support targets Apple Silicon Macs. Install weights separately using the [local setup guide](docs/local-slm.md).
- **External API** mode uses a provider and key you configure in Settings. Review what will be sent to the provider before enabling it.
- **Project tour** — Open [index.html](index.html) locally to explore the interactive prototype, [architecture](ai-task-command-center-design.html) and [extension design](ai-task-command-center-extensions.html). See the [release notes](docs/release-v270101.md) for shipped features. The supporting guides are in Chinese.

### Verify and package

```sh
npm run ci:check -- --static
npm test
node scripts/package-release.mjs --edition both --no-model
```

Packages appear in `dist/release/`. Full includes local model tools and Lite defaults to an external API. The command above excludes model weights. The native Windows host has not been release-tested on physical Windows hardware.

Original code is available under the [MIT + NO CLAUDE License](LICENSE) (`LicenseRef-MITNC-1.0`). This source-available license excludes the parties named in Section 2. Keep the copyright, license and exclusion terms when copying or distributing the code. Third-party components, models and data retain their own licenses.
