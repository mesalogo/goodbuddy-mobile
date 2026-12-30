# GoodBuddy Mobile engineering guide

- Build a useful mobile application, not a desktop UI port. Start from concrete mobile workflows and verify observable results.
- Working stack: React Native / Expo, TypeScript, Zod contracts and SQLite. Choose compatible locked versions after actual toolchain validation. Prefer native modules or WebView only where needed.
- Preserve portable domain contracts where compatible; Electron Main, Node child processes and desktop IPC are not mobile runtime APIs.
- Keep task execution state, durable outcomes and evidence distinct. Identify execution and data owners before implementing synchronization.
- Start with small end-to-end slices; validate Android first and consider iOS and tablet layouts. Do not claim a platform works without appropriate device evidence.
- Keep dependencies and build steps reproducible; respect existing hooks, licenses, platform permissions and user data. Do not add credentials, personal research, local paths or signing material to public commits.
- Do not choose a license, application identifier, paid service, distribution account or publish a release without the relevant project-owner decision.

## Dedicated test-device authorization

The vivo V2245A test device (`serial 10ACCE0TDQ000Y3`) is a dedicated GoodBuddy Mobile test device, not the user's everyday phone. The current project owner has granted continuing authorization for this device and the non-production pilot environment: install, reinstall, uninstall, launch, stop, force-stop, cold-start, modify test-only configuration, clear only this app's data when needed for a test, and create/read/modify non-production ShareServer test resources. Do not ask the owner to repeat this authorization for each such test action.

This authorization does not cover the user's real phone, production services, other people's data, public release, payment, contacting real people, or deletion of project/formal files. The three external red lines still apply. Every device or pilot mutation must use the smallest necessary action and finish with an authoritative readback of device, package, configuration, and target business state. The detailed record is `docs/verification/test-device-authorization.md`; it is a project-specific authorization fact, not a new IAM system.
