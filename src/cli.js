#!/usr/bin/env node

import fs from 'node:fs';

import { VERSION, resolveBridgeHome, resolveDbPath } from './config.js';

// Keep CLI output clean; node:sqlite still marks itself experimental.
const originalEmit = process.emit;
process.emit = function filteredEmit(name, value, ...rest) {
  if (
    name === 'warning' &&
    value?.name === 'ExperimentalWarning' &&
    /SQLite/i.test(String(value?.message ?? ''))
  ) {
    return false;
  }
  return originalEmit.call(this, name, value, ...rest);
};

const [, , rawCommand = 'serve', ...rawArgs] = process.argv;

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg.startsWith('--')) {
      const [key, inline] = arg.slice(2).split('=', 2);
      if (inline !== undefined) {
        flags[key] = inline;
      } else if (args[index + 1] && !args[index + 1].startsWith('--')) {
        flags[key] = args[index + 1];
        index += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function printHelp() {
  const text = `accio-work-mcp-bridge ${VERSION}

Usage:
  accio-work-mcp-bridge              Start the MCP stdio server (default).
  accio-work-mcp-bridge serve        Start the MCP stdio server.
  accio-work-mcp-bridge init         Create the database and print paths.
  accio-work-mcp-bridge summary      Print queue counts and previews.
  accio-work-mcp-bridge list         List tasks. Options: --status, --worker, --limit, --offset, --json
  accio-work-mcp-bridge show <task_id>  Show one task. Options: --events, --json
  accio-work-mcp-bridge doctor       Check Node, database integrity and queue health.
  accio-work-mcp-bridge config       Print MCP config snippets for this machine.
  accio-work-mcp-bridge dispatch     Trigger the configured Accio automation once.
  accio-work-mcp-bridge dispatch-config  Print sanitized dispatch configuration.
  accio-work-mcp-bridge experts sync|list|resolve  Manage the installed-expert registry.
  accio-work-mcp-bridge teams sync|list|resolve  Manage the installed expert-team registry.
  accio-work-mcp-bridge route "<task text>"  Recommend expert, existing team or new team.
  accio-work-mcp-bridge --version    Print version.
  accio-work-mcp-bridge --help       Show this help.

Environment:
  ACCIO_BRIDGE_HOME   Data directory (default: ~/.accio-work-bridge)
  ACCIO_BRIDGE_DB     Full database path (default: <home>/bridge.db)
  ACCIO_BRIDGE_LOG    Set to "debug" for stderr logging.
`;
  process.stdout.write(text);
}

function checkNodeVersion() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) {
    process.stderr.write(
      `accio-work-mcp-bridge requires Node.js >= 22.13.0 (found ${process.version}).\n` +
        'The built-in node:sqlite module is unavailable in older versions.\n'
    );
    process.exit(1);
  }
}

async function openStore() {
  checkNodeVersion();
  const { BridgeStore } = await import('./db.js');
  return new BridgeStore(resolveDbPath());
}

async function commandServe() {
  checkNodeVersion();
  const { runStdioServer } = await import('./protocol.js');
  runStdioServer();
}

async function commandInit() {
  const store = await openStore();
  process.stdout.write(
    JSON.stringify(
      {
        ok: true,
        version: VERSION,
        home: resolveBridgeHome(),
        db_path: store.dbPath,
        counts: store.counts()
      },
      null,
      2
    ) + '\n'
  );
  store.close();
}

async function commandSummary() {
  const store = await openStore();
  const summary = store.summary();
  store.close();
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
}

async function commandList({ flags }) {
  const store = await openStore();
  const status = typeof flags.status === 'string'
    ? flags.status.split(',').map((value) => value.trim()).filter(Boolean)
    : undefined;
  const result = store.listTasks({
    status: status && status.length ? (status.length === 1 ? status[0] : status) : undefined,
    worker: flags.worker,
    parent_id: flags['parent-id'],
    limit: flags.limit ? Number(flags.limit) : 20,
    offset: flags.offset ? Number(flags.offset) : 0
  });
  store.close();

  if (flags.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }

  process.stdout.write(`total=${result.total} shown=${result.count}\n`);
  for (const task of result.tasks) {
    process.stdout.write(
      [
        task.id,
        task.status.padEnd(9),
        `p${task.priority}`.padEnd(4),
        (task.claimed_by ?? '-').padEnd(14),
        task.title
      ].join('  ') + '\n'
    );
  }
}

