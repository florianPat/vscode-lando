# AGENTS.md

This file is yours to edit. It exists to describe common mistakes and confusion points that you encounter as you work in this project. If you ever encounter something in this project that surprises you, please alert the developer working with you and update this AGENTS.md file to help prevent similar confusion in the future.

## Project Overview

This is a Visual Studio Code extension that provides deep integration for the [Lando](https://lando.dev) local development tool.

## 6. Documentation & Testing Requirements

- **Always update documentation and tests when making changes**

- **Do not write tests that could be handled by the type checker.**

- **Unit tests** (`src/*.test.ts`): Co-located with source files. These test pure logic and do NOT require VS Code APIs. Place these next to the module they test (e.g., `src/landoDocumentation.test.ts` tests `src/landoDocumentation.ts`).
-   **Integration tests** (`src/test/suite/*.test.ts`): Require VS Code runtime. These test extension behavior, command registration, and VS Code API interactions. Place these in the `src/test/suite/` directory.

## Known Traps

- **Test patterns go through `TEST_PATTERN`**: VS Code does not forward unknown launch arguments to the extension host, so a `--test-pattern` argument never reaches `src/test/suite/index.ts`. `src/test/runTest.ts` sets the pattern via `extensionTestsEnv`.
- **The published Landofile schema lags behind Lando 3**: keys such as `app_mount`, `home`, compose keys on services and `database: ~` are valid in Lando 3 but not in the lando-spec schema. `src/landofileSchemaFilter.ts` drops these false positives; extend it rather than loosening the tests.
- **`lando info` is not the source of truth for paths**: a compose service reports one `appMount`, while it may mount several directories and not the app root, and the real mount can differ from the compose file in the repository. `src/landoProject.ts` reads the bind mounts of the running PHP container with `docker inspect`. Lando may also print build output before its JSON; parse it with `parseLandoJson`.
