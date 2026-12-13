import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { debugEnabled, resolveBridgeHome } from './config.js';
import { basicAuthHeader, findAccioGateway } from './accio-gateway.js';
import { findTeam, loadTeamRegistry } from './teams.js';

const DEFAULT_TIMEOUT_MS = 10_000;
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_WORKER_PROMPT = path.join(PROJECT_ROOT, 'examples', 'scheduled-task-prompt.zh.md');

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
    agentId: env.ACCIO_BRIDGE_AGENT_ID ?? fileConfig.agent_id ?? fileConfig.agentId ?? null,
    expertAutomations:
      parseJsonObject(env.ACCIO_BRIDGE_EXPERT_AUTOMATIONS) ??
      fileConfig.expert_automations ??
      fileConfig.expertAutomations ??
      {},
    workerPromptFile: path.resolve(
      env.ACCIO_BRIDGE_WORKER_PROMPT_FILE ??
        fileConfig.worker_prompt_file ??
        fileConfig.workerPromptFile ??
        DEFAULT_WORKER_PROMPT
    ),
    conversationPrefix:
      env.ACCIO_BRIDGE_CONVERSATION_PREFIX ??
      fileConfig.conversation_prefix ??
      fileConfig.conversationPrefix ??
      'Bridge task',
    automationPrefix:
      env.ACCIO_BRIDGE_AUTOMATION_PREFIX ??
      fileConfig.automation_prefix ??
      fileConfig.automationPrefix ??
      'Bridge Worker',
    sessionTimeoutSeconds: Math.max(
      60,
      Number(
        env.ACCIO_BRIDGE_SESSION_TIMEOUT_SECONDS ??
          fileConfig.session_timeout_seconds ??
          fileConfig.sessionTimeoutSeconds ??
          1800
      ) || 1800
    ),
    sessionTtlMs: Math.max(
      60_000,
      Number(
        env.ACCIO_BRIDGE_SESSION_TTL_MS ??
          fileConfig.session_ttl_ms ??
          fileConfig.sessionTtlMs ??
          2 * 60 * 60 * 1000
      ) || 2 * 60 * 60 * 1000
    ),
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

async function postJson(fetchImpl, url, headers, body, timeoutMs) {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  return { ok: response.ok, status: response.status, body: parsed };
}

async function dispatchViaTeamSession(config, task, { fetchImpl, reason, env }) {
  const teamId = task?.metadata?.team_id;
  const explicitMembers = Array.isArray(task?.metadata?.team_agent_ids)
    ? task.metadata.team_agent_ids.filter(Boolean)
    : [];
  let team = null;
  if (teamId) {
    const registry = await loadTeamRegistry({ env });
    team = findTeam(registry, teamId);
    if (!team) {
      return {
        attempted: true,
        ok: false,
        mode: 'session',
        error: `Team '${teamId}' is not in the installed team registry`
      };
    }
  } else if (explicitMembers.length >= 2) {
    team = {
      team_id: null,
      name: task.metadata?.team_name ?? `Bridge team: ${task.title ?? task.id}`,
      lead_agent_id: task.metadata?.team_lead_agent_id ?? explicitMembers[0],
      member_ids: explicitMembers
    };
  }
  if (!team) {
    return {
      attempted: true,
      ok: false,
      mode: 'session',
      error: 'team_id or team_agent_ids (at least two) is required for team dispatch'
    };
  }

  const discovered = findAccioGateway();
  const url = (config.gatewayUrl ?? discovered?.url ?? '').replace(/\/$/, '');
  const username = config.gatewayUsername ?? discovered?.username ?? 'phoenix';
  const password = config.gatewayPassword ?? discovered?.password ?? '';
  if (!url || !password) {
    return {
      attempted: true,
      ok: false,
      mode: 'session',
      team_name: team.name,
      error: 'Accio gateway URL or credentials are not configured'
    };
  }
  if (!fs.existsSync(config.workerPromptFile)) {
    return {
      attempted: true,
      ok: false,
      mode: 'session',
      team_name: team.name,
      error: `Worker prompt file not found: ${config.workerPromptFile}`
    };
  }

  const headers = {
    'content-type': 'application/json',
    authorization: basicAuthHeader(username, password)
  };
  const prompt = fs.readFileSync(config.workerPromptFile, 'utf8');
  const started = Date.now();
  const automation = await postJson(
    fetchImpl,
    `${url}/automations`,
    headers,
    {
      name: `${config.automationPrefix} ${team.name} ${task.id}`.slice(0, 160),
      enabled: true,
      deleteAfterRun: false,
      catchUp: false,
      sessionHistoryMode: 'conversation',
      timeoutSeconds: config.sessionTimeoutSeconds,
      target: {
        type: 'team_new',
        leadAgentId: team.lead_agent_id,
        agentIds: team.member_ids,
        // Accio's /automations target normalizer requires an explicit team mode.
        // Without it the gateway rejects the whole target with "target is required".
        mode: 'legacy'
      },
      agentId: team.lead_agent_id,
      payloadKind: 'agent',
      schedule: { kind: 'at', atMs: Date.now() + config.sessionTtlMs },
      prompt
    },
    config.timeoutMs
  );
  const automationId = automation.body?.data?.id;
  if (!automation.ok || !automationId) {
    return {
      attempted: true,
      ok: false,
      mode: 'session',
      team_id: team.team_id ?? null,
      team_name: team.name,
      http_status: automation.status,
      error: automation.body?.error ?? 'Failed to create Accio team automation'
    };
  }

  const run = await postJson(
    fetchImpl,
    `${url}/automations/${encodeURIComponent(automationId)}/run`,
    headers,
    {},
    config.timeoutMs
  );

  return {
    attempted: true,
    ok: run.ok && run.body?.success !== false,
    mode: 'session',
    team_id: team.team_id ?? null,
    team_name: team.name,
    lead_agent_id: team.lead_agent_id,
    agent_ids: team.member_ids,
    automation_id: automationId,
    http_status: run.status,
    duration_ms: Date.now() - started,
    ...(run.ok && run.body?.success !== false
      ? {}
      : { error: run.body?.error ?? `Gateway returned HTTP ${run.status}` }),
    reason
  };
}

