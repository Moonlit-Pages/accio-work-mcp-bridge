import { basicAuthHeader, findAccioGateway } from './accio-gateway.js';

function notConfigured(kind, detail) {
  return {
    ok: false,
    code: 'ADAPTER_NOT_CONFIGURED',
    error: `${kind} creation adapter is not configured${detail ? `: ${detail}` : ''}`
  };
}

async function postJson(url, body, headers, timeoutMs = 30_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    });
    const text = await response.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok || parsed?.ok === false || parsed?.success === false) {
      return {
        ok: false,
        code: parsed?.code ?? parsed?.error?.code ?? `HTTP_${response.status}`,
        error:
          parsed?.error?.message ??
          parsed?.error ??
          parsed?.message ??
          `adapter returned HTTP ${response.status}`,
        http_status: response.status
      };
    }
    return {
      ok: true,
      id: parsed?.id ?? parsed?.data?.id ?? parsed?.data?.jobId ?? null,
      response: parsed
    };
  } catch (error) {
    return {
      ok: false,
      code: error?.name === 'AbortError' ? 'ADAPTER_TIMEOUT' : 'ADAPTER_UNREACHABLE',
      error: String(error?.message ?? error)
    };
  } finally {
    clearTimeout(timer);
  }
}

export function createHttpAutomationAdapter({ url, token, timeoutMs } = {}) {
  const base = String(url).replace(/\/$/, '');
  const headers = {
    'content-type': 'application/json',
    ...(token ? { authorization: `Bearer ${token}` } : {})
  };
  const call = (path, payload) => postJson(`${base}${path}`, payload, headers, timeoutMs);
  return {
    kind: 'http',
    createScheduledTask: (request) => call('/scheduled-task', request),
    createHeartbeat: (request) => call('/heartbeat', request),
    createSkill: (request) => call('/skill', request),
    createPlugin: (request) => call('/plugin', request)
  };
}

function gatewayBody(request, { agentId, name, kind }) {
  return {
    name: name ?? request.name ?? `Accio recurring ${kind}`,
    enabled: true,
    deleteAfterRun: false,
    catchUp: false,
    sessionHistoryMode: 'conversation',
    timeoutSeconds: Number(request.timeout_seconds ?? 1800),
    target: { type: 'agent_sticky', agentId },
    agentId,
    payloadKind: 'agent',
    schedule: request.schedule,
    prompt: request.prompt
  };
}

export function createGatewayAutomationAdapter(env = process.env) {
  const gateway = findAccioGateway();
  const agentId = String(env.ACCIO_BRIDGE_AUTOMATION_AGENT_ID ?? '').trim();
  const headers = gateway
    ? {
        'content-type': 'application/json',
        authorization: basicAuthHeader(gateway.username, gateway.password)
      }
    : null;

  async function createAutomation(request, kind, name) {
    if (!gateway) return notConfigured(kind, 'no local Accio gateway credentials');
    const requestAgentId = String(request.agent_id ?? '').trim();
    const effectiveAgentId = requestAgentId || agentId;
    if (!effectiveAgentId) {
      return notConfigured(
        kind,
        'set ACCIO_BRIDGE_AUTOMATION_AGENT_ID or pass agent_id to the create tool'
      );
    }
    const result = await postJson(
      `${gateway.url.replace(/\/$/, '')}/automations`,
      gatewayBody(request, { agentId: effectiveAgentId, name, kind }),
      headers
    );
    return result;
  }

  return {
    kind: 'gateway',
    createScheduledTask: (request) => createAutomation(request, 'scheduled_task', request.name),
    createHeartbeat: (request) => createAutomation(request, 'heartbeat', request.name),
    createSkill: () =>
      notConfigured(
        'skill',
        'configure ACCIO_BRIDGE_AUTOMATION_ADAPTER_URL with a skill-creation endpoint'
      ),
    createPlugin: () =>
      notConfigured(
        'plugin',
        'configure ACCIO_BRIDGE_AUTOMATION_ADAPTER_URL with a plugin-creation endpoint'
      )
  };
}

export function createAutomationAdapter(env = process.env) {
  const url = String(env.ACCIO_BRIDGE_AUTOMATION_ADAPTER_URL ?? '').trim();
  if (url) {
    return createHttpAutomationAdapter({
      url,
      token: env.ACCIO_BRIDGE_AUTOMATION_ADAPTER_TOKEN,
      timeoutMs: Number(env.ACCIO_BRIDGE_AUTOMATION_ADAPTER_TIMEOUT_MS ?? 30_000)
    });
  }
  return createGatewayAutomationAdapter(env);
}
