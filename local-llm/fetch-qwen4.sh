#!/usr/bin/env bash
# fetch the Qwen4-35B-A3B GSQ-RCO IQ3_XXS build, its n-gram table and the vision projector
# runs on the host; resumable, so re-running after a drop continues where it stopped
set -euo pipefail
dir="${QWEN4_DIR:-$HOME/models/qwen4-35b-a3b}"
mkdir -p "$dir" && cd "$dir"
repo=ISTA-DASLab/Qwen4-35B-A3B-GSQ-RCO-GGUF
# Q8_0 table, not BF16: one lookup per token from RAM, so its type changes neither VRAM nor speed (model card)
# and it is 19 GB less on disk
"$HOME/.local/bin/uvx" --from 'huggingface_hub[cli,hf_xet]' hf download "$repo" \
  Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf \
  ngram/Qwen4-35B-A3B-ngram-Q8_0.gguf \
  mmproj-Qwen4-35B-A3B-BF16.gguf \
  --local-dir .
# llama.cpp loads the table as the build's second split, or directly with --ple
ln -sf ngram/Qwen4-35B-A3B-ngram-Q8_0.gguf Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00002-of-00002.gguf
echo done
