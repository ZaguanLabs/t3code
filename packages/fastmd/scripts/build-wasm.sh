#!/usr/bin/env bash
set -euo pipefail

PKG_DIR="$(cd "$(dirname "$0")/.." && pwd)"
REPO_ROOT="$(cd "$PKG_DIR/../.." && pwd)"
FASTMD_DIR="$REPO_ROOT/native/fastmd"
OUT_DIR="$PKG_DIR/src/wasm"

mkdir -p "$OUT_DIR"

# Compile slim #![no_std] fastmd-wasm (with math, without highlight) to wasm32-unknown-unknown.
# Uses preinstalled wasm32 target if available, else falls back to RUSTC_BOOTSTRAP -Z build-std=core,alloc.
cd "$FASTMD_DIR"

RUSTFLAGS="${RUSTFLAGS:-} -C strip=symbols -Zunstable-options -Cpanic=immediate-abort"
export RUSTFLAGS

if rustc --print target-libdir --target wasm32-unknown-unknown >/dev/null 2>&1 && \
   ls "$(rustc --print target-libdir --target wasm32-unknown-unknown)"/libcore*.rlib >/dev/null 2>&1; then
  cargo build --target wasm32-unknown-unknown --profile wasm-release -p fastmd-wasm --no-default-features --features math
else
  RUSTC_BOOTSTRAP=1 cargo build --target wasm32-unknown-unknown --profile wasm-release -p fastmd-wasm --no-default-features --features math \
    -Z build-std=core,alloc
fi

WASM_SRC="$FASTMD_DIR/target/wasm32-unknown-unknown/wasm-release/fastmd_wasm.wasm"
cp "$WASM_SRC" "$OUT_DIR/fastmd.wasm"

# Optional wasm-opt pass if binaryen is installed on the host.
if command -v wasm-opt >/dev/null 2>&1; then
  wasm-opt -Os "$OUT_DIR/fastmd.wasm" -o "$OUT_DIR/fastmd.wasm"
fi

# Generate synchronous base64 module (matches browser, Electron, Node.js, and Vitest without fetch).
node --input-type=module -e '
import fs from "node:fs";
import zlib from "node:zlib";
const wasmPath = process.argv[1];
const mjsPath = process.argv[2];
const dtsPath = process.argv[3];
const bytes = fs.readFileSync(wasmPath);
const b64 = bytes.toString("base64");
const mjs = `const s = atob(${JSON.stringify(b64)});\nconst b = new Uint8Array(s.length);\nfor (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);\nexport default b;\n`;
fs.writeFileSync(mjsPath, mjs);
fs.writeFileSync(dtsPath, "declare const bytes: Uint8Array<ArrayBuffer>;\nexport default bytes;\n");
const gz = zlib.gzipSync(bytes).byteLength;
console.log(`Built fastmd.wasm: ${(bytes.byteLength / 1024).toFixed(1)} KB raw (${(gz / 1024).toFixed(1)} KB gzip)`);
' "$OUT_DIR/fastmd.wasm" "$OUT_DIR/fastmd.wasm.mjs" "$OUT_DIR/fastmd.wasm.d.mts"
