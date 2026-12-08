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

For device testing after a successful Android development build, use a test device or emulator and the local deterministic fixture:

```sh
npm run mock:model
# In a separate terminal, with the test device connected:
adb reverse tcp:8788 tcp:8788
```

In the probe set the model base URL to http://127.0.0.1:8788/v1, leave the key empty, send a message, reopen chat storage and send a follow-up. The fixture is not a live model. It reports the number of messages received; no external account is needed. The remote transcript probe separately uses a mock Agent (npm run mock:agent, default loopback port 8787). It does not prove a production Desktop/ShareServer transport. Only use synthetic data with these fixtures.

## Evidence boundary

The integration uses an isolated snapshot of the existing SDK57 probe and the already landed portable/direct-chat modules. Type checking, host tests (including actual HTTP and disk-backed SQLite reopen/reuse), dependency check, Android prebuild and Hermes bundle export have been exercised. Native APK build, installation, Android runtime, real provider and production remote protocol compatibility still need verification. No production identifier, distribution account or signing setup is established by the probe. The temporary Android application ID is for development only.

Related project: [GoodBuddy Desktop](https://github.com/mesalogo/goodbuddy).
