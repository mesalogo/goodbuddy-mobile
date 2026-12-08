# GoodBuddy Mobile engineering guide

- Build a useful mobile application, not a desktop UI port. Start from concrete mobile workflows and verify observable results.
- Working stack: React Native / Expo, TypeScript, Zod contracts and SQLite. Choose compatible locked versions after actual toolchain validation. Prefer native modules or WebView only where needed.
- Preserve portable domain contracts where compatible; Electron Main, Node child processes and desktop IPC are not mobile runtime APIs.
- Keep task execution state, durable outcomes and evidence distinct. Identify execution and data owners before implementing synchronization.
- Start with small end-to-end slices; validate Android first and consider iOS and tablet layouts. Do not claim a platform works without appropriate device evidence.
- Keep dependencies and build steps reproducible; respect existing hooks, licenses, platform permissions and user data. Do not add credentials, personal research, local paths or signing material to public commits.
- Do not choose a license, application identifier, paid service, distribution account or publish a release without the relevant project-owner decision.
