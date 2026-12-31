# Terrafin ProjectshowWorkbench（projectshow）`v261217` 发布说明

发布日期：2026-12-17（Asia/Shanghai）

产品名称：Terrafin ProjectshowWorkbench（内部工程简称：`projectshow`）

版本：`v261217`（2.0 正式版）

Terrafin ProjectshowWorkbench 2.0 在同一个本地指挥台中交付任务树编排、AI 成员协作、审核与回传、Token 账本、灵感捕获、本地秘书与 2.0 专属 LoRA 工具链，并以两条构建轨道发布：**2.0 内置模型版**与 **Lite 轻量化版**。

## 两条轨道

| 项目 | 2.0 内置模型版（`full`） | Lite 轻量化版（`lite`） |
| --- | --- | --- |
| 默认秘书后端 | `local`（Qwen3-1.7B） | `external-api` |
| 本地模型快照 | 构建时检测到 `data/local-slm` 即打包；也可用 `--with-model` 强制 | 不包含 |
| 本地模型工具链 | 安装、启动、验证、LoRA 数据导出与训练脚本 | 不包含 |
| 本地模型说明文档 | 包含 | 包含（仅供查阅，不提供运行时与脚本） |
| `docs/v2-release.md` 与 README | 包含 | 包含 |
| 网页控制台、任务编排、MCP、原生宿主源码 | 包含 | 包含 |
| 生成启动器 | `start.mjs` 默认 `local` | `start.mjs` 默认 `external-api` |
| 目录 | `projectshow-v261217` | `projectshow-v261217-lite` |

两条轨道共享同一份运行时代码，均附带本地模型说明文档。Lite 的差异体现在发布内容与启动器默认值：不携带大体积模型文件与本地模型工具，适合已经有外接 API Key 的用户。仍可在 Lite 中通过显式设置 `PROJECTSHOW_SECRETARY_PROVIDER` 覆盖默认值，但 Lite 不提供本地模型运行所需的权重与脚本。

### 内置模型版与本地模型快照

- 模型文件：`Qwen3-1.7B-Q4_K_M.gguf`，来自 Unsloth Qwen3-1.7B GGUF（Q4_K_M）；安装脚本使用固定 SHA-256 校验。
- 推理运行时：llama.cpp **b13331**（macOS arm64）；启动参数与低功耗策略见 [本地模型文档](local-slm.md)。
- 安装脚本：`scripts/install-local-slm.sh`；启动脚本：`scripts/start-local-slm.sh`；验证脚本：`scripts/verify-local-slm.mjs`。
- 如果构建时 `data/local-slm` 中已经存在已安装的模型快照，`npm run package:release` 默认将它放入内置模型版的 `data/local-slm/`，`version.json` 的 `modelBundled` 为 `true`。只复制模型文件与 `runtime/`，不会复制 `.api-key`、日志、`server.pid` 或其它用户数据。
- 如果未安装模型快照，内置模型版仍可构建：发行包包含安装脚本，`version.json` 中 `modelBundled` 为 `false`。需要强制打包快照时使用 `--with-model`；找不到快照会以非零退出。
- 本地模型运行时仅支持 **macOS Apple Silicon**。Lite 的本地模型工具不随包分发，但保留的网页与会话代码与 full 一致。

## 构建与产物

在源码根目录执行：

```sh
npm run package:release          # 同时构建 full 与 lite；默认自动检测并打包本地模型快照
npm run package:release:full     # 只构建 full
npm run package:release:lite     # 只构建 lite
```

也可以用同一个脚本：

```sh
node scripts/package-release.mjs --edition both --no-model
node scripts/package-release.mjs --edition full --with-model --model-dir data/local-slm
node scripts/package-release.mjs --edition lite
```

产物位于 `dist/release/`：

- `projectshow-v261217/`：2.0 内置模型版（安装了模型快照时包含 `data/local-slm`）。
- `projectshow-v261217-lite/`：Lite 轻量化版。
- `release-index.json`：两条轨道的索引（目录、默认秘书后端、是否内置模型、文件数、校验和文件摘要）。

每个发行目录包含：

- `version.json`：包名、版本、`edition` / `editionLabel`、默认秘书后端、`modelBundled`、模型信息（有快照时）、`fileCount`、`signed: false` 等。
- `manifest.json`：所有载荷文件的路径、字节数和 SHA-256。
- `SHA256SUMS.txt`：载荷文件（含生成的 `start.mjs` 与模型快照）的 SHA-256 校验表。
- `start.mjs`：跨平台的 `npm start` 入口；读取本目录 `version.json` 的 `defaultSecretaryProvider`，再启动 `server/index.mjs`。显式设置的 `PROJECTSHOW_SECRETARY_PROVIDER` 优先。

## 启动

- 内置模型版：在发行目录运行 `npm start`，或先按 [本地模型文档](local-slm.md) 安装模型；发行目录中的模型快照可直接被本地秘书使用。默认地址 <http://127.0.0.1:7899/console>。
- Lite：在发行目录运行 `npm start`，启动器会把秘书默认后端设为外接 API；在“设置 → 外接云端 API（Lite 兼容模式）”配置 API Key 与模型。`PROJECTSHOW_SECRETARY_PROVIDER` 不应与本地模型混用。
- 原生宿主会继承宿主进程的环境变量；从 `hosts/` 直接构建并启动 Lite 宿主时，也需要在宿主进程中设置 `PROJECTSHOW_SECRETARY_PROVIDER=external-api`。发行包根目录的 `npm start` 会自动设置该项。
- 源码树仍可直接 `npm start`；Lite 模式使用 `PROJECTSHOW_SECRETARY_PROVIDER=external-api npm start`。
- `data/` 是运行数据目录（任务、账本、历史、记忆、API 密钥隔离仓等）；除内置模型的模型快照外，它不属于发行包。用户数据不会因为构建发行包而被复制。

## V2.0 功能要点

- **本地秘书与 2.0 模型工具**：Qwen3 本地服务、低功耗保活、脱敏 Trace、LoRA 数据导出/评估清单与训练脚本；适配器不会自动替换内置模型。
- **任务编排与证据链**：任务树、依赖解锁、状态门禁、派工建议、模型战绩画像、多工作区冲突雷达、Token/文件震荡熔断与送审前静默预检。
- **审核闭环**：右栏改动审查、打回返工、合并冲突提示、提交草稿与当日工程摘要。
- **协作体验**：优先展示三栏控制台、悬浮条与原生宿主、多个 AI 成员的握手与对话、灵感快速捕获与本地归类。
- **安全与可验证**：回环监听、数据目录隔离、脱敏、发布包白名单、明文凭证扫描、CI 静态门禁与 SHA-256 校验。

## 验证与限制

- 源码验证：`npm test`；静态门禁：`node scripts/ci-check.mjs --static`；发行构建：`npm run package:release`。
- 发行包元数据如实标记 `signed: false`。当前未提供代码签名或公证；请用 `SHA256SUMS.txt` 校验文件完整性。
- 本地模型仅支持 macOS Apple Silicon；Windows 宿主源码和启动文件随包提供，但本版本没有在 Windows 真机完成发布验收。
- V2.0 不随包附带训练完成的 LoRA 适配器。Trace、数据集导出与训练脚本按 [本地模型文档](local-slm.md) 的流程使用；训练后的适配器需要按离线回归清单复核。
- 外接 API 模式依赖用户自己的 API Key 与服务；密钥只存储在本机隔离密钥仓，不写入发行包或日志。
