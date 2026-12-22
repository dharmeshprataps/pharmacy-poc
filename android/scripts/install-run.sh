#!/usr/bin/env bash
# Install the debug APK on the connected emulator/device and launch the scanner.
# Usage: android/scripts/install-run.sh [apk-path] [extra am start args...]
#   e.g. android/scripts/install-run.sh "" --es debugSample invoice_blur.png
set -euo pipefail
ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
export PATH="$ANDROID_HOME/platform-tools:$PATH"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
APK="${1:-$HERE/app/build/outputs/apk/debug/app-debug.apk}"
if [ "$#" -gt 0 ]; then shift; fi
adb install -r "$APK"
adb shell am force-stop com.pharmacy.poc.scanner || true
adb logcat -c
adb shell am start -W -n com.pharmacy.poc.scanner/.MainActivity "$@" >/dev/null
echo "Launched com.pharmacy.poc.scanner/.MainActivity"
