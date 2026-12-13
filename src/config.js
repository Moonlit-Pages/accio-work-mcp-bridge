import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VERSION = '1.1.0';
export const SERVER_NAME = 'accio-work-bridge';
export const DEFAULT_LEASE_SECONDS = 30 * 60;
export const MIN_LEASE_SECONDS = 30;
export const MAX_LEASE_SECONDS = 24 * 60 * 60;

export const STATUSES = Object.freeze([
  'pending',
  'claimed',
  'running',
  'submitted',
  'approved',
  'rejected',
  'failed',
  'cancelled'
]);

export const TERMINAL_STATUSES = Object.freeze([
  'approved',
  'rejected',
  'failed',
  'cancelled'
]);

/**
 * The bridge keeps all state in a single SQLite file so that two independent
 * MCP client processes (OpenCode and Accio Work) see the same queue.
 */
export function resolveBridgeHome() {
  const configured = process.env.ACCIO_BRIDGE_HOME;
  if (configured && configured.trim()) {
    return path.resolve(configured.trim());
  }
  return path.join(os.homedir(), '.accio-work-bridge');
}

export function resolveDbPath() {
  const configured = process.env.ACCIO_BRIDGE_DB;
  if (configured && configured.trim()) {
    return path.resolve(configured.trim());
  }
  return path.join(resolveBridgeHome(), 'bridge.db');
}

export function ensureParentDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

export function nowMs() {
  return Date.now();
}

export function newTaskId() {
  const time = Date.now().toString(36);
  const random = crypto.randomBytes(5).toString('hex');
  return `task_${time}_${random}`;
}

export function newClaimToken() {
  return crypto.randomBytes(24).toString('base64url');
}

export function toIso(ms) {
  if (ms === null || ms === undefined) return null;
  return new Date(Number(ms)).toISOString();
}

export function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function byteLength(value) {
  if (value === null || value === undefined) return 0;
  return Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function debugEnabled() {
  const value = String(process.env.ACCIO_BRIDGE_LOG ?? '').toLowerCase();
  return value === 'debug' || value === 'trace' || value === '1' || value === 'true';
}
