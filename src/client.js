import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SERVER_ENTRY = path.join(here, 'server.js');

/**
 * Minimal MCP stdio client used by the tests, the demo and by scripts that want
 * to drive the bridge without an MCP-capable agent harness.
 */
export class BridgeClient {
  constructor({
    dbPath,
    name = 'bridge-client',
    env = {},
    command = process.execPath,
    args = [DEFAULT_SERVER_ENTRY],
    cwd = undefined
  } = {}) {
    this.name = name;
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = '';
    this.closed = false;
    this.stderrLimit = 64 * 1024;

    this.proc = spawn(command, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ACCIO_BRIDGE_LOG: '',
        ...(dbPath ? { ACCIO_BRIDGE_DB: dbPath } : {}),
        ...env
      }
    });

    this.proc.stderr.on('data', (chunk) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-this.stderrLimit);
    });

    readline.createInterface({ input: this.proc.stdout }).on('line', (line) => {
      if (!line.trim()) return;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.id === undefined || message.id === null) return;
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        entry.reject(new Error(`${message.error.code}: ${message.error.message}`));
      } else {
        entry.resolve(message.result);
      }
    });

    this.proc.on('exit', (code, signal) => {
      this.closed = true;
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(
          new Error(`MCP process exited (code=${code}, signal=${signal}): ${this.stderr}`)
        );
      }
      this.pending.clear();
    });
  }

  request(method, params, timeoutMs = 20_000) {
    if (this.closed) return Promise.reject(new Error('MCP client is closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout waiting for ${method} (${timeoutMs}ms)`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  notify(method, params) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  async initialize() {
    const result = await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: this.name, version: '1.0.0' }
    });
    this.notify('notifications/initialized', {});
    return result;
  }

  listTools() {
    return this.request('tools/list', {});
  }

  async call(name, args = {}, timeoutMs = 120_000) {
    const result = await this.request('tools/call', { name, arguments: args }, timeoutMs);
    const text = result?.content?.[0]?.text;
    let payload = null;
    if (typeof text === 'string') {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = text;
      }
    }
    return {
      isError: Boolean(result?.isError),
      payload,
      raw: result
    };
  }

  async close() {
    if (this.closed) return;
    try {
      this.proc.stdin.end();
    } catch {
      // Ignore.
    }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.proc.kill();
        resolve();
      }, 1000);
      this.proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
