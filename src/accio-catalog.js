import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { fail } from './errors.js';
import { sanitizeText } from './execution-report.js';

export function resolveAccioHome(env = process.env) {
  const configured = env.ACCIO_BRIDGE_ACCIO_HOME;
  if (configured && configured.trim()) return configured.trim();
  return path.join(os.homedir(), '.accio', 'accounts');
}

function safeDirs(directory) {
  try {
    return fs
      .readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function safeFiles(directory) {
  try {
    return fs.readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isFile());
  } catch {
    return [];
  }
}

export function listInstalledAccioCapabilities(options = {}) {
  const root = options.root ?? resolveAccioHome(options.env);
  const limit = Math.min(500, Math.max(1, Math.trunc(options.limit ?? 200)));
  const accounts = safeDirs(root);
  const skills = [];
  const plugins = [];
  const agents = [];

  for (const account of accounts) {
    const accountDir = path.join(root, account);
    for (const name of safeDirs(path.join(accountDir, 'skills')).slice(0, limit)) {
      const skillFile = path.join(accountDir, 'skills', name, 'SKILL.md');
      if (fs.existsSync(skillFile)) skills.push({ account_id: account, name });
    }
    for (const name of safeDirs(path.join(accountDir, 'plugins', 'installed')).slice(0, limit)) {
      plugins.push({ account_id: account, name });
    }
    for (const name of safeDirs(path.join(accountDir, 'agents')).slice(0, limit)) {
      if (!name.startsWith('MID-') && !name.startsWith('DID-')) continue;
      agents.push({ account_id: account, name });
      const agentSkills = path.join(accountDir, 'agents', name, 'agent-core', 'skills');
      for (const skill of safeDirs(agentSkills).slice(0, limit)) {
        const skillFile = path.join(agentSkills, skill, 'SKILL.md');
        if (fs.existsSync(skillFile)) {
          skills.push({ account_id: account, agent_id: name, name: skill });
        }
      }
    }
  }

  return {
    detected: accounts.length > 0,
    root,
    accounts,
    counts: {
      accounts: accounts.length,
      skills: skills.length,
      plugins: plugins.length,
      agents: agents.length
    },
    skills: skills.slice(0, limit),
    plugins: plugins.slice(0, limit),
    agents: agents.slice(0, limit),
    truncated:
      skills.length > limit || plugins.length > limit || agents.length > limit
  };
}

function messageText(entry) {
  const candidates = [
    entry?.text,
    entry?.content,
    entry?.message,
    entry?.data?.text,
    entry?.data?.content,
    entry?.message?.content
  ];
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value;
    if (Array.isArray(value)) {
      const parts = value
        .map((part) => (typeof part === 'string' ? part : part?.text))
        .filter((part) => typeof part === 'string' && part.trim());
      if (parts.length > 0) return parts.join('\n');
    }
  }
  return '';
}

function findSessionFile(root, conversationId, accountId) {
  const accounts = accountId ? [accountId] : safeDirs(root);
  for (const account of accounts) {
    const dir = path.join(root, account, 'conversations', 'dm');
    const files = safeFiles(dir)
      .filter((entry) => entry.name.startsWith(conversationId) && entry.name.endsWith('.jsonl'))
      .sort((left, right) => left.name.localeCompare(right.name));
    if (files.length > 0) {
      return { account, file: path.join(dir, files[0].name) };
    }
  }
  return null;
}

export function readAccioSession(input, options = {}) {
  const root = options.root ?? resolveAccioHome(options.env);
  const conversationId = String(input.conversation_id ?? '').trim();
  if (!conversationId) fail('INVALID_ARGUMENT', 'conversation_id is required');
  if (!/^[A-Za-z0-9._:-]+$/.test(conversationId)) {
    fail('INVALID_ARGUMENT', 'conversation_id contains unsupported characters');
  }
  const limit = Math.min(200, Math.max(1, Math.trunc(input.limit ?? 50)));
  const offset = Math.max(0, Math.trunc(input.offset ?? 0));

  const found = findSessionFile(root, conversationId, input.account_id);
  if (!found) {
    fail('SESSION_NOT_FOUND', `Session '${conversationId}' was not found`, {
      conversation_id: conversationId,
      root
    });
  }

  let lines = [];
  try {
    const stat = fs.statSync(found.file);
    if (stat.size > 20 * 1024 * 1024) {
      fail('SESSION_READ_FAILED', 'Session file is too large to read', {
        conversation_id: conversationId,
        bytes: stat.size,
        max: 20 * 1024 * 1024
      });
    }
    lines = fs.readFileSync(found.file, 'utf8').split(/\r?\n/).filter(Boolean);
  } catch (error) {
    fail('SESSION_READ_FAILED', 'Session file could not be read', {
      conversation_id: conversationId,
      error: String(error?.message ?? error)
    });
  }

  const messages = [];
  for (const line of lines) {
    let entry = null;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const text = messageText(entry);
    if (!text) continue;
    messages.push({
      role: entry.role ?? entry.sender ?? entry.from ?? entry.data?.role ?? 'unknown',
      status: entry.status ?? entry.data?.status ?? null,
      text: sanitizeText(text, 4000).value,
      at:
        entry.timestamp ??
        entry.createdAt ??
        entry.time ??
        entry.data?.createdAt ??
        entry.data?.timestamp ??
        null
    });
  }

  return {
    conversation_id: conversationId,
    account_id: found.account,
    file: found.file,
    total: messages.length,
    offset,
    limit,
    messages: messages.slice(offset, offset + limit)
  };
}
