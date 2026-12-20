#!/usr/bin/env bash
set -euo pipefail

BIN_DIR="${1:-build/v1.25-bin}"

if [ ! -d "$BIN_DIR" ]; then
  echo "[verify-bin] ERROR: Directory not found: $BIN_DIR" >&2
  exit 1
fi

FILE_COUNT=0
TOTAL_BYTES=0
MAX_DATA_BYTES=1457664 # 2847 data sectors * 512 bytes (1.44 MB FAT12)

shopt -s nullglob
for file in "$BIN_DIR"/*; do
  [ -f "$file" ] || continue
  base="$(basename "$file")"
  size=$(wc -c < "$file" | tr -d ' ')

  if [ "$size" -le 0 ] || [ "$size" -ge 1400000 ]; then
    echo "[verify-bin] ERROR: Invalid size for $base: $size bytes" >&2
    exit 1
  fi

  if ! printf '%s' "$base" | grep -Eq '^[A-Z0-9!#$%&'\''()\-\@^_{}~]{1,8}(\.[A-Z0-9!#$%&'\''()\-\@^_{}~]{1,3})?$'; then
    echo "[verify-bin] ERROR: Invalid 8.3 uppercase DOS filename: $base" >&2
    exit 1
  fi

  if command -v shasum >/dev/null 2>&1; then
    hash=$(shasum -a 256 "$file" | awk '{print $1}')
  else
    hash=$(sha256sum "$file" | awk '{print $1}')
  fi

  printf "[verify-bin] OK %-12s %8d bytes  sha256:%s\n" "$base" "$size" "${hash:0:16}"
  FILE_COUNT=$((FILE_COUNT + 1))
  TOTAL_BYTES=$((TOTAL_BYTES + size))
done

if [ "$FILE_COUNT" -eq 0 ]; then
  echo "[verify-bin] ERROR: No files found in $BIN_DIR" >&2
  exit 1
fi

if [ "$TOTAL_BYTES" -gt "$MAX_DATA_BYTES" ]; then
  echo "[verify-bin] ERROR: Total size ($TOTAL_BYTES B) exceeds 1.44 MB FAT12 data area ($MAX_DATA_BYTES B)" >&2
  exit 1
fi

echo "[verify-bin] Verified $FILE_COUNT file(s), total $TOTAL_BYTES bytes."
