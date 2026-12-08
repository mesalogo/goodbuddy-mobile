# GoodBuddy Mobile

Mobile client for the GoodBuddy ecosystem. The current application is an engineering probe, not a production release.

## Run the integration checks

Use Node 22.23.1 (see .nvmrc) and npm. Expo SDK 57, React Native 0.86, TypeScript, Zod and Expo SQLite are locked in package-lock.json.

```sh
npm ci
npm run typecheck
npm test
npx expo install --check
npx expo export --platform android
```

The direct text chat probe writes each visible delta to a separate local SQLite database, records normal/abnormal termination, and reloads prior turns when sending the next message. It uses Expo fetch and the shared model adapter; API keys are ephemeral and require HTTPS. Connection settings are not persisted. No automatic retry or remote task ownership is implied. This is deliberately a small single-conversation probe, not the final storage or UI design.

## Android development APK

Verified on macOS ARM64 with Expo 57.0.34, Gradle 9.3.1, Temurin JDK 17.0.21.1+2, Android platform 36, Build Tools 35.0.0 and 36.0.0, NDK 27.1.12297006 (r27b), CMake 3.22.1. JDK 25 causes an Android Gradle Plugin Prefab native-access warning to be treated as an exception; use JDK 17 for this probe without changing your global Java configuration.

Install the required SDK components using the Android SDK Manager. Set environment paths to your installations, then run:

```sh
export ANDROID_HOME=/path/to/android-sdk
export JAVA_HOME=/path/to/jdk17
npm ci
bash scripts/build-android-probe.sh
```

The script checks the exact SDK components, creates native sources only if absent, builds ARM64 debug APK, verifies its signature and prints its SHA-256. It does not install SDKs, alter your default JDK, publish or install the APK. An existing generated Android directory is preserved; regenerate explicitly if native configuration changes. This debug development client requires Metro to load the application JavaScript.

For device testing, use a dedicated test device or emulator and the local deterministic fixture:

```sh
npm run mock:model
# In a separate terminal, with the test device connected:
adb reverse tcp:8788 tcp:8788
```

In the probe set the model base URL to http://127.0.0.1:8788/v1, leave the key empty, send a message, reopen chat storage and send a follow-up. The fixture is not a live model. It reports the number of messages received; no external account is needed. The remote transcript probe separately uses a mock Agent (npm run mock:agent, default loopback port 8787). It does not prove a production Desktop/ShareServer transport. Only use synthetic data with these fixtures.

## Evidence boundary

The integration uses an isolated snapshot of the existing SDK57 probe and the already landed portable/direct-chat modules. Type checking, host tests (including actual HTTP and disk-backed SQLite reopen/reuse), dependency check, Android prebuild and Hermes bundle export have been exercised. ARM64 native debug APK build and signature verification have also succeeded. Installation, Android runtime, real provider and production remote protocol compatibility still need separate verification. No production identifier, distribution account or signing setup is established by the probe. The temporary Android application ID is for development only.

Related project: [GoodBuddy Desktop](https://github.com/mesalogo/goodbuddy).
