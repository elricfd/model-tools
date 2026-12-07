#!/usr/bin/env bash
# serve Qwen4-35B-A3B-Uncensored Q4_K_M on the RX 9070 XT as an OpenAI-compatible endpoint on 10561
# usage: qwen4u-serve.sh [ctx]   default 8192; env QWEN4U_PORT, QWEN4U_CPU_MOE
#
# The weights are ollama's blobs, addressed in place: the GGUF is 36 GB and a second copy would not fit the
# disk. 16 expert layers stay in RAM (--n-cpu-moe); measured on this box, 18 gives 28.9 tok/s and 16 gives
# 40.6, so erring low costs ~30%. Ollama serves the same weights at 10 tok/s because it offloads nothing
# when the card already holds another model.
set -euo pipefail
blobs="${HOME}/.ollama/models/blobs"
model="${blobs}/sha256-15de1f950864ffa55ab2dcfe1da06addb69cff87e83538afed2165024d329e05"
mmproj="${blobs}/sha256-b655d0bee61dd8c7832840d775fc184bf264d606412f1bf19967b5fd2416fead"
bin="${LLAMA_BIN:-$HOME/src/llama.cpp/build/bin}"
ctx="${1:-8192}"
port="${QWEN4U_PORT:-10561}"
moe="${QWEN4U_CPU_MOE:-16}"
exec "$bin/llama-server" \
  -m "$model" \
  --mmproj "$mmproj" --no-mmproj-offload \
  --device Vulkan0 \
  -ot 'per_layer_token_embd=CPU' \
  -ngl 99 --n-cpu-moe "$moe" -c "$ctx" -fa on --jinja -np 1 \
  --cache-type-k q4_0 --cache-type-v q4_0 \
  --reasoning-format none \
  -b 2048 -ub 1024 \
  --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0.0 --repeat-penalty 1.0 \
  --alias qwen4u --host 127.0.0.1 --port "$port"