async function commandShow({ flags, positional }) {
  const taskId = positional[0];
  if (!taskId) {
    process.stderr.write('Usage: accio-work-mcp-bridge show <task_id> [--events] [--json]\n');
    process.exit(2);
  }
  const store = await openStore();
  const task = store.getTask(taskId);
  if (!task) {
    store.close();
    process.stderr.write(`Task not found: ${taskId}\n`);
    process.exit(1);
  }
  const output = flags.events ? { task, events: store.getEvents(taskId, 100) } : { task };
  store.close();
  process.stdout.write(JSON.stringify(output, null, 2) + '\n');
}

async function commandDoctor() {
  checkNodeVersion();
  const store = await openStore();
  const integrity = store.db.prepare('PRAGMA integrity_check').get();
  const summary = store.summary();
  store.close();

  const stat = (() => {
    try {
      return fs.statSync(resolveDbPath());
    } catch {
      return null;
    }
  })();

  const checks = [
    { name: 'node_version', ok: true, value: process.version },
    { name: 'database_integrity', ok: integrity?.integrity_check === 'ok', value: integrity?.integrity_check },
    { name: 'database_file', ok: Boolean(stat), value: resolveDbPath() },
    { name: 'database_size_bytes', ok: true, value: stat ? Number(stat.size) : 0 },
    { name: 'writable', ok: true, value: 'SQLite WAL with busy_timeout=5000' },
    { name: 'queue', ok: true, value: summary.counts }
  ];

  process.stdout.write(
    JSON.stringify(
      {
        ok: checks.every((check) => check.ok),
        version: VERSION,
        home: resolveBridgeHome(),
        checks,
        queue: summary
      },
      null,
      2
    ) + '\n'
  );

  if (!checks.every((check) => check.ok)) process.exit(1);
}

async function commandConfig() {
  const { printConfig } = await import('../scripts/print-config.mjs');
  printConfig();
}

async function commandDispatch({ flags }) {
  const { dispatchTask } = await import('./dispatch.js');
  const result = await dispatchTask(
    { id: flags['task-id'] ?? 'manual', title: 'Manual dispatch' },
    { reason: 'cli' }
  );
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (!result.ok) process.exitCode = 1;
}

async function commandDispatchConfig() {
  const { loadDispatchConfig } = await import('./dispatch.js');
  const config = loadDispatchConfig();
  const safe = {
    mode: config.mode,
    enabled: config.enabled,
    automation_id: config.automationId,
    gateway_url: config.gatewayUrl,
    gateway_username: config.gatewayUsername,
    gateway_credentials_configured: Boolean(config.gatewayPassword),
    webhook_url_configured: Boolean(config.webhookUrl),
    webhook_header_names: config.webhookHeaders ? Object.keys(config.webhookHeaders) : [],
    timeout_ms: config.timeoutMs,
    config_file: config.filePath,
    config_file_exists: fs.existsSync(config.filePath),
    worker_prompt_file: config.workerPromptFile,
    ...(config.fileError ? { error: config.fileError } : {})
  };
  process.stdout.write(JSON.stringify(safe, null, 2) + '\n');
}

async function commandExperts({ flags, positional }) {
  const action = positional[0] ?? 'list';
  const { loadExpertRegistry, syncExpertRegistry, resolveExperts, publicExpert } = await import('./experts.js');

  if (action === 'sync') {
    const registry = await syncExpertRegistry();
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          synced_at: registry.synced_at,
          space_dir: registry.space_dir,
          experts: registry.experts.length
        },
        null,
        2
      ) + '\n'
    );
    return;
  }

  const registry = await loadExpertRegistry({ refresh: flags.refresh === true });

  if (action === 'resolve') {
    const query = positional.slice(1).join(' ');
    if (!query.trim()) {
      process.stderr.write('Usage: accio-work-mcp-bridge experts resolve "<task text>"\n');
      process.exit(2);
    }
    const result = resolveExperts(query, registry, { limit: Number(flags.limit ?? 5) });
    process.stdout.write(
      JSON.stringify(
        {
          query,
          recommended: publicExpert(result.recommended),
          ambiguous: result.ambiguous,
          reason: result.reason,
          candidates: result.candidates.map(publicExpert)
        },
        null,
        2
      ) + '\n'
    );
    return;
  }

  if (action === 'list') {
    if (flags.json) {
      process.stdout.write(JSON.stringify(registry, null, 2) + '\n');
      return;
    }
    process.stdout.write(`synced_at=${registry.synced_at} experts=${registry.experts.length}\n`);
    for (const expert of registry.experts) {
      process.stdout.write(
        [
          expert.expert_id,
          expert.name.padEnd(28),
          (expert.agent_type ?? '-').padEnd(38),
          `${expert.skills.length} skills`
        ].join('  ') + '\n'
      );
    }
    return;
  }

  process.stderr.write('Usage: accio-work-mcp-bridge experts sync|list|resolve "<task text>"\n');
  process.exit(2);
}

