# Contributing

Thanks for improving Accio Work MCP Bridge.

## Ground rules

- Keep the server **zero-dependency**. It must run with a stock Node.js installation and no `npm install`.
- Preserve the core 8 tool names and their semantics unless a change is clearly a breaking version.
- Add or update tests for behavior changes.
- Never commit a real database, task payload, credential, token or personal path.
- Keep the MCP stdout channel clean: all diagnostics go to stderr.

## Development

```bash
node --version          # must be >= 22.13
npm test                # integration tests
npm run demo            # two-process end-to-end demo
node src/cli.js doctor
node src/cli.js config
```

There is nothing to install. The test suite uses `node:test` and spawns real MCP server processes against a temporary SQLite file.

## Style

- ES modules, two-space indentation, single quotes, semicolons.
- Prefer small focused modules: protocol, tools, store, config.
- Errors returned to agents must use stable `code` values documented in `docs/PROTOCOL.md`.
- Keep tool descriptions actionable for an LLM: when to call, required inputs, what happens next.

## Adding a tool

1. Add the tool definition and handler in `src/tools.js`.
2. Update `docs/PROTOCOL.md` and both README tool tables.
3. Add an integration test that exercises the success path and at least one error path.
4. Confirm `tools/list` stays stable and Accio's connection test still reports the expected count.

## Changing the schema

- Bump `SCHEMA_VERSION` and add an idempotent migration in `src/db.js`.
- Keep old databases readable.
- Document the change in `docs/PROTOCOL.md`.

## Pull requests

Include:

- what problem the change solves
- behavior before / after
- tests run
- any compatibility or security implications

## License

By contributing, you agree that your contribution is licensed under the MIT License.
