#!/bin/sh
# Renders creative.html into public/images/nudges/<name>.jpg (1080x1080) with headless Chrome + Python Pillow.
set -e
cd "$(dirname "$0")"
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
OUT=../../../public/images/nudges
TMP=$(mktemp -d)
mkdir -p "$OUT"
for f in photos/*.jpg; do
  name=$(basename "$f" .jpg)
  "$CHROME" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 \
    --window-size=1080,1300 --allow-file-access-from-files --virtual-time-budget=3000 \
    --screenshot="$TMP/$name.png" "file://$PWD/creative.html?t=$name" >/dev/null 2>&1
  python3 -c "
from PIL import Image; import sys
im = Image.open(sys.argv[1]).convert('RGB').crop((0, 0, 1080, 1080))
im.save(sys.argv[2], quality=86, optimize=True, progressive=True)" "$TMP/$name.png" "$OUT/$name.jpg"
  echo "$OUT/$name.jpg"
done
rm -rf "$TMP"
