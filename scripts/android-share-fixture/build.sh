#!/usr/bin/env bash
# Build the synthetic sender for a disposable Android emulator, never distribute.
set -euo pipefail
cd "$(dirname "$0")"
sdk=${ANDROID_HOME:?Set ANDROID_HOME}
tools="$sdk/build-tools/35.0.0"
jar="$sdk/platforms/android-36/android.jar"
out=${1:?Specify an empty output directory}
mkdir -p "$out/classes" "$out/dex"
javac --release 8 -classpath "$jar" -d "$out/classes" src/org/goodbuddy/test/sharefixture/*.java
"$tools/d8" --lib "$jar" --min-api 24 --output "$out/dex" $(find "$out/classes" -name '*.class')
"$tools/aapt" package -f -M AndroidManifest.xml -I "$jar" -F "$out/unsigned.apk"
(cd "$out/dex"; "$tools/aapt" add "$out/unsigned.apk" classes.dex)
"$tools/zipalign" -f 4 "$out/unsigned.apk" "$out/aligned.apk"
# Disposable fixture signing key, kept outside source control.
keytool -genkeypair -keystore "$out/fixture.keystore" -storepass android -keypass android -alias fixture -dname "CN=GoodBuddy synthetic test" -keyalg RSA -keysize 2048 -validity 30 >/dev/null 2>&1
"$tools/apksigner" sign --ks "$out/fixture.keystore" --ks-key-alias fixture --ks-pass pass:android --key-pass pass:android --out "$out/fixture.apk" "$out/aligned.apk"
"$tools/apksigner" verify "$out/fixture.apk"
