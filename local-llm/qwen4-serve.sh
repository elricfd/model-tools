#!/usr/bin/env bash
# serve Qwen4-35B-A3B GSQ-RCO IQ3_XXS on the RX 9070 XT as an OpenAI-compatible endpoint
# usage: qwen4-serve.sh [ctx]   default 262144; env QWEN4_PORT (10560), QWEN4_CPU_MOE (expert layers kept in RAM)
set -euo pipefail
dir="${QWEN4_DIR:-$HOME/models/qwen4-35b-a3b}"
bin="${LLAMA_BIN:-$HOME/src/llama.cpp/build/bin}"
ctx="${1:-262144}"
port="${QWEN4_PORT:-10560}"
# 14.0 GB of weights want the GPU at -ngl 99 and the card has ~14.3 GB free with the desktop up, so some
# routed-expert layers live in RAM: that is the tweet's trick, and with 60 GB of RAM it costs little decode
# speed because only 8 of 256 experts are touched per token
moe="${QWEN4_CPU_MOE:-14}"
exec "$bin/llama-server" \
  -m "$dir/Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf" \
  --mmproj "$dir/mmproj-Qwen4-35B-A3B-BF16.gguf" --no-mmproj-offload \
  --device Vulkan0 \
  -ot 'per_layer_token_embd=CPU' \
  -ngl 99 --n-cpu-moe "$moe" -c "$ctx" -fa on --jinja -np 1 \
  --cache-type-k q4_0 --cache-type-v q4_0 \
  --reasoning-format none \
  -b 2048 -ub 1024 \
  --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0.0 --repeat-penalty 1.0 \
  --alias qwen4 --host 127.0.0.1 --port "$port"
