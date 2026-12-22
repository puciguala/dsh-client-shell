#!/usr/bin/env bash
set -euo pipefail

bash scripts/prepare-android.sh

# Keep Gradle's installable debug signature, but not the bulky Rust debug payload.
export CARGO_PROFILE_DEV_DEBUG=0
export CARGO_PROFILE_DEV_STRIP=symbols
export CARGO_PROFILE_DEV_OPT_LEVEL=s
npm run tauri android build -- --ci --debug --target aarch64 --apk --split-per-abi

# Verify the exact flavor built above, ignoring any old APKs in the Gradle tree.
apk=src-tauri/gen/android/app/build/outputs/apk/arm64/debug/app-arm64-debug.apk
if [[ ! -f "$apk" ]]; then
  echo "Missing Android debug APK: $apk" >&2
  exit 1
fi
python3 - "$apk" "${NDK_HOME:?}/toolchains/llvm/prebuilt/$(uname -s | tr '[:upper:]' '[:lower:]')-x86_64/bin/llvm-readelf" <<'PY'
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
    library = "lib/arm64-v8a/libdsh_client_shell_lib.so"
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

"${ANDROID_HOME:?}/build-tools/36.0.0/apksigner" verify "$apk"
mkdir -p dist/android
cp "$apk" dist/android/DSH-Client-arm64-v8a-debug.apk