async function dispatchViaSession(config, task, { fetchImpl, reason, env }) {
  const teamId = task?.metadata?.team_id;
  const teamAgentIds = Array.isArray(task?.metadata?.team_agent_ids)
    ? task.metadata.team_agent_ids.filter(Boolean)
    : [];
  if (teamId || teamAgentIds.length >= 2) {
    return dispatchViaTeamSession(config, task, { fetchImpl, reason, env });
  }

  const expertId = task?.metadata?.expert_id;
  if (!expertId) {
    return {
      attempted: true,
      ok: false,
      mode: 'session',
      error: 'expert_id is required for session dispatch; call accio_resolve_expert first'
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
      mode: 'session',
      error: 'Accio gateway URL is not configured and no gateway-cli.json was found'
    };
  }
  if (!password) {
    return {
      attempted: true,
      ok: false,
      mode: 'session',
      error: 'Accio gateway credentials are not configured'
    };
  }
  if (!fs.existsSync(config.workerPromptFile)) {
    return {
      attempted: true,
      ok: false,
      mode: 'session',
      error: `Worker prompt file not found: ${config.workerPromptFile}`
    };
  }

  const headers = {
    'content-type': 'application/json',
    authorization: basicAuthHeader(username, password)
  };
  const prompt = fs.readFileSync(config.workerPromptFile, 'utf8');
  const started = Date.now();

  const conversationName = `${config.conversationPrefix} ${task.id} ${task.title ?? ''}`
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  const conversation = await postJson(
    fetchImpl,
    `${url}/conversation`,
    headers,
    {
      name: conversationName,
      type: 'dm',
      agentId: expertId,
      from: 'desktop',
      metadata: {
        bridge_task_id: task.id,
        expert_id: expertId,
        expert_name: task.metadata?.expert_name ?? null
      }
    },
    config.timeoutMs
  );
  const conversationId = conversation.body?.data?.id;
  if (!conversation.ok || !conversationId) {
    return {
      attempted: true,
      ok: false,
      mode: 'session',
      expert_id: expertId,
      http_status: conversation.status,
      error: conversation.body?.error ?? 'Failed to create Accio conversation'
    };
  }

  const automation = await postJson(
    fetchImpl,
    `${url}/automations`,
    headers,
    {
      name: `${config.automationPrefix} ${task.id}`.slice(0, 160),
      enabled: true,
      deleteAfterRun: false,
      catchUp: false,
      sessionHistoryMode: 'conversation',
      timeoutSeconds: config.sessionTimeoutSeconds,
      target: { type: 'conversation', conversationId },
      agentId: expertId,
      payloadKind: 'agent',
      schedule: { kind: 'at', atMs: Date.now() + config.sessionTtlMs },
      prompt
    },
    config.timeoutMs
  );
  const automationId = automation.body?.data?.id;
  if (!automation.ok || !automationId) {
    return {
      attempted: true,
      ok: false,
      mode: 'session',
      expert_id: expertId,
      conversation_id: conversationId,
      http_status: automation.status,
      error: automation.body?.error ?? 'Failed to create Accio automation'
    };
  }

  const run = await postJson(
    fetchImpl,
    `${url}/automations/${encodeURIComponent(automationId)}/run`,
    headers,
    {},
    config.timeoutMs
  );

  return {
    attempted: true,
    ok: run.ok && run.body?.success !== false,
    mode: 'session',
    expert_id: expertId,
    conversation_id: conversationId,
    automation_id: automationId,
    http_status: run.status,
    duration_ms: Date.now() - started,
    ...(run.ok && run.body?.success !== false
      ? {}
      : { error: run.body?.error ?? `Gateway returned HTTP ${run.status}` }),
    reason
  };
}

async function dispatchViaGateway(config, task, { fetchImpl, reason }) {
  if (task?.metadata?.team_id || (task?.metadata?.team_agent_ids ?? []).length >= 2) {
    return {
      attempted: true,
      ok: false,
      mode: 'gateway',
      error: 'Team tasks require session dispatch; gateway mode only supports fixed expert workers'
    };
  }
  let automationId = config.automationId;
  const expertId = task?.metadata?.expert_id;
  if (expertId) {
    const mapped = config.expertAutomations?.[expertId];
    if (mapped) {
      automationId = mapped;
    } else if (config.agentId) {
      if (config.agentId !== expertId) {
        return {
          attempted: true,
          ok: false,
          mode: 'gateway',
          expert_id: expertId,
          error:
            'Selected expert does not match the fixed automation agent; configure expert_automations or use session mode'
        };
      }
    } else if (automationId) {
      return {
        attempted: true,
        ok: false,
        mode: 'gateway',
        expert_id: expertId,
        error:
          'Selected expert has no automation mapping; configure expert_automations or use session mode'
      };
    }
  }

  if (!automationId) {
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

  const endpoint = `${url}/automations/${encodeURIComponent(automationId)}/run`;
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
    automation_id: automationId,
    expert_id: expertId ?? null,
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
    expert_id: task?.metadata?.expert_id ?? null,
    team_id: task?.metadata?.team_id ?? null,
    team_agent_ids: task?.metadata?.team_agent_ids ?? null,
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
    if (config.mode === 'session' || config.mode === 'gateway_session') {
      return await dispatchViaSession(config, task, { fetchImpl, reason, env });
    }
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
