#!/usr/bin/env bash
set -euo pipefail

main=src-tauri/gen/android/app/src/main
activity="$main/java/local/dsh/client/MainActivity.kt"
test -f "$activity"
test -d "$main/res"

# Use Tauri's icon generator without rewriting the checked-in desktop icons.
icons=$(mktemp -d)
trap 'rm -rf -- "$icons"' EXIT
npm run tauri icon -- src-tauri/icons/icon.png --output "$icons"
cp -R "$icons/android/." "$main/res/"

cp src-tauri/android/MainActivity.kt "$activity"
