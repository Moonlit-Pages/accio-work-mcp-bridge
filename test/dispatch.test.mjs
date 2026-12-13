import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { BridgeClient } from '../src/client.js';
import { dispatchTask, loadDispatchConfig } from '../src/dispatch.js';

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function captureServer(statusCode = 200, responseBody = { success: true }) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      requests.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        contentType: req.headers['content-type'],
        body
      });
      res.writeHead(statusCode, { 'content-type': 'application/json' });
      res.end(JSON.stringify(responseBody));
    });
  });
  return { server, requests };
}

test('dispatch is a no-op when mode is off', async () => {
  let called = false;
  const result = await dispatchTask(
    { id: 'task-1', title: 'Test' },
    {
      env: { ACCIO_BRIDGE_DISPATCH_MODE: 'off' },
      fetchImpl: async () => {
        called = true;
        throw new Error('must not be called');
      }
    }
  );
  assert.deepEqual(result, { attempted: false, ok: true, mode: 'off', reason: 'task_submitted' });
  assert.equal(called, false);
});

test('gateway dispatch posts to /automations/:id/run with local basic auth', async () => {
  const { server, requests } = captureServer();
  const port = await listen(server);
  try {
    const result = await dispatchTask(
      { id: 'task-1', title: 'Test' },
      {
        env: {
          ACCIO_BRIDGE_DISPATCH_MODE: 'gateway',
          ACCIO_BRIDGE_AUTOMATION_ID: 'cron-123',
          ACCIO_GATEWAY_URL: `http://127.0.0.1:${port}`,
          ACCIO_GATEWAY_USER: 'phoenix',
          ACCIO_GATEWAY_PASSWORD: 'secret'
        }
      }
    );
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'gateway');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].url, '/automations/cron-123/run');
    assert.equal(
      requests[0].authorization,
      `Basic ${Buffer.from('phoenix:secret').toString('base64')}`
    );
    assert.equal(requests[0].body, '{}');
  } finally {
    await close(server);
  }
});

test('gateway dispatch failure is returned, not thrown', async () => {
  const { server, requests } = captureServer(500, { success: false, error: 'boom' });
  const port = await listen(server);
  try {
    const result = await dispatchTask(
      { id: 'task-1', title: 'Test' },
      {
        env: {
          ACCIO_BRIDGE_DISPATCH_MODE: 'gateway',
          ACCIO_BRIDGE_AUTOMATION_ID: 'cron-123',
          ACCIO_GATEWAY_URL: `http://127.0.0.1:${port}`,
          ACCIO_GATEWAY_USER: 'phoenix',
          ACCIO_GATEWAY_PASSWORD: 'secret'
        }
      }
    );
    assert.equal(result.attempted, true);
    assert.equal(result.ok, false);
    assert.equal(result.error, 'boom');
    assert.equal(requests.length, 1);
  } finally {
    await close(server);
  }
});

test('webhook dispatch sends configured headers and body', async () => {
  const { server, requests } = captureServer();
  const port = await listen(server);
  try {
    const result = await dispatchTask(
      { id: 'task-2', title: 'Webhook test' },
      {
        env: {
          ACCIO_BRIDGE_DISPATCH_MODE: 'webhook',
          ACCIO_BRIDGE_WEBHOOK_URL: `http://127.0.0.1:${port}/hook`,
          ACCIO_BRIDGE_WEBHOOK_HEADERS: '{"x-bridge-token":"token-value"}',
          ACCIO_BRIDGE_WEBHOOK_BODY: '{"event":"wake"}'
        }
      }
    );
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'webhook');
    assert.equal(requests[0].url, '/hook');
    assert.equal(requests[0].body, '{"event":"wake"}');
    assert.equal(requests[0].contentType, 'application/json');
  } finally {
    await close(server);
  }
});

