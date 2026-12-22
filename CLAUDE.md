# Claude Teamwork

Plugin (MCP App) and editor extension for Antigravity. See `README.md` for what it does.

## Finishing a change

A change to the code is not visible to the user until it is installed. After the last edit:

1. Run `npm run typecheck` and `npm test`.
2. Raise `version` in `extension/package.json` when the behavior changed.
3. Run `./install-extension.command < /dev/null`. It builds, packages and installs, and is safe while Antigravity is open.
4. Tell the user, in the first line of the final report, to run **Developer: Reload Window** in Antigravity.

In a Teamwork run, only `@verifier` does steps 1, 3 and 4, once the audit passes. Installing does not count as editing code. Workers must not install, because the others are still editing. If `@verifier` cannot install, its report must say that the change is NOT installed yet.

## Conventions

- The interface is plain DOM in TypeScript, with texts in English. No `innerHTML` with user text, no `localStorage`.
- `--tools` must never be passed to the CLI without `--strict-mcp-config` (see `src/server/economy.ts`).
- Tests use a fake CLI. Never spend the user's Claude account in a test.
