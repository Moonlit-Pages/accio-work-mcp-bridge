import { fail } from './errors.js';

export const EXECUTION_TYPES = ['tool', 'plugin', 'skill', 'mcp', 'cli', 'other'];
export const EXECUTION_STATUSES = ['success', 'failed', 'skipped', 'unknown'];
export const MAX_EXECUTION_ITEMS = 200;
export const MAX_EXECUTION_ITEMS_PER_CALL = 50;
export const MAX_EXECUTION_REPORT_BYTES = 256 * 1024;

const MAX_PARAM_DEPTH = 3;
const MAX_PARAM_KEYS = 30;
const MAX_PARAM_ARRAY = 20;
const MAX_NAME_LENGTH = 200;
const MAX_ERROR_LENGTH = 1000;
const MAX_PARAM_STRING = 500;

const SECRET_KEY =
  /(token|secret|password|passwd|cookie|authorization|api[_-]?key|access[_-]?key|secret[_-]?key|client[_-]?secret|session[_-]?id|credential|bearer|private[_-]?key)/i;

const TEXT_PATTERNS = [
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, (match, prefix) => `${prefix} [REDACTED]`],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g, '[REDACTED_JWT]'],
  [/\b[a-f0-9]{32,}\b/gi, '[REDACTED]'],
  [
    /((?:access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|password|passwd|cookie|authorization|api[_-]?key|access[_-]?key|client[_-]?secret|session[_-]?id)\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi,
    (match, prefix) => `${prefix}[REDACTED]`
  ]
];

export function sanitizeText(input, maxLength) {
  let value = String(input ?? '');
  let redactions = 0;
  for (const [pattern, replacement] of TEXT_PATTERNS) {
    value = value.replace(pattern, (...args) => {
      redactions += 1;
      return typeof replacement === 'function' ? replacement(...args) : replacement;
    });
  }
  if (Number.isFinite(maxLength) && value.length > maxLength) {
    value = `${value.slice(0, maxLength)}…[truncated]`;
  }
  return { value, redactions };
}

export function sanitizeParams(input) {
  let redactions = 0;

  const walk = (value, depth, keyPath) => {
    if (value === null || value === undefined) return value ?? null;
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      const result = sanitizeText(value, MAX_PARAM_STRING);
      redactions += result.redactions;
      return result.value;
    }
    if (Array.isArray(value)) {
      if (depth >= MAX_PARAM_DEPTH) return '[max-depth]';
      return value.slice(0, MAX_PARAM_ARRAY).map((entry, index) =>
        walk(entry, depth + 1, [...keyPath, String(index)])
      );
    }
    if (typeof value === 'object') {
      if (depth >= MAX_PARAM_DEPTH) return '[max-depth]';
      const output = {};
      let count = 0;
      for (const [key, entry] of Object.entries(value)) {
        if (count >= MAX_PARAM_KEYS) break;
        count += 1;
        const safeKeyResult = sanitizeText(key, MAX_NAME_LENGTH);
        redactions += safeKeyResult.redactions;
        if (SECRET_KEY.test(key)) {
          output[safeKeyResult.value] = '[REDACTED]';
          redactions += 1;
          continue;
        }
        output[safeKeyResult.value] = walk(entry, depth + 1, [...keyPath, key]);
      }
      return output;
    }
    return '[unsupported]';
  };

  return { value: walk(input, 0, []), redactions };
}

function normalizeTimestamp(value, field, index) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    fail('INVALID_ARGUMENT', `execution item ${index}: ${field} must be an ISO timestamp string`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    fail('INVALID_ARGUMENT', `execution item ${index}: ${field} is not a valid timestamp`, {
      field,
      value
    });
  }
  return new Date(parsed).toISOString();
}

function normalizeStatus(value, index) {
  if (value === undefined || value === null || value === '') return 'unknown';
  const status = String(value).trim().toLowerCase();
  if (!EXECUTION_STATUSES.includes(status)) {
    fail(
      'INVALID_ARGUMENT',
      `execution item ${index}: status must be one of ${EXECUTION_STATUSES.join(', ')}`,
      { status: value }
    );
  }
  return status;
}

function normalizeType(value, index) {
  const type = String(value ?? '').trim().toLowerCase();
  if (!EXECUTION_TYPES.includes(type)) {
    fail(
      'INVALID_ARGUMENT',
      `execution item ${index}: type must be one of ${EXECUTION_TYPES.join(', ')}`,
      { type: value }
    );
  }
  return type;
}

