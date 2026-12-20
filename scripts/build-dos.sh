#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD_DIR="$ROOT_DIR/build"
ASM_DIR="$ROOT_DIR/toolchain/asm"

mkdir -p "$BUILD_DIR"

assemble_file() {
  local src="$1"
  local out="$2"
  if command -v nasm >/dev/null 2>&1; then
    nasm -f bin "$src" -o "$out"
  else
    npx tsx "$ROOT_DIR/toolchain/asm8086.ts" "$src" -o "$out"
  fi
}

echo "[build-dos] Assembling boot.asm..."
assemble_file "$ASM_DIR/boot.asm" "$BUILD_DIR/boot.bin"

echo "[build-dos] Assembling doskernel.asm..."
assemble_file "$ASM_DIR/doskernel.asm" "$BUILD_DIR/doskernel.bin"

echo "[build-dos] Assembling hello.asm..."
assemble_file "$ASM_DIR/hello.asm" "$BUILD_DIR/hello.com"

echo "[build-dos] Assembling tbasic.asm..."
assemble_file "$ASM_DIR/tbasic.asm" "$BUILD_DIR/tbasic.com"

BOOT_SIZE=$(wc -c < "$BUILD_DIR/boot.bin" | tr -d ' ')
if [ "$BOOT_SIZE" -ne 512 ]; then
  echo "[build-dos] ERROR: boot.bin must be 512 bytes, got $BOOT_SIZE" >&2
  exit 1
fi

KERNEL_SIZE=$(wc -c < "$BUILD_DIR/doskernel.bin" | tr -d ' ')
if [ "$KERNEL_SIZE" -gt 8192 ]; then
  echo "[build-dos] ERROR: doskernel.bin exceeds 16 sectors (8192 bytes): $KERNEL_SIZE" >&2
  exit 1
fi

echo "[build-dos] OK: boot.bin=${BOOT_SIZE}B, doskernel.bin=${KERNEL_SIZE}B"
