import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Locate the loopback Gateway credential file that Accio writes for its own UI.
 * Only the fields needed for a local request are returned. Callers must never
 * log the password or persist this object.
 */
export function findAccioGateway() {
  const accountsDir = path.join(os.homedir(), '.accio', 'accounts');
  if (!fs.existsSync(accountsDir)) return null;

  const candidates = [];
  for (const account of fs.readdirSync(accountsDir)) {
    const file = path.join(accountsDir, account, '.accio', 'runtime', 'gateway-cli.json');
    if (!fs.existsSync(file)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data.url && data.password) {
        candidates.push({
          url: String(data.url).replace(/\/$/, ''),
          wsUrl: data.wsUrl,
          username: data.username ?? 'phoenix',
          password: data.password,
          createdAt: data.createdAt,
          file
        });
      }
    } catch {
      // Ignore malformed or rotated files.
    }
  }

  candidates.sort((left, right) => {
    const leftTime = Date.parse(left.createdAt ?? 0) || 0;
    const rightTime = Date.parse(right.createdAt ?? 0) || 0;
    return rightTime - leftTime;
  });

  return candidates[0] ?? null;
}

export function basicAuthHeader(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}
