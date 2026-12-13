import readline from 'node:readline';

import {
  SERVER_NAME,
  VERSION,
  debugEnabled,
  resolveDbPath
} from './config.js';
import { BridgeStore } from './db.js';
import { BridgeError } from './errors.js';
import { buildTools } from './tools.js';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'];

const INSTRUCTIONS = `Accio Work MCP Bridge is a shared task queue on this computer.

Roles:
- Orchestrator (OpenCode / Codex): accio_submit_task -> accio_get_status / accio_get_result -> accio_review_task.
- Worker (Accio Work): accio_claim_task -> accio_report_progress -> accio_submit_result, or accio_report_error.

Rules:
1. A worker must present the claim_token returned by accio_claim_task for progress, result and error calls.
2. The worker must never invent a result; report an error instead.
3. The reviewer must be independent from the worker; self-review is rejected.
4. If accio_claim_task returns task=null, stop. A scheduled run will try again later.
5. Only one active task per worker at a time.`;

function log(...args) {
  if (debugEnabled()) {
    process.stderr.write(`[${SERVER_NAME}] ${args.join(' ')}\n`);
  }
}

function jsonRpcError(id, code, message, data = undefined) {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: {
      code,
      message,
      ...(data === undefined ? {} : { data })
    }
  };
}

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function errorPayload(error) {
  if (error instanceof BridgeError) return error.toJSON();
  return {
    ok: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: String(error?.message ?? error)
    }
  };
}

function toolResult(payload, isError = false) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload, null, 2)
      }
    ],
    isError
  };
}

export function createBridgeServer(options = {}) {
  const dbPath = options.dbPath ?? resolveDbPath();
  const store = new BridgeStore(dbPath);
  const tools = buildTools(store);
  const toolMap = new Map(tools.map((tool) => [tool.name, tool]));
  let protocolVersion = SUPPORTED_PROTOCOL_VERSIONS[0];

  const publicTools = tools.map(({ name, title, description, inputSchema, annotations }) => ({
    name,
    ...(title ? { title } : {}),
    description,
    inputSchema,
    ...(annotations ? { annotations } : {})
  }));

  async function handle(message) {
    const id = message?.id;
    const method = message?.method;
    const isNotification = id === undefined || id === null;

    if (message?.jsonrpc !== '2.0' || typeof method !== 'string') {
      if (isNotification) return null;
      return jsonRpcError(id, -32600, 'Invalid Request');
    }

    log('request', method, isNotification ? '(notification)' : `id=${String(id)}`);

    try {
      switch (method) {
        case 'initialize': {
          const requested = message.params?.protocolVersion;
          protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : SUPPORTED_PROTOCOL_VERSIONS[0];
          return jsonRpcResult(id, {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              logging: {},
              resources: { subscribe: false, listChanged: false },
              prompts: { listChanged: false }
            },
            serverInfo: {
              name: SERVER_NAME,
              title: 'Accio Work MCP Bridge',
              version: VERSION
            },
            instructions: INSTRUCTIONS
          });
        }

        case 'notifications/initialized':
        case 'notifications/cancelled':
        case 'notifications/roots/list_changed':
          return null;

        case 'ping':
          return jsonRpcResult(id, {});

        case 'tools/list':
          return jsonRpcResult(id, { tools: publicTools });

        case 'tools/call': {
          const name = message.params?.name;
          const args = message.params?.arguments ?? {};
          const tool = toolMap.get(name);
          if (!tool) {
            return jsonRpcError(id, -32602, `Unknown tool: ${name}`);
          }
          try {
            const payload = await tool.handler(args);
            return jsonRpcResult(id, toolResult(payload, false));
          } catch (error) {
            const payload = errorPayload(error);
            log('tool_error', name, JSON.stringify(payload));
            return jsonRpcResult(id, toolResult(payload, true));
          }
        }

        case 'resources/list':
          return jsonRpcResult(id, { resources: [] });

        case 'resources/templates/list':
          return jsonRpcResult(id, { resourceTemplates: [] });

        case 'prompts/list':
          return jsonRpcResult(id, { prompts: [] });

        case 'logging/setLevel':
          return jsonRpcResult(id, {});

        case 'completion/complete':
          return jsonRpcResult(id, {
            completion: { values: [], total: 0, hasMore: false }
          });

        default:
          if (isNotification) return null;
          return jsonRpcError(id, -32601, `Method not found: ${method}`);
      }
    } catch (error) {
      log('internal_error', String(error?.stack ?? error));
      if (isNotification) return null;
      return jsonRpcError(id, -32603, 'Internal error', String(error?.message ?? error));
    }
  }

  function close() {
    store.close();
  }

  return {
    dbPath,
    store,
    handle,
    close,
    toolNames: publicTools.map((tool) => tool.name),
    protocolVersion: () => protocolVersion
  };
}

export function runStdioServer(options = {}) {
  const server = createBridgeServer(options);
  let closed = false;

  function shutdown(code = 0) {
    if (closed) return;
    closed = true;
    try {
      server.close();
    } catch {
      // Ignore.
    }
    process.exitCode = code;
  }

  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
  process.on('uncaughtException', (error) => {
    process.stderr.write(`[${SERVER_NAME}] fatal: ${error?.stack ?? error}\n`);
    shutdown(1);
  });
  process.on('unhandledRejection', (error) => {
    process.stderr.write(`[${SERVER_NAME}] unhandled rejection: ${error?.stack ?? error}\n`);
  });

  const outputQueue = [];
  let writing = false;

  function flush() {
    if (writing) return;
    const next = outputQueue.shift();
    if (!next) return;
    writing = true;
    process.stdout.write(next, (error) => {
      writing = false;
      if (error) {
        shutdown(1);
        return;
      }
      flush();
    });
  }

  function send(message) {
    if (!message) return;
    outputQueue.push(`${JSON.stringify(message)}\n`);
    flush();
  }

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity
  });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let message;
    try {
      message = JSON.parse(trimmed);
    } catch (error) {
      send(jsonRpcError(null, -32700, 'Parse error', String(error?.message ?? error)));
      return;
    }

    Promise.resolve()
      .then(() => server.handle(message))
      .then((response) => {
        if (response) send(response);
      })
      .catch((error) => {
        process.stderr.write(`[${SERVER_NAME}] dispatch error: ${error?.stack ?? error}\n`);
        if (message?.id !== undefined && message?.id !== null) {
          send(jsonRpcError(message.id, -32603, 'Internal error'));
        }
      });
  });

  rl.on('close', () => {
    // Give queued responses a chance to flush before the process ends.
    setTimeout(() => shutdown(0), 25);
  });

  process.stdout.on('error', (error) => {
    if (error?.code === 'EPIPE') shutdown(0);
  });

  return server;
}
