#!/usr/bin/env bash
set -euo pipefail

sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:?Set ANDROID_HOME to the Android SDK}}
tools="$sdk/build-tools/36.0.0"
output=${1:-dist/android}

gradle -p android :app:testDebugUnitTest :app:assembleDebug

# Verify the exact build above, ignoring any other APKs in the Gradle tree.
apk=android/app/build/outputs/apk/debug/app-debug.apk
if [[ ! -f "$apk" ]]; then
  echo "Missing Android debug APK: $apk" >&2
  exit 1
fi
python3 - "$apk" <<'PY'
import pathlib
import sys
import zipfile

apk = pathlib.Path(sys.argv[1])
with zipfile.ZipFile(apk) as archive:
    libs = [entry for entry in archive.namelist() if entry.endswith(".so")]
    if libs:
        raise SystemExit(f"APK must not include native libraries: {libs}")
    print(f"APK: {apk.stat().st_size} bytes; no native libraries")
PY

"$tools/apksigner" verify "$apk"
version=$(node -p "require('./package.json').version")
version_code=$(node -p 'const [major, minor, patch] = require("./package.json").version.split(/[.-]/).map(Number); major * 1e6 + minor * 1e3 + patch')
metadata=$("$tools/aapt" dump badging "$apk")
if [[ "$metadata" != "package: name='local.dsh.client' versionCode='$version_code' versionName='$version'"* ]]; then
  echo "APK package name or version does not match local.dsh.client $version ($version_code)" >&2
  exit 1
fi
mkdir -p "$output"
# Keep the published workflow filename; this APK is no longer ABI-specific.
cp "$apk" "$output/DSH-Client-arm64-v8a-debug.apk"