test('config reads a local dispatch.json without exposing secrets in the summary', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'accio-dispatch-config-'));
  const file = path.join(dir, 'dispatch.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      mode: 'gateway',
      automation_id: 'cron-config',
      gateway_url: 'http://127.0.0.1:4097',
      gateway_username: 'phoenix',
      gateway_password: 'secret-value'
    })
  );
  try {
    const config = loadDispatchConfig({ ACCIO_BRIDGE_DISPATCH_CONFIG: file });
    assert.equal(config.enabled, true);
    assert.equal(config.mode, 'gateway');
    assert.equal(config.automationId, 'cron-config');
    assert.equal(config.gatewayPassword, 'secret-value');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP submit_task triggers the configured gateway dispatch', async () => {
  const { server, requests } = captureServer();
  const port = await listen(server);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'accio-dispatch-mcp-'));
  const dbPath = path.join(dir, 'bridge.db');
  const client = new BridgeClient({
    dbPath,
    name: 'opencode',
    env: {
      ACCIO_BRIDGE_DISPATCH_MODE: 'gateway',
      ACCIO_BRIDGE_AUTOMATION_ID: 'cron-456',
      ACCIO_GATEWAY_URL: `http://127.0.0.1:${port}`,
      ACCIO_GATEWAY_USER: 'phoenix',
      ACCIO_GATEWAY_PASSWORD: 'secret'
    }
  });
  try {
    await client.initialize();
    const submitted = await client.call('accio_submit_task', {
      title: 'Dispatch integration',
      instructions: 'No-op test task.'
    });
    assert.equal(submitted.isError, false);
    assert.equal(submitted.payload.dispatch.attempted, true);
    assert.equal(submitted.payload.dispatch.ok, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/automations/cron-456/run');
  } finally {
    await client.close();
    await close(server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('session dispatch creates a new conversation and automation for the selected expert', async () => {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      let parsed = null;
      try { parsed = body ? JSON.parse(body) : null; } catch {}
      requests.push({ url: req.url, body: parsed });
      if (req.url === '/conversation') {
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { id: 'CID-test-session' } }));
        return;
      }
      if (req.url === '/automations') {
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { id: 'cron-test-session' } }));
        return;
      }
      if (req.url === '/automations/cron-test-session/run') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { status: 'ok' } }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: false }));
    });
  });
  const port = await listen(server);
  const promptFile = path.join(os.tmpdir(), `accio-session-prompt-${process.pid}.md`);
  fs.writeFileSync(promptFile, 'worker prompt');
  try {
    const result = await dispatchTask(
      {
        id: 'task-session',
        title: 'Optimize product detail page',
        metadata: { expert_id: 'MID-SELLER', expert_name: 'Seller Expert' }
      },
      {
        env: {
          ACCIO_BRIDGE_DISPATCH_MODE: 'session',
          ACCIO_GATEWAY_URL: `http://127.0.0.1:${port}`,
          ACCIO_GATEWAY_USER: 'phoenix',
          ACCIO_GATEWAY_PASSWORD: 'secret',
          ACCIO_BRIDGE_WORKER_PROMPT_FILE: promptFile
        }
      }
    );
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'session');
    assert.equal(result.expert_id, 'MID-SELLER');
    assert.equal(result.conversation_id, 'CID-test-session');
    assert.equal(result.automation_id, 'cron-test-session');

    const conversation = requests.find((entry) => entry.url === '/conversation');
    assert.equal(conversation.body.agentId, 'MID-SELLER');
    assert.equal(conversation.body.type, 'dm');
    assert.match(conversation.body.name, /task-session/);

    const automation = requests.find((entry) => entry.url === '/automations');
    assert.equal(automation.body.agentId, 'MID-SELLER');
    assert.equal(automation.body.target.conversationId, 'CID-test-session');
    assert.equal(automation.body.prompt, 'worker prompt');
  } finally {
    await close(server);
    fs.rmSync(promptFile, { force: true });
  }
});

test('team session dispatch creates a team_new automation without a DM conversation', async () => {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      let parsed = null;
      try { parsed = body ? JSON.parse(body) : null; } catch {}
      requests.push({ url: req.url, body: parsed });
      if (req.url === '/automations') {
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { id: 'cron-team-session' } }));
        return;
      }
      if (req.url === '/automations/cron-team-session/run') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { status: 'ok' } }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: false }));
    });
  });
  const port = await listen(server);
  const promptFile = path.join(os.tmpdir(), `accio-team-prompt-${process.pid}.md`);
  fs.writeFileSync(promptFile, 'team worker prompt');
  try {
    const result = await dispatchTask(
      {
        id: 'task-team',
        title: 'SEO and listing team task',
        metadata: {
          team_name: 'SEO Team',
          team_lead_agent_id: 'MID-A',
          team_agent_ids: ['MID-A', 'MID-B', 'MID-C']
        }
      },
      {
        env: {
          ACCIO_BRIDGE_DISPATCH_MODE: 'session',
          ACCIO_GATEWAY_URL: `http://127.0.0.1:${port}`,
          ACCIO_GATEWAY_USER: 'phoenix',
          ACCIO_GATEWAY_PASSWORD: 'secret',
          ACCIO_BRIDGE_WORKER_PROMPT_FILE: promptFile
        }
      }
    );
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'session');
    assert.equal(result.team_name, 'SEO Team');
    assert.equal(result.lead_agent_id, 'MID-A');
    assert.deepEqual(result.agent_ids, ['MID-A', 'MID-B', 'MID-C']);
    assert.equal(result.automation_id, 'cron-team-session');

    assert.equal(requests.some((entry) => entry.url === '/conversation'), false);
    const automation = requests.find((entry) => entry.url === '/automations');
    assert.equal(automation.body.target.type, 'team_new');
    assert.equal(automation.body.target.leadAgentId, 'MID-A');
    assert.deepEqual(automation.body.target.agentIds, ['MID-A', 'MID-B', 'MID-C']);
    assert.equal(automation.body.target.mode, 'legacy');
    assert.equal(automation.body.prompt, 'team worker prompt');
  } finally {
    await close(server);
    fs.rmSync(promptFile, { force: true });
  }
});
