#!/bin/bash
# Reproducible Apple Silicon installation. Downloads stay outside source control.
set -euo pipefail
umask 077
[[ $(uname -sm) == 'Darwin arm64' ]] || { echo 'Requires an Apple Silicon Mac' >&2; exit 1; }
cd "$(dirname "$0")/.."
mkdir -p data/local-slm
cd data/local-slm
chmod 700 .
fetch_verified() {
  local file=$1 url=$2 sha=$3
  if [[ ! -f "$file" ]]; then
    curl --proto '=https' --proto-redir '=https' -fLsS --retry 3 --retry-all-errors \
      --connect-timeout 20 --speed-limit 4096 --speed-time 60 -C - -o "$file.part" "$url"
    echo "$sha  $file.part" | shasum -a 256 -c -
    mv "$file.part" "$file"
  else
    echo "$sha  $file" | shasum -a 256 -c -
  fi
}
fetch_verified b13331.tar.gz \
  https://github.com/ggml-org/llama.cpp/releases/download/b13331/llama-b13331-bin-macos-arm64.tar.gz \
  70f1232461e26b002b1fe414e355fb4e5da89aac935632df3f035c683294881b
fetch_verified Qwen3-1.7B-Q4_K_M.gguf \
  https://modelscope.cn/models/unsloth/Qwen3-1.7B-GGUF/resolve/master/Qwen3-1.7B-Q4_K_M.gguf \
  b139949c5bd74937ad8ed8c8cf3d9ffb1e99c866c823204dc42c0d91fa181897
if [[ ! -d runtime ]]; then
  stage=$(mktemp -d runtime.XXXXXX)
  tar -xzf b13331.tar.gz -C "$stage" --strip-components 1
  mv "$stage" runtime
fi
runtime/llama-server --version 2>&1 | grep 'build 13331, commit 9a576d607'
