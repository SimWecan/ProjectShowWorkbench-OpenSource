#!/bin/bash
# ProjectShow 2.0 Qwen3-1.7B local LoRA launcher for Apple Silicon.
set -euo pipefail
umask 077

ROOT=$(cd "$(dirname "$0")/.." && pwd)

# 按需端侧增量：由 Node 调度器核验真实反馈、机器空闲、单实例锁和训练指纹。
# 手工指定数据目录的直接训练保持原行为，不绕过人工实验入口。
if [[ ${1:-} == "--auto" ]]; then
  shift
  exec node "$ROOT/scripts/auto-mlx-incremental.mjs" "$@"
fi

DATA_DIR=${1:-"$ROOT/data/lora-dataset"}
BACKEND=${BACKEND:-mlx}
ADAPTER_PATH=${ADAPTER_PATH:-"$ROOT/data/local-slm/adapters-qwen3-projectshow"}
ITERS=${ITERS:-200}
BATCH_SIZE=${BATCH_SIZE:-1}
NUM_LAYERS=${NUM_LAYERS:-4}
LEARNING_RATE=${LEARNING_RATE:-1e-5}
MAX_SEQ_LENGTH=${MAX_SEQ_LENGTH:-2048}

[[ $(uname -sm) == "Darwin arm64" ]] || {
  echo "需要 Apple Silicon Mac（Darwin arm64）。" >&2
  exit 1
}
[[ -s "$DATA_DIR/train.jsonl" ]] || {
  echo "缺少训练集：$DATA_DIR/train.jsonl；请先运行 scripts/export-lora-dataset.mjs。" >&2
  exit 1
}
mkdir -p "$ADAPTER_PATH" "$ROOT/data/local-slm"
chmod 700 "$ADAPTER_PATH" "$ROOT/data/local-slm"

if [[ "$BACKEND" == "mlx" ]]; then
  MODEL=${MODEL:-mlx-community/Qwen3-1.7B-4bit}
  if [[ -z ${PYTHON:-} && -x "$ROOT/data/local-slm/train-venv/bin/python" ]]; then
    PYTHON="$ROOT/data/local-slm/train-venv/bin/python"
  fi
  PYTHON=${PYTHON:-python3}
  "$PYTHON" -c 'import mlx_lm' 2>/dev/null || {
    echo "未安装 mlx-lm。请先执行：" >&2
    echo "  python3 -m venv data/local-slm/train-venv" >&2
    echo "  data/local-slm/train-venv/bin/pip install 'mlx-lm[train]'" >&2
    exit 1
  }

  # mlx-lm 固定读取 train.jsonl / valid.jsonl；导出文件仍保留通用名称 validation.jsonl。
  STAGE=$(mktemp -d "$ROOT/data/local-slm/mlx-data.XXXXXX")
  trap 'rm -rf "$STAGE"' EXIT
  ln -s "$DATA_DIR/train.jsonl" "$STAGE/train.jsonl"
  [[ -s "$DATA_DIR/validation.jsonl" ]] && ln -s "$DATA_DIR/validation.jsonl" "$STAGE/valid.jsonl"

  "$PYTHON" -m mlx_lm.lora \
    --model "$MODEL" \
    --train \
    --data "$STAGE" \
    --adapter-path "$ADAPTER_PATH" \
    --iters "$ITERS" \
    --batch-size "$BATCH_SIZE" \
    --num-layers "$NUM_LAYERS" \
    --learning-rate "$LEARNING_RATE" \
    --max-seq-length "$MAX_SEQ_LENGTH" \
    --mask-prompt \
    --grad-checkpoint
elif [[ "$BACKEND" == "llama.cpp" ]]; then
  # 可选实验后端：需要本机 llama.cpp 构建包含 finetune，且该构建支持所用 Qwen3 GGUF。
  LLAMA_FINETUNE=${LLAMA_FINETUNE:-llama-finetune}
  : "${MODEL:?llama.cpp 后端需显式设置 MODEL 为训练兼容的 Qwen3 GGUF 路径}"
  [[ -f "$MODEL" ]] || { echo "模型不存在：$MODEL" >&2; exit 1; }
  if [[ "$LLAMA_FINETUNE" == */* ]]; then
    [[ -x "$LLAMA_FINETUNE" ]] || { echo "不可执行：$LLAMA_FINETUNE" >&2; exit 1; }
  else
    command -v "$LLAMA_FINETUNE" >/dev/null || {
      echo "找不到 llama-finetune；请从支持训练工具的 llama.cpp 源码构建，或改用默认 MLX 后端。" >&2
      exit 1
    }
  fi

  STAGE=$(mktemp -d "$ROOT/data/local-slm/llama-data.XXXXXX")
  trap 'rm -rf "$STAGE"' EXIT
  TRAIN_TEXT="$STAGE/train-chatml.txt"
  node - "$DATA_DIR/train.jsonl" "$TRAIN_TEXT" <<'NODE'
const fs = require('node:fs');
const [input, output] = process.argv.slice(2);
const lines = fs.readFileSync(input, 'utf8').split(/\r?\n/).filter(Boolean);
const text = lines.map((line) => {
  const sample = JSON.parse(line);
  if (!Array.isArray(sample.messages)) throw new Error('ChatML messages 缺失');
  return sample.messages.map((message) =>
    `<|im_start|>${message.role}\n${message.content}<|im_end|>`
  ).join('\n') + '\n';
}).join('\n');
fs.writeFileSync(output, text, { mode: 0o600 });
NODE

  "$LLAMA_FINETUNE" \
    --model-base "$MODEL" \
    --train-data "$TRAIN_TEXT" \
    --lora-out "$ADAPTER_PATH/projectshow-ITERATION.gguf" \
    --adam-iter "$ITERS" \
    --batch "$BATCH_SIZE" \
    --ctx "$MAX_SEQ_LENGTH" \
    --threads "${THREADS:-6}" \
    --use-checkpointing
else
  echo "未知 BACKEND：$BACKEND（可选 mlx 或 llama.cpp）" >&2
  exit 1
fi

echo "LoRA 适配器输出：$ADAPTER_PATH"
