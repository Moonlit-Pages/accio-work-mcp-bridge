# Security policy

## Trust model

The bridge is a local tool. It runs as your OS user, reads and writes one SQLite file, and speaks MCP over stdin/stdout.

- It opens **no network port**.
- It contacts **no remote service**.
- It does not execute shell commands itself. The worker agent (Accio Work) executes commands under its own permissions and approval policy.

The security boundary is therefore the operating-system account, not the bridge. Any local process running as the same user can read or modify the database.

## Secrets

Task briefs, results, artifacts metadata and review comments are stored in plaintext in SQLite and returned to both agents.

- Do not put API keys, passwords, cookies, private keys or personal data in task fields.
- Do not place the database in a cloud-synced folder, a shared drive or a Git repository.
- On a shared machine, restrict permissions on `~/.accio-work-bridge` to your user.

`scripts/register-accio.mjs` reads Accio's local gateway credential file at runtime. It does not copy, log or persist the credential. The repository contains no credential.

The optional dispatcher (`dispatch.json`, `ACCIO_GATEWAY_PASSWORD`, webhook tokens) can contain credentials. Keep the config outside Git, restrict its file permissions, and never paste webhook tokens into task briefs or logs. `dispatch.json` is ignored by `.gitignore`; `dispatch-config` only reports whether credentials are configured, never their values.

## Untrusted worker output

Treat everything returned by the worker as untrusted data:

- Re-run tests instead of trusting reported output.
- Read files and diffs instead of trusting the summary.
- Validate artifact paths; a path is not proof that the content is correct.
- Be alert to prompt injection in worker-produced files or web content the worker read. The orchestrator's policy comes from its own configuration, not from task results.

The bridge records claims and state transitions. It does not establish truth.

## Independent review

`accio_review_task` refuses self-review by comparing `reviewer` with `claimed_by`. This prevents accidents. It is not authentication: both agents run as the same user and can choose any reviewer string.

For a stronger guarantee, run the reviewer under a different OS account or on a different machine with a separate database replica. That is outside the scope of v1.

## Accio gateway helper

`scripts/register-accio.mjs` uses an Accio-internal loopback API. It is intended for local registration only.

- Do not expose Accio's gateway port to a network.
- Do not point `ACCIO_GATEWAY_URL` at a remote host.
- If your threat model forbids internal APIs, use the Accio UI to add the server and do not run the script.

## Reporting a vulnerability

Open a private security advisory on the GitHub repository, or contact the maintainer through the repository profile. Please do not open a public issue for an unpatched vulnerability.

Include:

- affected version / commit
- reproduction steps
- impact assessment
- suggested fix, if any

## Data retention

There is no automatic deletion. To remove all data, stop both clients and delete:

```text
~/.accio-work-bridge/bridge.db
~/.accio-work-bridge/bridge.db-wal
~/.accio-work-bridge/bridge.db-shm
```

Back up the database only if you accept that it contains plaintext task content.
