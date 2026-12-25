#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

variant=debug
task=assembleDebug
if [[ "${1:-}" == --release ]]; then
  variant=release
  task=assembleRelease
  shift
  set -- -PreactNativeDevServerIp=localhost "$@"
  : "${GOODBUDDY_ANDROID_KEYSTORE:?Set the path to the authorized Android release keystore}"
  : "${GOODBUDDY_ANDROID_STORE_PASSWORD:?Set the release keystore password}"
  : "${GOODBUDDY_ANDROID_KEY_ALIAS:?Set the release key alias}"
  : "${GOODBUDDY_ANDROID_KEY_PASSWORD:?Set the release key password}"
  [[ -f "$GOODBUDDY_ANDROID_KEYSTORE" ]] || { echo 'Release keystore not found.' >&2; exit 1; }
fi

# The SDK and JDK are caller-owned. Never auto-install or upgrade them here.
: "${ANDROID_HOME:?Set ANDROID_HOME to the Android SDK directory}"
: "${JAVA_HOME:?Set JAVA_HOME to a JDK 17 installation}"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
java_version=$("$JAVA_HOME/bin/java" -version 2>&1)
if [[ "$java_version" != *'version "17.'* ]]; then
  echo 'This verified SDK57 probe uses JDK 17; set JAVA_HOME explicitly.' >&2
  exit 1
fi
export PATH="$JAVA_HOME/bin:$PATH"
for path in platforms/android-36 build-tools/36.0.0 build-tools/35.0.0 ndk/27.1.12297006 cmake/3.22.1; do
  if [[ ! -f "$ANDROID_HOME/$path/source.properties" ]]; then
    echo "Required SDK component missing: $path (source.properties)" >&2
    exit 1
  fi
done
[[ -x node_modules/.bin/expo ]] || { echo 'Run npm ci first.' >&2; exit 1; }
# Preserve generated native work. The caller may explicitly prebuild again if needed.
if [[ ! -f android/gradlew ]]; then
  CI=1 node_modules/.bin/expo prebuild --platform android --no-install
fi
(
  cd android
  ./gradlew --no-daemon ":app:$task" -PreactNativeArchitectures=arm64-v8a -Pandroid.builder.sdkDownload=false --console=plain "$@"
)
apk="android/app/build/outputs/apk/$variant/app-$variant.apk"
test -f "$apk"
"$ANDROID_HOME/build-tools/35.0.0/apksigner" verify "$apk"
badging=$("$ANDROID_HOME/build-tools/35.0.0/aapt" dump badging "$apk")
printf '%s\n' "$badging" | grep -E '^package:|^sdkVersion:|^targetSdkVersion:|^native-code:'
expected_version=$(node -p "require('./app.json').expo.version")
expected_version_code=$(node -p "require('./app.json').expo.android.versionCode")
actual_version=$(sed -n "s/^package:.*versionName='\([^']*\)'.*/\1/p" <<<"$badging")
actual_version_code=$(sed -n "s/^package:.*versionCode='\([0-9][0-9]*\)'.*/\1/p" <<<"$badging")
if [[ "$actual_version" != "$expected_version" || "$actual_version_code" != "$expected_version_code" ]]; then
  echo "APK metadata mismatch: expected $expected_version / versionCode $expected_version_code, got $actual_version / versionCode $actual_version_code. Regenerate android/ with expo prebuild before building." >&2
  exit 1
fi
shasum -a 256 "$apk"
echo "Verified $variant APK: $apk"
