# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.1] - 2026-12-13

### Changed

- Renamed the repository, npm package and CLI to `accio-work-mcp-bridge`.
  The runtime MCP server identifier (`accio-work-bridge`) and default data directory
  (`~/.accio-work-bridge`) remain unchanged for compatibility with existing configs and queues.
- Scheduled-task prompts now reach the bridge through Accio's Host tool `mcp_call`
  (`action: "search"` / `action: "mcp"`), because automation sessions do not expose
  custom `accio_*` tools directly.
- Documentation now recommends a 30-minute fallback cadence (Accio warns below 30 minutes)
  and describes Webhook / Run now as the low-latency trigger.

### Added

- `docs/ACCIO_INTERFACE_INVESTIGATION.md`: read-only investigation of Accio 0.41.2 local
  interfaces, evidence, comparison with the current bridge and a prioritized upgrade plan.

## [1.0.0] - 2026-12-13

### Added

- MCP stdio server with 8 core tools:
  `accio_submit_task`, `accio_get_status`, `accio_get_result`, `accio_cancel_task`,
  `accio_claim_task`, `accio_report_progress`, `accio_submit_result`, `accio_report_error`.
- Extensions: `accio_review_task`, `accio_list_tasks`, `accio_health`.
- Shared SQLite WAL queue with atomic claims, leases and claim tokens.
- Independent review guard (reviewer must differ from the claiming worker).
- Long-polling status/result reads (up to 110 seconds).
- Event log for every task transition.
- Zero-dependency CLI: `init`, `summary`, `list`, `show`, `doctor`, `config`, `serve`.
- Reusable MCP stdio client for tests and scripts.
- Two-process end-to-end demo.
- Accio Work registration helper (best effort, local gateway only).
- OpenCode and Accio setup guides, scheduled-task prompts, architecture and protocol docs.
- Five integration tests, including two independent MCP client processes.
- GitHub Actions test workflow for Node 22 and 24.

[1.0.1]: https://github.com/Moonlit-Pages/accio-work-mcp-bridge/releases/tag/v1.0.1
[1.0.0]: https://github.com/Moonlit-Pages/accio-work-mcp-bridge/releases/tag/v1.0.0
