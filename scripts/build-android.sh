#!/usr/bin/env bash
set -euo pipefail

sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:?Set ANDROID_HOME to the Android SDK}}
ndk=${NDK_HOME:-"$sdk/ndk/28.0.13004108"}
tools="$sdk/build-tools/36.0.0"

gradle -p android :app:assembleDebug

# Verify the exact build above, ignoring any other APKs in the Gradle tree.
apk=android/app/build/outputs/apk/debug/app-debug.apk
if [[ ! -f "$apk" ]]; then
  echo "Missing Android debug APK: $apk" >&2
  exit 1
fi
python3 - "$apk" "$ndk/toolchains/llvm/prebuilt/$(uname -s | tr '[:upper:]' '[:lower:]')-x86_64/bin/llvm-readelf" <<'PY'
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile

apk = pathlib.Path(sys.argv[1])
with zipfile.ZipFile(apk) as archive:
    libs = [entry for entry in archive.infolist()
            if entry.filename.startswith("lib/") and entry.filename.endswith(".so")]
    abis = {entry.filename.split("/")[1] for entry in libs}
    if abis != {"arm64-v8a"}:
        raise SystemExit(f"Expected only arm64-v8a, got {sorted(abis)}")
    library = "lib/arm64-v8a/libdsh_shell_core.so"
    if library not in archive.namelist():
        raise SystemExit("Missing DSH Client native library")
    with tempfile.NamedTemporaryFile() as elf, archive.open(library) as source:
        shutil.copyfileobj(source, elf)
        elf.flush()
        sections = subprocess.check_output([sys.argv[2], "--sections", "--wide", elf.name], text=True)
    if re.search(r"\.(?:z?debug_|symtab\b)", sections):
        raise SystemExit("DSH Client native library still contains debug or static symbol sections")
    print(f"APK: {apk.stat().st_size} bytes; native libraries: {sum(entry.file_size for entry in libs)} bytes (uncompressed)")
PY

"$tools/apksigner" verify "$apk"
version=$(node -p "require('./package.json').version")
metadata=$("$tools/aapt" dump badging "$apk")
if [[ "$metadata" != "package: name='local.dsh.client' "*" versionName='$version'"* ]]; then
  echo "APK package name or version does not match local.dsh.client $version" >&2
  exit 1
fi
mkdir -p dist/android
cp "$apk" dist/android/DSH-Client-arm64-v8a-debug.apk