export function normalizeExecutionItems(rawItems, context = {}) {
  if (rawItems === undefined || rawItems === null) return { items: [], redactions: 0 };
  if (!Array.isArray(rawItems)) {
    fail('INVALID_ARGUMENT', 'execution items must be an array');
  }
  const maxItems = context.maxItems ?? MAX_EXECUTION_ITEMS;
  if (rawItems.length > maxItems) {
    fail('EXECUTION_REPORT_TOO_LARGE', `At most ${maxItems} execution items are allowed per report`, {
      received: rawItems.length,
      max: maxItems
    });
  }

  let redactions = 0;
  const items = rawItems.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      fail('INVALID_ARGUMENT', `execution item ${index} must be an object`);
    }
    const nameResult = sanitizeText(raw.name, MAX_NAME_LENGTH);
    redactions += nameResult.redactions;
    const name = nameResult.value.trim();
    if (!name) fail('INVALID_ARGUMENT', `execution item ${index}: name is required`);

    const startedAt =
      normalizeTimestamp(raw.started_at ?? raw.startedAt, 'started_at', index) ??
      context.defaultStartedAt ??
      null;
    const finishedAt =
      normalizeTimestamp(raw.finished_at ?? raw.finishedAt, 'finished_at', index) ??
      context.defaultFinishedAt ??
      null;
    if (startedAt && finishedAt && Date.parse(finishedAt) < Date.parse(startedAt)) {
      fail('INVALID_ARGUMENT', `execution item ${index}: finished_at is before started_at`, {
        started_at: startedAt,
        finished_at: finishedAt
      });
    }

    let paramsSummary = null;
    const rawParams = raw.params_summary ?? raw.paramsSummary ?? raw.params ?? null;
    if (rawParams !== null && rawParams !== undefined) {
      if (typeof rawParams !== 'object' || Array.isArray(rawParams)) {
        fail('INVALID_ARGUMENT', `execution item ${index}: params_summary must be an object`);
      }
      const paramsResult = sanitizeParams(rawParams);
      paramsSummary = paramsResult.value;
      redactions += paramsResult.redactions;
    }

    let error = null;
    if (raw.error !== undefined && raw.error !== null && raw.error !== '') {
      const errorText =
        typeof raw.error === 'string' ? raw.error : JSON.stringify(raw.error);
      const errorResult = sanitizeText(errorText, MAX_ERROR_LENGTH);
      error = errorResult.value;
      redactions += errorResult.redactions;
    }

    let id = null;
    if (raw.id !== undefined && raw.id !== null && raw.id !== '') {
      const idResult = sanitizeText(raw.id, 100);
      id = idResult.value;
      redactions += idResult.redactions;
    }

    return {
      id,
      type: normalizeType(raw.type, index),
      name,
      started_at: startedAt,
      finished_at: finishedAt,
      status: normalizeStatus(raw.status, index),
      error,
      params_summary: paramsSummary
    };
  });

  return { items, redactions };
}

export function summarizeExecutionItems(items) {
  const byType = Object.fromEntries(EXECUTION_TYPES.map((type) => [type, 0]));
  const byStatus = Object.fromEntries(EXECUTION_STATUSES.map((status) => [status, 0]));
  for (const item of items) {
    byType[item.type] += 1;
    byStatus[item.status] += 1;
  }
  return { total: items.length, by_type: byType, by_status: byStatus };
}

function mergeItems(previous, incoming) {
  const merged = [...previous];
  const indexByKey = new Map();
  const identity = (item) =>
    item.id
      ? `id:${item.id}`
      : `auto:${item.type}|${item.name}|${item.started_at ?? ''}|${item.finished_at ?? ''}`;
  merged.forEach((item, index) => {
    indexByKey.set(identity(item), index);
  });
  for (const item of incoming) {
    const key = identity(item);
    if (indexByKey.has(key)) {
      merged[indexByKey.get(key)] = item;
    } else {
      merged.push(item);
      indexByKey.set(key, merged.length - 1);
    }
  }
  return merged;
}

export function composeExecutionReport(input) {
  const {
    previous = null,
    items = [],
    now,
    claimedAt = null,
    finalize = false,
    maxItems = MAX_EXECUTION_ITEMS
  } = input;
  const nowIso = new Date(now).toISOString();
  const defaultStartedAt =
    previous?.created_at ??
    (claimedAt === null || claimedAt === undefined ? nowIso : new Date(claimedAt).toISOString());
  const normalized = normalizeExecutionItems(items, {
    defaultStartedAt,
    defaultFinishedAt: nowIso,
    maxItems
  });
  const previousItems = Array.isArray(previous?.items) ? previous.items : [];
  const mergedItems = mergeItems(previousItems, normalized.items);
  if (mergedItems.length > MAX_EXECUTION_ITEMS) {
    fail('EXECUTION_REPORT_TOO_LARGE', 'Execution report exceeds the item limit', {
      items: mergedItems.length,
      max: MAX_EXECUTION_ITEMS
    });
  }
  const summary = summarizeExecutionItems(mergedItems);
  const redactions = Number(previous?.redactions ?? 0) + normalized.redactions;
  const reported = mergedItems.length > 0;
  const report = {
    version: 1,
    created_at: previous?.created_at ?? nowIso,
    updated_at: nowIso,
    finalized_at: finalize ? nowIso : null,
    reported,
    source: reported ? 'worker' : 'none',
    items: mergedItems,
    summary,
    redactions
  };
  if (!reported) {
    report.note = 'Worker did not report execution items.';
  }
  const bytes = Buffer.byteLength(JSON.stringify(report), 'utf8');
  if (bytes > MAX_EXECUTION_REPORT_BYTES) {
    fail('EXECUTION_REPORT_TOO_LARGE', 'Execution report exceeds the size limit', {
      bytes,
      max: MAX_EXECUTION_REPORT_BYTES
    });
  }
  return report;
}

export function emptyExecutionReport(now = Date.now()) {
  const nowIso = new Date(now).toISOString();
  return {
    version: 1,
    created_at: nowIso,
    updated_at: nowIso,
    finalized_at: nowIso,
    reported: false,
    source: 'none',
    items: [],
    summary: summarizeExecutionItems([]),
    redactions: 0,
    note: 'Worker did not report execution items.'
  };
}
