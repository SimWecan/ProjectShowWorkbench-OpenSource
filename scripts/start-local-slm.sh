#!/bin/bash
# ProjectShow P1.1 • private, single-slot Qwen3 runtime for Apple Silicon
set -euo pipefail
umask 077
cd "$(dirname "$0")/../data/local-slm"
model=Qwen3-1.7B-Q4_K_M.gguf
port=${PROJECTSHOW_SLM_PORT:-17891}
# P3.5: 默认长时间低强度常驻窗口（1800s = 30min），同时保留 PROJECTSHOW_SLM_IDLE_SECONDS 覆盖（如 60s 验收）
idle=${PROJECTSHOW_SLM_IDLE_SECONDS:-1800}
kv_type=${PROJECTSHOW_SLM_KV_TYPE:-q8_0}
http_threads=${PROJECTSHOW_SLM_HTTP_THREADS:-2}
[[ $port =~ ^[1-9][0-9]{0,4}$ ]] && ((port <= 65535)) || { echo 'Invalid port' >&2; exit 2; }
[[ $idle =~ ^[1-9][0-9]{0,5}$ ]] || { echo 'Invalid idle timeout' >&2; exit 2; }
[[ $kv_type =~ ^(f16|q8_0|q4_0)$ ]] || { echo 'Invalid KV cache type' >&2; exit 2; }
[[ $http_threads =~ ^[1-9][0-9]?$ ]] || { echo 'Invalid HTTP threads' >&2; exit 2; }
[[ -x runtime/llama-server && -s "$model" ]] || { echo 'Run scripts/install-local-slm.sh first' >&2; exit 1; }
# T9: PROJECTSHOW_SLM_LORA or --lora selects one local GGUF (relative to
# data/local-slm or absolute). --rollback and --enable-lora change a running
# server in place. --base starts a fresh server without loading adapter weights.
adapter=${PROJECTSHOW_SLM_LORA:-}
case "${1:-}" in
  --rollback|--enable-lora)
    [[ $# == 1 ]] || exit 2
    exec node --input-type=module - "$1" <<'JS'
import { LocalSlmProvider } from "../../server/secretary/local-slm.mjs";
const provider = new LocalSlmProvider({ dataDir: "..", keepaliveEnabled: false });
try {
  const result = await provider.setLoraEnabled(process.argv[2] === "--enable-lora");
  console.log(JSON.stringify(result));
} catch (err) {
  console.error(err.statusCode ? err.message : "LoRA 切换失败，请检查模型服务");
  process.exitCode = 1;
} finally { provider.dispose(); }
JS
    ;;
  --base) [[ $# == 1 ]] || exit 2; adapter= ;;
  --lora) [[ $# == 2 && -n $2 ]] || exit 2; adapter=$2 ;;
  "") [[ ! -f .lora-base ]] || adapter= ;;
  *) echo 'Usage: start-local-slm.sh [--lora FILE | --base | --rollback | --enable-lora]' >&2; exit 2 ;;
esac
set --
if [[ -n "$adapter" ]]; then
  # llama.cpp treats commas as additional adapters. Resolve the parent before
  # checking containment so a symlink cannot silently substitute another file.
  invalid_adapter() { echo 'Invalid local GGUF LoRA adapter' >&2; exit 2; }
  [[ "$adapter" == *.gguf && "$adapter" != *,* && "$adapter" != *[[:cntrl:]]* ]] || invalid_adapter
  [[ "$adapter" == /* ]] || adapter="$PWD/$adapter"
  parent=$(cd -P -- "${adapter%/*}" 2>/dev/null && pwd -P) || invalid_adapter
  adapter="$parent/${adapter##*/}"
  [[ "$adapter" == "$(pwd -P)"/* && -f "$adapter" && ! -L "$adapter" && -r "$adapter" &&
     ! "$adapter" -ef "$model" && "$(head -c 4 "$adapter")" == GGUF ]] || invalid_adapter
  set -- --lora "$adapter"
fi
if [[ ! -e .api-key ]]; then
  (set -C; openssl rand -hex 32 > .api-key)
fi
[[ -f .api-key && ! -L .api-key && -s .api-key ]] || exit 1
chmod 600 .api-key
# Avoid inheriting unrelated llama.cpp settings from other local runtimes.
# 低功耗常驻策略：q8_0 KV 量化 + 禁用空闲槽位/提示词缓存 + 精简 HTTP 线程，推理结束即释放多余 KV 缓冲
exec env -i HOME="$HOME" PATH=/usr/bin:/bin TMPDIR="${TMPDIR:-/tmp}" \
  ./runtime/llama-server --offline --host 127.0.0.1 --port "$port" \
  --api-key-file .api-key --no-ui --no-slots --no-mmproj --threads-http "$http_threads" \
  --model "$model" --alias projectshow-qwen3 --ctx-size 4096 --parallel 1 \
  --no-context-shift --cache-ram 0 --no-cache-idle-slots --no-cache-prompt --fit off \
  --cache-type-k "$kv_type" --cache-type-v "$kv_type" \
  --batch-size 256 --ubatch-size 128 --flash-attn on --reasoning off \
  --sleep-idle-seconds "$idle" "$@"
