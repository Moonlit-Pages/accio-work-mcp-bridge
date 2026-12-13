import { fail } from './errors.js';

const STABLE_APPROVALS = 3;
const REVIEW_WINDOW = 10;

function normalize(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase();
}

export function derivePatternKey(task) {
  const explicit = task?.metadata?.pattern_key ?? task?.metadata?.patternKey;
  if (typeof explicit === 'string' && explicit.trim() !== '') return explicit.trim();
  const raw = [
    task?.title ?? '',
    task?.workspace ?? '',
    task?.delivery?.kind ?? 'text'
  ].join('|');
  const key = raw
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
  return key || `task-${task?.id ?? 'unknown'}`;
}

export function deriveUserId(task, events = []) {
  const metadata = task?.metadata ?? {};
  for (const key of ['user_id', 'userId', 'user', 'owner']) {
    const value = metadata[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  const created = [...events].reverse().find((event) => event.type === 'created');
  const actor = created?.actor ?? task?.claimed_by ?? 'unknown';
  return String(actor).trim() || 'unknown';
}

function reviewTime(task) {
  const value = task?.review?.reviewed_at ?? task?.timestamps?.created_at ?? 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function issueKey(issue) {
  if (typeof issue === 'string') return normalize(issue);
  if (!issue || typeof issue !== 'object') return '';
  return normalize(issue.id ?? issue.requirement ?? issue.observed ?? issue.expected ?? '');
}

function repeatedIssueKeys(reviews) {
  const counts = new Map();
  for (const task of reviews) {
    if (task.review?.status !== 'rejected') continue;
    for (const issue of task.review.issues ?? []) {
      const key = issueKey(issue);
      if (!key) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .filter(([, count]) => count >= 2)
    .map(([key, count]) => ({ key, count }));
}

export function analyzePattern({ tasks, userId, patternKey }) {
  const filtered = (tasks ?? []).filter(
    (task) =>
      derivePatternKey(task) === patternKey &&
      (task._userId ?? deriveUserId(task)) === userId
  );
  const reviews = filtered
    .filter((task) => ['approved', 'rejected'].includes(task.review?.status))
    .sort((left, right) => reviewTime(right) - reviewTime(left));
  const recent = reviews.slice(0, REVIEW_WINDOW);
  const lastThree = reviews.slice(0, STABLE_APPROVALS);
  const blockers = [];

  if (reviews.length < STABLE_APPROVALS) {
    blockers.push({
      code: 'INSUFFICIENT_APPROVALS',
      message: `Need ${STABLE_APPROVALS} reviewed tasks with recent approvals; found ${reviews.length}.`,
      evidence: { reviews: reviews.length, required: STABLE_APPROVALS }
    });
  } else if (lastThree.some((task) => task.review.status !== 'approved')) {
    blockers.push({
      code: 'RECENT_REJECTION',
      message: `The latest ${STABLE_APPROVALS} reviews must all be approved.`,
      evidence: lastThree.map((task) => ({
        task_id: task.id,
        status: task.review.status,
        reviewed_at: task.review.reviewed_at
      }))
    });
  }

  const fallbackTasks = filtered.filter(
    (task) => task.fallback?.status && task.fallback.status !== 'none'
  );
  if (fallbackTasks.length > 0) {
    blockers.push({
      code: 'FALLBACK_USED',
      message: 'A task in this pattern used the OpenCode fallback; automation creation is blocked.',
      evidence: fallbackTasks.map((task) => ({
        task_id: task.id,
        fallback_status: task.fallback.status,
        fallback_id: task.fallback.id ?? null
      }))
    });
  }

  const openRemediation = recent
    .filter((task) => task.review.status === 'rejected' && (task.review.remediation?.length ?? 0) > 0)
    .filter(
      (task) =>
        !reviews.some(
          (other) =>
            other.review.status === 'approved' && reviewTime(other) > reviewTime(task)
        )
    );
  if (openRemediation.length > 0) {
    blockers.push({
      code: 'OPEN_REMEDIATION',
      message: 'A rejected review still has unclosed remediation.',
      evidence: openRemediation.map((task) => ({
        task_id: task.id,
        reviewed_at: task.review.reviewed_at,
        remediation: task.review.remediation
      }))
    });
  }

  const repeated = repeatedIssueKeys(recent);
  if (repeated.length > 0) {
    blockers.push({
      code: 'REPEATED_ERROR',
      message: 'The same delivery issue appeared in multiple rejected reviews.',
      evidence: repeated
    });
  }

  const unverifiedPublications = lastThree.filter(
    (task) =>
      task.review?.status === 'approved' &&
      (task.publish_required || task.phase === 'publish') &&
      task.verification?.status !== 'verified'
  );
  if (unverifiedPublications.length > 0) {
    blockers.push({
      code: 'PUBLICATION_NOT_VERIFIED',
      message:
        'Publish tasks must have independent publication verification before they can justify automation.',
      evidence: unverifiedPublications.map((task) => ({
        task_id: task.id,
        reviewed_at: task.review.reviewed_at,
        publication: task.publication ?? null,
        verification: task.verification ?? null
      }))
    });
  }

  const latest = reviews[0] ?? filtered[0] ?? null;
  const lastThreeEvidence = lastThree.map((task) => ({
    task_id: task.id,
    title: task.title,
    reviewed_at: task.review.reviewed_at,
    reviewer: task.review.reviewer,
    quality: task.review.quality ?? null,
    checklist: task.review.checklist ?? null
  }));

  return {
    user_id: userId,
    pattern_key: patternKey,
    eligible: blockers.length === 0,
    blockers,
    task_count: filtered.length,
    review_count: reviews.length,
    last_reviews: lastThreeEvidence,
    evidence: {
      rule: `last ${STABLE_APPROVALS} reviews approved; publish tasks independently verified; no fallback; no open remediation; no repeated errors`,
      last_reviews: lastThreeEvidence,
      latest_task_id: latest?.id ?? null,
      latest_skill:
        latest?.metadata?.required_skill ?? latest?.metadata?.skill ?? null,
      latest_plugin: latest?.metadata?.plugin ?? latest?.metadata?.plugin_id ?? null
    }
  };
}

export function collectPatternTasks(store, { userId, patternKey, limit = 200 } = {}) {
  const tasks = [];
  const listed = store.listTasks({ limit }).tasks;
  for (const brief of listed) {
    const task = store.getTask(brief.id);
    if (!task) continue;
    const events = store.getEvents(task.id, 20);
    tasks.push({ ...task, _userId: deriveUserId(task, events) });
  }
  if (userId && patternKey) {
    return tasks.filter(
      (task) => task._userId === userId && derivePatternKey(task) === patternKey
    );
  }
  return tasks;
}

export function discoverPatterns(store, { limit = 200 } = {}) {
  const tasks = collectPatternTasks(store, { limit });
  const groups = new Map();
  for (const task of tasks) {
    const userId = task._userId;
    const patternKey = derivePatternKey(task);
    const key = `${userId}\u0000${patternKey}`;
    if (!groups.has(key)) groups.set(key, { userId, patternKey, tasks: [] });
    groups.get(key).tasks.push(task);
  }
  return [...groups.values()]
    .map((group) => analyzePattern(group))
    .sort((left, right) => Number(right.eligible) - Number(left.eligible) || right.task_count - left.task_count);
}

export function requireUserId(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    fail('INVALID_ARGUMENT', 'user_id is required');
  }
  return value.trim();
}

export function requirePatternKey(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    fail('INVALID_ARGUMENT', 'pattern_key is required');
  }
  return value.trim();
}
