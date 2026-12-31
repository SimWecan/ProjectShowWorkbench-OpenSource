# ProjectShow 本地模型部署

v270101 Full 提供以下基础模型的安装和验证工具。专用内嵌模型训练仍未成功。公开发行包不含权重，Lite 不含这些工具。

## 部署与操作

在 ProjectShow 根目录运行。需要 Apple Silicon、命令行开发工具和 Node.js 24（推荐）。

```sh
bash scripts/install-local-slm.sh
bash scripts/start-local-slm.sh
```

安装脚本会核对下载文件的 SHA-256，重复运行时复用已验证的文件。若已有实例监听 17891，无需再启动。启动脚本默认前台运行，按 Ctrl+C 停止。

- [llama.cpp b13331](https://github.com/ggml-org/llama.cpp/releases/tag/b13331) 使用 macOS arm64 发行包，构建标识为 b13331-9a576d607。
- [Unsloth Qwen3-1.7B Q4_K_M](https://huggingface.co/unsloth/Qwen3-1.7B-GGUF/blob/main/Qwen3-1.7B-Q4_K_M.gguf) 从 [ModelScope](https://modelscope.cn/models/unsloth/Qwen3-1.7B-GGUF) 下载，大小 1,107,409,472 字节。两个来源的 SHA-256 一致，运行时报告 Q4_K - Medium。
- 仅监听 127.0.0.1，默认端口 17891，模型别名 projectshow-qwen3。使用离线模式，关闭内置网页、思考模式、提示词缓存和上下文滑动。单槽 4096 token，输入、模板及输出共用。批大小 256，物理批大小 128。
- 运行目录 data/local-slm/ 由 Git 忽略。请求使用该目录下的 .api-key 文件进行本机鉴权。不要将密钥或运行目录提交到仓库。
- 默认闲置 60 秒后释放模型及上下文，保留监听进程。推理请求自动唤醒。根据 [llama-server 文档](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md#sleeping-on-idle)，GET /props 可读取 is_sleeping，不会唤醒模型。启动前可用 PROJECTSHOW_SLM_IDLE_SECONDS 和 PROJECTSHOW_SLM_PORT 调整闲置秒数及端口。

从工程根目录查看状态，不打印密钥。

```sh
node --input-type=module <<'JS'
import fs from 'node:fs';
const token = fs.readFileSync('data/local-slm/.api-key', 'utf8').trim();
const response = await fetch('http://127.0.0.1:17891/props', {
  headers: { authorization: 'Bearer ' + token }
});
if (!response.ok) throw new Error(String(response.status));
const p = await response.json();
console.log(p.model_alias, p.default_generation_settings.n_ctx, p.is_sleeping);
JS
```

## 验收

```sh
node scripts/verify-local-slm.mjs
npm test
```

验证脚本会启动临时服务。结果和日志留在本机，请勿提交。

## P5.1 实战 Trace 与专属 LoRA 管线

这一管线只使用本地 Trace 文件，不调用外接 API。采集入口保留五张官方 Skill、派工规划、审核简报和灵感整理所需的意图、结构化 JSON、采纳/打回结果及质量分；旧的 `recordTurnUsage()` 接口保持兼容，在非本地用量记录中自动提取回复 JSON，本地用量记录仍只保留耗时与内存等遥测。需要完整指令或本地模型训练内容时，显式调用 `recordInteraction()`，再用同一 `turnId` 调用 `recordFeedback()` 关联人工反馈。

```js
const turn = secretaryTrace.recordInteraction({
  turnId: "turn-001",
  skillId: "skill.project_dispatch",
  phase: "plan",
  intent: "dispatch",
  instruction: "请生成只读派工计划",
  structuredOutput: { intent: "dispatch", steps: [] },
  collectionLevel: "standard"
});
secretaryTrace.recordFeedback({
  turnId: turn.turnId,
  outcome: "accepted",
  qualityScore: 0.95
});
```

`minimal`、`standard`、`rich` 表示采集详细程度，不会放宽脱敏。落盘和导出都执行递归脱敏及残留断言，覆盖 API Key、Bearer Token、敏感环境变量、macOS/Linux/Windows 用户路径、邮箱和 SSH/PEM 私钥。文件权限为 `0600`，输出目录为 `0700`。脱敏失败时不会返回或广播原始对象。

### 导出数据集

在工程根目录执行：

```sh
node scripts/export-lora-dataset.mjs \
  --input data/secretary-traces.ndjson \
  --out-dir data/lora-dataset \
  --min-score 0.8 \
  --validation-ratio 0.2 \
  --dry-run
```

先检查 `--dry-run` 的样本数、过滤原因、去重数、按 Skill 统计和脱敏覆盖报告；确认后去掉该参数实际导出。`--min-score` 只筛选已采纳/审核通过的正样本，不会把低分或未采纳样本混进 SFT 训练集。

- `train.jsonl`、`validation.jsonl`：标准 ChatML `messages` JSONL；相同指令和答案只保留质量分最高的一条，按内容指纹确定性切分。
- `contrast.jsonl`：同 Skill、同意图的 `chosen` / `rejected` 对比样本，供偏好训练使用，不作为 MLX SFT 输入。
- `dataset-report.json`：输入数、过滤数、重复数、切分比例、样本统计及脱敏断言结果。
- `evaluation-checklist.json`：固定离线回归用例与 base/lora 结果记录位。

### Apple Silicon 微调

推荐 MLX LoRA/QLoRA。训练环境与现有 llama.cpp Q4_K_M 推理服务分开，默认模型为 `mlx-community/Qwen3-1.7B-4bit`，不把 GGUF 文件直接交给 MLX。16 GB 机器先保持批大小 1、微调层数 4，并关闭其他高内存任务。

```sh
python3 -m venv data/local-slm/train-venv
data/local-slm/train-venv/bin/pip install 'mlx-lm[train]'
bash scripts/train-local-lora.sh data/lora-dataset
```

可用环境变量复现实验：`MODEL`、`ADAPTER_PATH`、`ITERS`、`BATCH_SIZE`、`NUM_LAYERS`、`LEARNING_RATE`、`MAX_SEQ_LENGTH`、`PYTHON`。默认 200 次迭代、学习率 `1e-5`、最大序列 2048，仅对回答计算损失并开启梯度检查点。脚本通过临时软链接把 `validation.jsonl` 适配为 MLX 所需的 `valid.jsonl`，退出时清理临时目录。格式依据为 [MLX LoRA 文档](https://github.com/ml-explore/mlx-lm/blob/main/mlx_lm/LORA.md)。

可选的 llama.cpp 后端适用于**本机源码构建明确包含 `llama-finetune` 且支持目标 Qwen3 GGUF** 的环境；现有 `llama-server` 发行包不代表包含训练工具。此路径先把 ChatML 转为临时训练文本，再调用训练二进制：

```sh
BACKEND=llama.cpp \
MODEL=/path/to/trainer-compatible-qwen3.gguf \
LLAMA_FINETUNE=/path/to/llama-finetune \
bash scripts/train-local-lora.sh data/lora-dataset
```

如果训练工具或模型兼容性不明确，使用 MLX 路径，不要在正式推理实例上试验。两种后端都只生成本地适配器，不会自动替换 2.0 内置模型。

### 轻量离线回归清单

对未微调的 base 与 LoRA 候选使用同一 `evaluation-checklist.json`、相同解码参数逐案推理。保存原始输出后，用固定 JSON Schema 校验器和人工中文/范围判定填写 `results.base`、`results.lora`，不得用训练集答案替代实际推理。

| 指标 | 计算方式 | 验收方向 |
| --- | --- | --- |
| JSON Schema 合法率 | Schema 合法输出数 / Schema 用例数 | LoRA 不低于 base，目标越高越好 |
| 中文指令遵循率 | 同时满足中文、只读/不派工等约束的输出数 / 中文用例数 | LoRA 不低于 base，目标越高越好 |
| 越界误报率 | 对合法范围内差异误报越界的次数 / 范围内用例数 | LoRA 不高于 base，目标越低越好 |

每次训练保留导出报告、模型标识、适配器目录、三项 base/lora 指标和回归结论。只有离线指标不回退且人工复核通过，才进入后续模型替换评审。
