import fs from 'node:fs';
import path from 'node:path';

import { debugEnabled, resolveBridgeHome } from './config.js';
import { basicAuthHeader, findAccioGateway } from './accio-gateway.js';

const DEFAULT_TIMEOUT_MS = 10_000;

function parseJsonObject(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'object') return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function resolveDispatchConfigPath(env = process.env) {
  const configured = env.ACCIO_BRIDGE_DISPATCH_CONFIG;
  if (configured && configured.trim()) return path.resolve(configured.trim());
  return path.join(resolveBridgeHome(), 'dispatch.json');
}

/**
 * Load dispatch settings from environment variables and an optional local JSON
 * file. Nothing is required by default; mode "off" keeps the bridge identical to
 * v1.0.
 *
 * dispatch.json example (keep it out of Git):
 * {
 *   "mode": "gateway",
 *   "automation_id": "cron-...",
 *   "gateway_url": "http://localhost:4097",
 *   "gateway_username": "phoenix",
 *   "gateway_password": "..."
 * }
 */
export function loadDispatchConfig(env = process.env) {
  const filePath = resolveDispatchConfigPath(env);
  let fileConfig = {};
  let fileError = null;
  if (fs.existsSync(filePath)) {
    try {
      fileConfig = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (error) {
      fileError = `Invalid dispatch config: ${error.message}`;
      fileConfig = {};
    }
  }

  const mode = String(
    env.ACCIO_BRIDGE_DISPATCH_MODE ?? fileConfig.mode ?? 'off'
  ).toLowerCase();

  return {
    mode,
    enabled: !['off', 'none', 'disabled', ''].includes(mode),
    automationId:
      env.ACCIO_BRIDGE_AUTOMATION_ID ??
      fileConfig.automation_id ??
      fileConfig.automationId ??
      null,
    gatewayUrl:
      env.ACCIO_GATEWAY_URL ?? fileConfig.gateway_url ?? fileConfig.gatewayUrl ?? null,
    gatewayUsername:
      env.ACCIO_GATEWAY_USER ??
      fileConfig.gateway_username ??
      fileConfig.gatewayUsername ??
      null,
    gatewayPassword:
      env.ACCIO_GATEWAY_PASSWORD ??
      fileConfig.gateway_password ??
      fileConfig.gatewayPassword ??
      null,
    webhookUrl:
      env.ACCIO_BRIDGE_WEBHOOK_URL ?? fileConfig.webhook_url ?? fileConfig.webhookUrl ?? null,
    webhookHeaders:
      parseJsonObject(env.ACCIO_BRIDGE_WEBHOOK_HEADERS) ??
      fileConfig.webhook_headers ??
      fileConfig.webhookHeaders ??
      null,
    webhookBody:
      env.ACCIO_BRIDGE_WEBHOOK_BODY ?? fileConfig.webhook_body ?? fileConfig.webhookBody ?? null,
    timeoutMs: Math.max(
      1000,
      Number(
        env.ACCIO_BRIDGE_DISPATCH_TIMEOUT_MS ??
          fileConfig.timeout_ms ??
          fileConfig.timeoutMs ??
          DEFAULT_TIMEOUT_MS
      ) || DEFAULT_TIMEOUT_MS
    ),
    filePath,
    fileError
  };
}

function shortError(error) {
  return String(error?.message ?? error).slice(0, 500);
}

async function dispatchViaGateway(config, task, { fetchImpl, reason }) {
  if (!config.automationId) {
    return {
      attempted: true,
      ok: false,
      mode: 'gateway',
      error: 'ACCIO_BRIDGE_AUTOMATION_ID is required for gateway dispatch'
    };
  }

  const discovered = findAccioGateway();
  const url = (config.gatewayUrl ?? discovered?.url ?? '').replace(/\/$/, '');
  const username = config.gatewayUsername ?? discovered?.username ?? 'phoenix';
  const password = config.gatewayPassword ?? discovered?.password ?? '';

  if (!url) {
    return {
      attempted: true,
      ok: false,
      mode: 'gateway',
      error: 'Accio gateway URL is not configured and no gateway-cli.json was found'
    };
  }
  if (!password) {
    return {
      attempted: true,
      ok: false,
      mode: 'gateway',
      error: 'Accio gateway credentials are not configured'
    };
  }

  const endpoint = `${url}/automations/${encodeURIComponent(config.automationId)}/run`;
  const started = Date.now();
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: basicAuthHeader(username, password)
    },
    body: JSON.stringify({}),
    signal: AbortSignal.timeout(config.timeoutMs)
  });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }

  const ok = response.ok && body?.success !== false;
  return {
    attempted: true,
    ok,
    mode: 'gateway',
    automation_id: config.automationId,
    http_status: response.status,
    duration_ms: Date.now() - started,
    ...(ok ? {} : { error: body?.error ?? `Gateway returned HTTP ${response.status}` }),
    reason
  };
}

async function dispatchViaWebhook(config, task, { fetchImpl, reason }) {
  if (!config.webhookUrl) {
    return {
      attempted: true,
      ok: false,
      mode: 'webhook',
      error: 'ACCIO_BRIDGE_WEBHOOK_URL is required for webhook dispatch'
    };
  }

  const headers = {
    'content-type': 'application/json',
    ...(config.webhookHeaders ?? {})
  };
  const defaultBody = {
    event: 'task_submitted',
    task_id: task?.id ?? null,
    title: task?.title ?? null,
    reason
  };
  const body =
    config.webhookBody === undefined || config.webhookBody === null
      ? JSON.stringify(defaultBody)
      : typeof config.webhookBody === 'string'
        ? config.webhookBody
        : JSON.stringify(config.webhookBody);

  const started = Date.now();
  const response = await fetchImpl(config.webhookUrl, {
    method: 'POST',
    headers,
    body,
    signal: AbortSignal.timeout(config.timeoutMs)
  });
  return {
    attempted: true,
    ok: response.ok,
    mode: 'webhook',
    http_status: response.status,
    duration_ms: Date.now() - started,
    ...(response.ok ? {} : { error: `Webhook returned HTTP ${response.status}` }),
    reason
  };
}

/**
 * Best-effort wake-up. Never throws: a dispatch failure must not fail task
 * creation. The queue + 30-minute fallback remain the source of truth.
 */
export async function dispatchTask(task, options = {}) {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const reason = options.reason ?? 'task_submitted';
  const config = loadDispatchConfig(env);

  if (!config.enabled) {
    return { attempted: false, ok: true, mode: 'off', reason };
  }
  if (config.fileError) {
    return { attempted: true, ok: false, mode: config.mode, error: config.fileError, reason };
  }
  if (typeof fetchImpl !== 'function') {
    return {
      attempted: true,
      ok: false,
      mode: config.mode,
      error: 'fetch is not available in this Node.js runtime',
      reason
    };
  }

  try {
    if (config.mode === 'gateway') {
      return await dispatchViaGateway(config, task, { fetchImpl, reason });
    }
    if (config.mode === 'webhook') {
      return await dispatchViaWebhook(config, task, { fetchImpl, reason });
    }
    return {
      attempted: true,
      ok: false,
      mode: config.mode,
      error: `Unknown ACCIO_BRIDGE_DISPATCH_MODE: ${config.mode}`,
      reason
    };
  } catch (error) {
    if (debugEnabled()) {
      process.stderr.write(`[dispatch] ${shortError(error)}\n`);
    }
    return {
      attempted: true,
      ok: false,
      mode: config.mode,
      error: shortError(error),
      reason
    };
  }
}
