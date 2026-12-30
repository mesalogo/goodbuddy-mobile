#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat >&2 <<'EOF'
Usage: verify-v1-pilot.sh --apk PATH --server URL [options]

Options:
  --apk PATH       Signed Android APK to verify.
  --server URL     Browser-visible ShareServer URL.
  --package ID     Installed Android package to inspect (default: live.digiman.goodbuddy.mobile).
  --adb PATH       adb executable (default: adb).
  --skip-device    Skip connected-device checks.
EOF
  exit 2
}

apk=''
server=''
package_id='live.digiman.goodbuddy.mobile'
adb='adb'
skip_device=false
expected_version='1.0.1'
expected_version_code='7'

while [[ $# -gt 0 ]]; do
  case "$1" in
    --apk) [[ $# -ge 2 ]] || usage; apk=$2; shift 2 ;;
    --server) [[ $# -ge 2 ]] || usage; server=${2%/}; shift 2 ;;
    --package) [[ $# -ge 2 ]] || usage; package_id=$2; shift 2 ;;
    --adb) [[ $# -ge 2 ]] || usage; adb=$2; shift 2 ;;
    --version) [[ $# -ge 2 ]] || usage; expected_version=$2; shift 2 ;;
    --version-code) [[ $# -ge 2 ]] || usage; expected_version_code=$2; shift 2 ;;
    --skip-device) skip_device=true; shift ;;
    *) usage ;;
  esac
done

[[ -n "$apk" && -n "$server" && -f "$apk" ]] || usage
command -v curl >/dev/null || { echo 'curl is required.' >&2; exit 1; }
echo "apk=$apk"
echo "apk_sha256=$(shasum -a 256 "$apk" | awk '{print $1}')"

if [[ -n "${ANDROID_HOME:-}" && -x "$ANDROID_HOME/build-tools/35.0.0/apksigner" ]]; then
  "$ANDROID_HOME/build-tools/35.0.0/apksigner" verify --verbose "$apk" >/dev/null
else
  command -v apksigner >/dev/null || { echo 'apksigner is required.' >&2; exit 1; }
  apksigner verify --verbose "$apk" >/dev/null
fi
echo 'apk_signature=valid'

if [[ -n "${ANDROID_HOME:-}" && -x "$ANDROID_HOME/build-tools/35.0.0/aapt" ]]; then
  aapt="$ANDROID_HOME/build-tools/35.0.0/aapt"
else
  aapt=$(command -v aapt || true)
fi
[[ -n "$aapt" ]] || { echo 'aapt is required.' >&2; exit 1; }
badging=$($aapt dump badging "$apk")
grep -F "package: name='$package_id'" <<<"$badging" >/dev/null || { echo "APK package does not match $package_id." >&2; exit 1; }
grep -F "versionName='$expected_version'" <<<"$badging" >/dev/null || { echo "APK versionName is not $expected_version." >&2; exit 1; }
version_code=$(sed -n "s/^package:.*versionCode='\([0-9][0-9]*\)'.*/\1/p" <<<"$badging")
[[ -n "$version_code" ]] || { echo 'APK versionCode is missing.' >&2; exit 1; }
[[ "$version_code" == "$expected_version_code" ]] || { echo "APK versionCode is not $expected_version_code." >&2; exit 1; }
echo "apk_versionCode=$version_code"

health=$(curl --noproxy '*' -fsS --max-time 8 "$server/api/v1/public/health")
ready=$(curl --noproxy '*' -fsS --max-time 8 "$server/api/v1/public/ready")
grep -F '"status":"ok"' <<<"$health" >/dev/null || { echo "Unexpected health response: $health" >&2; exit 1; }
grep -F '"status":"ready"' <<<"$ready" >/dev/null || { echo "Unexpected readiness response: $ready" >&2; exit 1; }
grep -F '"productionReady":true' <<<"$ready" >/dev/null || { echo "Server is not production-ready: $ready" >&2; exit 1; }
echo 'server_health=ok'
echo 'server_readiness=productionReady'

if [[ "$skip_device" == false ]]; then
  command -v "$adb" >/dev/null || { echo "adb not found: $adb" >&2; exit 1; }
  device_count=$($adb devices | awk 'NR > 1 && $2 == "device" { count++ } END { print count + 0 }')
  (( device_count > 0 )) || { echo 'No authorized Android device is connected.' >&2; exit 1; }
  package_info=$($adb -d shell dumpsys package "$package_id" 2>/dev/null || true)
  grep -E "versionCode=${version_code}([[:space:]]|$)" <<<"$package_info" >/dev/null || { echo "Installed package is not versionCode $version_code." >&2; exit 1; }
  grep -F "versionName=$expected_version" <<<"$package_info" >/dev/null || { echo "Installed package is not $expected_version." >&2; exit 1; }
  echo "device_package=$expected_version (versionCode $version_code)"
fi

echo 'V1 pilot verification passed.'
