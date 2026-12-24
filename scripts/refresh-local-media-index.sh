#!/usr/bin/env bash
set -euo pipefail
umask 027

SOURCE="${WATCH_MEDIA_HOST_ROOT:?Configure WATCH_MEDIA_HOST_ROOT}"
PREFIX="${WATCH_MEDIA_INDEX_PREFIX:-/media}"
DEST="${WATCH_MEDIA_INDEX_FILE:?Configure WATCH_MEDIA_INDEX_FILE}"
MIN_FILES="${WATCH_MEDIA_MIN_FILES:-1}"

SOURCE="$(realpath -e -- "$SOURCE")"

[[ -d "$SOURCE" && "$SOURCE" != "/" ]]
[[ "$PREFIX" == /* && "$PREFIX" != "/" ]]
[[ "$MIN_FILES" =~ ^[0-9]+$ ]]

mkdir -p "$(dirname "$DEST")"

TMP="$(mktemp "$(dirname "$DEST")/.media-index.XXXXXX")"
trap 'rm -f -- "$TMP"' EXIT

find "$SOURCE" -type f \
  \( -iname '*.mkv' \
     -o -iname '*.mp4' \
     -o -iname '*.avi' \
     -o -iname '*.mov' \
     -o -iname '*.webm' \
     -o -iname '*.m4v' \) \
  -printf '%P\0' |
python3 -c '
import sys
prefix = sys.argv[1].rstrip("/")
for raw in sys.stdin.buffer.read().split(b"\0"):
    if not raw:
        continue
    try:
        name = raw.decode("utf-8")
    except UnicodeDecodeError:
        continue
    if "\\" in name or any(ord(c) < 32 or ord(c) == 127 for c in name):
        continue
    print(prefix + "/" + name)
' "$PREFIX" |
LC_ALL=C sort -u > "$TMP"

COUNT="$(wc -l < "$TMP")"

if (( COUNT < MIN_FILES )); then
    echo "Index refresh aborted: only $COUNT media files found." >&2
    exit 1
fi

chmod 640 "$TMP"
mv -- "$TMP" "$DEST"

echo "Media index updated: $COUNT files."
