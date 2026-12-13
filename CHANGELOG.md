# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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

[1.0.0]: https://github.com/Moonlit-Pages/accio-work-bridge/releases/tag/v1.0.0
