#!/usr/bin/env bash
# build llama.cpp with Vulkan for the RX 9070 (gfx1201), no root needed
# why Vulkan and not HIP: the ROCm runtime is installed but hipblas-devel/rocblas-devel are not, and
# installing them needs sudo; the LunarG SDK tarball gives headers and glslc in the home directory, and
# the loader (libvulkan.so.1) and RADV are already on the system
set -euo pipefail
src="${LLAMA_SRC:-$HOME/src/llama.cpp}"
sdk=$(ls -d "$HOME"/src/vulkansdk/*/x86_64 | tail -1)
export VULKAN_SDK="$sdk" PATH="$sdk/bin:$HOME/.local/bin:$PATH"
# the SDK ships no libvulkan.so dev link that matches the system loader; point cmake at the runtime one
cd "$src"
cmake -B build -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DGGML_VULKAN=ON -DGGML_NATIVE=ON -DLLAMA_CURL=OFF -DLLAMA_BUILD_TESTS=OFF \
  -DVulkan_INCLUDE_DIR="$sdk/include" -DVulkan_LIBRARY=/usr/lib64/libvulkan.so.1 \
  -DVulkan_GLSLC_EXECUTABLE="$sdk/bin/glslc"
cmake --build build --target llama-server llama-cli llama-bench -j"$(nproc)"
ls -la build/bin/llama-server