async function commandTeams({ flags, positional }) {
  const action = positional[0] ?? 'list';
  const { findTeam, loadTeamRegistry, publicTeam, resolveTeams, syncTeamRegistry } = await import('./teams.js');

  if (action === 'sync') {
    const registry = await syncTeamRegistry();
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          synced_at: registry.synced_at,
          space_dir: registry.space_dir,
          teams: registry.teams.length
        },
        null,
        2
      ) + '\n'
    );
    return;
  }

  const registry = await loadTeamRegistry({ refresh: flags.refresh === true });

  if (action === 'resolve') {
    const query = positional.slice(1).join(' ');
    if (!query.trim()) {
      process.stderr.write('Usage: accio-work-mcp-bridge teams resolve "<task text>"\n');
      process.exit(2);
    }
    const result = resolveTeams(query, registry, { limit: Number(flags.limit ?? 5) });
    process.stdout.write(
      JSON.stringify(
        {
          query,
          recommended: publicTeam(result.recommended),
          ambiguous: result.ambiguous,
          reason: result.reason,
          candidates: result.candidates.map(publicTeam)
        },
        null,
        2
      ) + '\n'
    );
    return;
  }

  if (action === 'list') {
    if (flags.json) {
      process.stdout.write(JSON.stringify(registry, null, 2) + '\n');
      return;
    }
    process.stdout.write(`synced_at=${registry.synced_at} teams=${registry.teams.length}\n`);
    for (const team of registry.teams) {
      process.stdout.write(
        [
          team.team_id,
          team.name.padEnd(24),
          `${team.member_ids.length} members`,
          team.lead_agent_id
        ].join('  ') + '\n'
      );
    }
    return;
  }

  process.stderr.write('Usage: accio-work-mcp-bridge teams sync|list|resolve "<task text>"\n');
  process.exit(2);
}

async function commandRoute({ positional }) {
  const query = positional.join(' ');
  if (!query.trim()) {
    process.stderr.write('Usage: accio-work-mcp-bridge route "<task text>"\n');
    process.exit(2);
  }
  const [{ loadExpertRegistry }, { loadTeamRegistry }, { routeTask }] = await Promise.all([
    import('./experts.js'),
    import('./teams.js'),
    import('./router.js')
  ]);
  const [expertRegistry, teamRegistry] = await Promise.all([
    loadExpertRegistry(),
    loadTeamRegistry()
  ]);
  const result = routeTask({ query }, { expertRegistry, teamRegistry });
  process.stdout.write(JSON.stringify({ query, ...result }, null, 2) + '\n');
}

async function main() {
  const { flags, positional } = parseFlags(rawArgs);

  switch (rawCommand) {
    case 'serve':
    case 'stdio':
      await commandServe();
      break;
    case 'init':
      await commandInit();
      break;
    case 'summary':
    case 'status':
      await commandSummary();
      break;
    case 'list':
      await commandList({ flags, positional });
      break;
    case 'show':
      await commandShow({ flags, positional });
      break;
    case 'doctor':
      await commandDoctor();
      break;
    case 'config':
      await commandConfig();
      break;
    case 'dispatch':
      await commandDispatch({ flags });
      break;
    case 'dispatch-config':
      await commandDispatchConfig();
      break;
    case 'experts':
      await commandExperts({ flags, positional });
      break;
    case 'teams':
      await commandTeams({ flags, positional });
      break;
    case 'route':
      await commandRoute({ positional });
      break;
    case '--version':
    case '-v':
    case 'version':
      process.stdout.write(`${VERSION}\n`);
      break;
    case '--help':
    case '-h':
    case 'help':
      printHelp();
      break;
    default:
      process.stderr.write(`Unknown command: ${rawCommand}\n\n`);
      printHelp();
      process.exit(2);
  }
}

main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exit(1);
});
