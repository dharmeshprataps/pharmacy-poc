#!/usr/bin/env bash
# Boot the existing headless AVD (no window / no audio) for emulator smoke tests.
# Cold boot took ~2-3.5 min on the 2026-12-22 Mac; do not benchmark on it.
# Usage: android/scripts/start-emulator.sh [avd-name]
set -euo pipefail
ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
export ANDROID_HOME ANDROID_SDK_ROOT="$ANDROID_HOME"
export PATH="$ANDROID_HOME/emulator:$ANDROID_HOME/platform-tools:$PATH"
AVD="${1:-Medium_Phone_API_37.0}"
LOG="${EMULATOR_LOG:-/tmp/pharmacy-emulator.log}"

if adb devices | grep -qE '^emulator-[0-9]+[[:space:]]+device'; then
  echo "An emulator is already connected:"
  adb devices
  exit 0
fi

nohup emulator -avd "$AVD" -no-window -no-audio -no-boot-anim \
  -gpu swiftshader_indirect -no-snapshot-save -netdelay none -netspeed full \
  >"$LOG" 2>&1 &
echo "emulator starting (log: $LOG); waiting for boot..."
adb wait-for-device
for i in $(seq 1 120); do
  if [ "$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = "1" ]; then
    echo "booted after ~$((i * 3))s"
    adb shell input keyevent 82 >/dev/null 2>&1 || true
    exit 0
  fi
  sleep 3
done
echo "emulator did not finish booting in 6 minutes; see $LOG" >&2
exit 1
