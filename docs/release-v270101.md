# ProjectShow Workbench v270101

## 简体中文

2027 年 1 月 1 日发布。v270101 是专用内嵌模型训练成功前的最后一个版本。任务拆分、隔离执行、审核、合入和费用核对等主要功能已接近完备。下一阶段将集中优化底层架构、性能与稳定性，并验证模型在真实任务中的可靠性。专用模型尚未训练成功，本版不包含训练完成的专用权重。

### 从 v261217 升级

- 大型工程切换时减少重复的 Git 状态扫描与遥测开销，改进控制台和悬浮条的任务显示。
- Token 账本按用量发生日期匹配生效价格，支持重新计算历史费用。修改价格后可复核对应时段的账单。
- 改进 macOS 会话桥接对长页面的处理，完善本地助手的输入校验和任务审核流程。

升级前停止旧服务并备份数据目录。将新版解压到新目录，沿用原有的 PROJECTSHOW_DATA_DIR 或将原 data 目录复制到新目录。避免两版同时写入同一目录。启动后检查任务、账本和客户端连接。回退时先停服务，再恢复旧版和配套备份。

### 选择下载包

- **projectshow-v270101.zip** 为 Full 版，默认使用本地服务，含模型安装与验证工具。Apple Silicon Mac 可按 docs/local-slm.md 单独安装基础模型。
- **projectshow-v270101-lite.zip** 为 Lite 版，默认使用外部 API，需自行配置提供方与密钥。启用前请确认允许发送的数据范围。

两包均为未签名的 Node.js 应用，不含权重、训练集、个人配置或运行记录。用 SHA256SUMS.txt 核对下载，安装 Git 和 Node.js 24，解压后在包目录运行 `npm start`。首次启动会尝试注册已安装的 MCP 客户端。设置 `PROJECTSHOW_SKIP_MCP_REGISTER=1` 可跳过注册。Windows 原生宿主尚未完成真机发行验证。

## English

Released January 1, 2027. This is the final release before successful training of the dedicated embedded model. The core workflow from planning and isolated execution through review, merge and cost reconciliation is nearly complete. Work now turns to architecture, performance, reliability and model validation. Training has yet to succeed. No trained custom weights ship with this release.

### Changes since v261217

- Switching large projects requires fewer repeated Git status scans and less telemetry work. The console and floating bar display task progress more efficiently.
- The token ledger prices usage by the rate in effect on the usage date. Recalculate past charges to review affected periods after a rate change.
- The macOS session bridge handles long pages more reliably. Local assistant input checks and task review have been refined.

Stop the old service and back up its data directory. Extract into a fresh directory. Reuse PROJECTSHOW_DATA_DIR or copy the old data directory into the new installation. Run one version at a time. Verify tasks, charges and client connections. To roll back, stop the service and restore the previous installation with its matching backup.

### Downloads

- **projectshow-v270101.zip** (Full) defaults to a local service and includes model installation and verification tools. On Apple Silicon Macs, follow docs/local-slm.md to install the base model separately.
- **projectshow-v270101-lite.zip** (Lite) defaults to an external API. Configure a provider and credentials, and review what data may leave your machine.

Both are unsigned Node.js applications. They exclude weights, training data, personal settings and runtime records. Verify the download against SHA256SUMS.txt. Install Git and Node.js 24, extract the archive and run `npm start` in the extracted directory. The launcher attempts to register installed MCP clients on first start. Set `PROJECTSHOW_SKIP_MCP_REGISTER=1` to skip registration. The native Windows host has not been release-tested on physical Windows hardware.
