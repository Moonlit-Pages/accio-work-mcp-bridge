import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { fail } from './errors.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function resolveGovernanceDir(env = process.env) {
  const configured = env.ACCIO_BRIDGE_GOVERNANCE_DIR;
  if (configured && configured.trim()) return path.resolve(configured.trim());
  return path.join(PROJECT_ROOT, 'governance');
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function normalizeRegressionCheck(input) {
  if (typeof input === 'string' && input.trim() !== '') {
    return { command: input.trim(), expected: null, status: 'pending' };
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail(
      'INVALID_ARGUMENT',
      'regression_check must be a command string or an object with command/expected.'
    );
  }
  const command = input.command ?? input.check ?? input.test;
  if (!nonEmpty(command)) {
    fail('INVALID_ARGUMENT', 'regression_check.command is required');
  }
  return {
    command: String(command).trim(),
    expected: nonEmpty(input.expected) ? String(input.expected).trim() : null,
    status: 'pending'
  };
}

function readLessons(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

export function recordLesson({
  task,
  eventId,
  constraint,
  regressionCheck,
  actor = 'opencode',
  notes = null,
  env = process.env
}) {
  if (!task) fail('TASK_NOT_FOUND', 'Task does not exist');
  if (task.review?.status !== 'rejected') {
    fail(
      'GOVERNANCE_LESSON_NOT_ALLOWED',
      'A governance lesson can only be recorded after a rejected review.',
      { task_id: task.id, review_status: task.review?.status ?? 'none' }
    );
  }
  const issues = Array.isArray(task.review.issues) ? task.review.issues : [];
  const remediation = Array.isArray(task.review.remediation) ? task.review.remediation : [];
  if (issues.length === 0 || remediation.length === 0) {
    fail(
      'GOVERNANCE_LESSON_NOT_ALLOWED',
      'The rejected review must contain issues and executable remediation.',
      { task_id: task.id, issues: issues.length, remediation: remediation.length }
    );
  }
  if (!nonEmpty(constraint)) {
    fail('INVALID_ARGUMENT', 'constraint is required');
  }
  const check = normalizeRegressionCheck(regressionCheck);
  const eventKey = eventId ?? task.review.reviewed_at ?? task.id;
  const lessonId = `lesson_${createHash('sha256')
    .update(`${task.id}:${eventKey}`, 'utf8')
    .digest('hex')
    .slice(0, 16)}`;

  const dir = resolveGovernanceDir(env);
  fs.mkdirSync(dir, { recursive: true });
  const files = {
    lessons: path.join(dir, 'lessons.jsonl'),
    constraints: path.join(dir, 'CONSTRAINTS.md'),
    regression: path.join(dir, 'REGRESSION.md')
  };

  const existing = readLessons(files.lessons).find((lesson) => lesson.lesson_id === lessonId);
  if (existing) {
    return { lesson: existing, files, idempotent: true };
  }

  const createdAt = new Date().toISOString();
  const lesson = {
    schema_version: 1,
    lesson_id: lessonId,
    task_id: task.id,
    event_id: eventKey,
    created_at: createdAt,
    created_by: actor,
    source: task.review?.phase === 'failure' ? 'failure_review' : 'rejected_review',
    constraint: constraint.trim(),
    issues,
    remediation,
    evidence: Array.isArray(task.review.evidence) ? task.review.evidence : [],
    quality: task.review.quality ?? null,
    regression_check: {
      ...check,
      check_id: `check_${lessonId.slice('lesson_'.length)}`,
      created_at: createdAt
    },
    notes: notes ?? null,
    status: 'open'
  };

  fs.appendFileSync(files.lessons, JSON.stringify(lesson) + '\n', 'utf8');

  if (!fs.existsSync(files.constraints)) {
    fs.writeFileSync(
      files.constraints,
      '# Governance constraints\n\nEach entry links a constraint to the task and review event that produced it.\n\n',
      'utf8'
    );
  }
  if (!fs.readFileSync(files.constraints, 'utf8').includes(lessonId)) {
    fs.appendFileSync(
      files.constraints,
      `- [${lessonId}] ${lesson.constraint} (task=${task.id}, event=${eventKey})\n`,
      'utf8'
    );
  }

  if (!fs.existsSync(files.regression)) {
    fs.writeFileSync(
      files.regression,
      '# Regression checks\n\n| Lesson | Task | Command | Expected | Status |\n| --- | --- | --- | --- | --- |\n',
      'utf8'
    );
  }
  if (!fs.readFileSync(files.regression, 'utf8').includes(lessonId)) {
    const expected = lesson.regression_check.expected ?? 'passes';
    const command = lesson.regression_check.command.replaceAll('|', '\\|');
    fs.appendFileSync(
      files.regression,
      `| ${lessonId} | ${task.id} | \`${command}\` | ${expected.replaceAll('|', '\\|')} | pending |\n`,
      'utf8'
    );
  }

  return { lesson, files, idempotent: false };
}
