# Portable GoodBuddy behavior

Upstream: [GoodBuddy Desktop at ba9de2ac](https://github.com/mesalogo/goodbuddy/tree/ba9de2acb9d4636d42c701f0c4a7023cc5b197ed), `src/shared/`.

The adjacent LICENSE preserves MesaLogo's upstream permission and copyright notice for these files; it is not a license decision for the Mobile repository as a whole.

- `attachment-limits.ts`, `context-window.ts`, `image-media-type.ts`, and `knowledge-text.ts` are exact upstream copies.
- `runtime-history.ts` preserves upstream runtime behavior; only its type dependency is narrowed to the fields actually consumed, with the same role, state and terminal status values.
- These are pure, dependency-free functions and constants, not mobile UI, storage, network transports or an Agent runtime. The attachment cap is the upstream context limit, not a new universal mobile file-size policy. Image detection recognizes supported signatures, not full image validity; token estimates are heuristic.
- Treat upstream as the compatibility reference. Check future changes against the exact source revision and behavior tests before updating. Avoid creating an independent divergent domain contract.
- Run `node --experimental-strip-types --test tests/portable-foundation.test.mjs` with Node 22+. Tests exercise Node semantics; native Hermes execution still needs device validation.

Remote Agent source inheritance: [Desktop dfcf861](https://github.com/mesalogo/goodbuddy/tree/dfcf861ef06ff540b0df59b9b2ecffd08a703228/src/shared). The four files in `agent-protocol/` and `remote-model-tools-contracts.ts` are exact copies of that revision. `remote-workspace-contracts.ts` extracts the workspace identity/validation/close schemas from `remote-agent-contracts.ts` without the unrelated management, file transfer and runtime dependencies. They retain upstream protocol 2.0, frame identity, generation, sequence, payload and terminal contracts; no separate Mobile wire protocol.
