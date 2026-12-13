#!/usr/bin/env node
/**
 * Best-effort registration of this bridge as a custom MCP server in the running
 * Accio Work desktop app.
 *
 * It reads Accio's local gateway credential file (created by Accio itself) and
 * calls the local gateway over loopback. Nothing is sent to a remote server and
 * no credential is written to disk by this script.
 *
 * Usage:
 *   node scripts/register-accio.mjs [--dry-run] [--remove] [--name NAME]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildConfig } from './print-config.mjs';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const remove = args.includes('--remove');
const nameIndex = args.indexOf('--name');
const serverName = nameIndex >= 0 ? args[nameIndex + 1] : 'accio-work-bridge';

function findGatewayConfig() {
  const accountsDir = path.join(os.homedir(), '.accio', 'accounts');
  if (!fs.existsSync(accountsDir)) return null;

  const candidates = [];
  for (const account of fs.readdirSync(accountsDir)) {
    const file = path.join(accountsDir, account, '.accio', 'runtime', 'gateway-cli.json');
    if (!fs.existsSync(file)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data.url && data.password) candidates.push({ ...data, file });
    } catch {
      // Ignore malformed files.
    }
  }

  candidates.sort((left, right) => {
    const leftTime = Date.parse(left.createdAt ?? 0) || 0;
    const rightTime = Date.parse(right.createdAt ?? 0) || 0;
    return rightTime - leftTime;
  });

  return candidates[0] ?? null;
}

function basicAuth(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

async function request(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120_000);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const text = await response.text();
    let body;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: response.status, ok: response.ok, body };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const gateway = findGatewayConfig();
  if (!gateway) {
    console.error(
      'Could not find Accio gateway credentials at ~/.accio/accounts/*/.accio/runtime/gateway-cli.json.\n' +
        'Start Accio Work once, then retry. You can also add the server manually (see docs/ACCIO_SETUP.md).'
    );
    process.exit(1);
  }

  const baseUrl = (process.env.ACCIO_GATEWAY_URL ?? gateway.url).replace(/\/$/, '');
  const headers = {
    'content-type': 'application/json',
    authorization: basicAuth(gateway.username ?? 'phoenix', gateway.password)
  };

  const listed = await request(`${baseUrl}/mcp/custom/servers`, { headers });
  if (!listed.ok) {
    console.error(`Gateway list failed: HTTP ${listed.status}`);
    console.error(JSON.stringify(listed.body, null, 2));
    process.exit(1);
  }
  const existing = listed.body?.data?.servers ?? [];
  const exists = existing.some((server) => server.name === serverName);

  if (remove) {
    if (!exists) {
      console.log(`Server '${serverName}' is not registered.`);
      return;
    }
    if (dryRun) {
      console.log(`[dry-run] Would DELETE ${baseUrl}/mcp/custom/servers/${serverName}`);
      return;
    }
    const deleted = await request(`${baseUrl}/mcp/custom/servers/${serverName}`, {
      method: 'DELETE',
      headers
    });
    console.log(JSON.stringify(deleted.body, null, 2));
    return;
  }

  const config = buildConfig().accio;
  const payload = { ...config, name: serverName };

  console.log(`Gateway: ${baseUrl}`);
  console.log(`Server:  ${serverName} (${exists ? 'update' : 'create'})`);
  console.log(`DB:      ${config.environment.ACCIO_BRIDGE_HOME}`);

  if (dryRun) {
    console.log('[dry-run] Payload:');
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  const save = exists
    ? await request(`${baseUrl}/mcp/custom/servers/${encodeURIComponent(serverName)}`, {
        method: 'PUT',
        headers,
        body: JSON.stringify((() => {
          const { name, ...rest } = payload;
          return rest;
        })())
      })
    : await request(`${baseUrl}/mcp/custom/servers`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload)
      });

  if (!save.ok) {
    console.error(`Save failed: HTTP ${save.status}`);
    console.error(JSON.stringify(save.body, null, 2));
    process.exit(1);
  }
  console.log('Saved:', JSON.stringify(save.body));

  const tested = await request(
    `${baseUrl}/mcp/custom/servers/${encodeURIComponent(serverName)}/test`,
    { method: 'POST', headers, body: '{}' }
  );
  console.log('Test: ', JSON.stringify(tested.body, null, 2));

  if (!tested.ok || !tested.body?.data?.connected) {
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error?.stack ?? error);
  process.exit(1);
});
