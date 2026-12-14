import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { BridgeStore } from '../src/db.js';
import { BridgeClient } from '../src/client.js';

function tempDb(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `accio-bridge-${label}-`));
  return { dir, dbPath: path.join(dir, 'bridge.db') };
}

test('store lifecycle: submit -> claim -> progress -> result -> review', () => {
  const { dir, dbPath } = tempDb('lifecycle');
  const store = new BridgeStore(dbPath);
  try {
    const created = store.createTask({
      title: 'Write hello.txt',
      instructions: 'Create hello.txt with the word hello.',
      acceptance_criteria: 'File exists and contains hello.',
      priority: 60
    });
    assert.equal(created.created, true);
    assert.equal(created.task.status, 'pending');

    const claim = store.claimTask({ worker: 'accio-work', lease_seconds: 60 });
    assert.ok(claim.task);
    assert.equal(claim.task.status, 'claimed');
    assert.ok(claim.claim_token.length > 20);

    const progress = store.reportProgress({
      task_id: claim.task.id,
      claim_token: claim.claim_token,
      message: 'Writing file',
      percent: 40
    });
    assert.equal(progress.percent, 40);

    const submitted = store.submitResult({
      task_id: claim.task.id,
      claim_token: claim.claim_token,
      summary: 'Created hello.txt',
      result: 'Created hello.txt with content `hello` and verified with Get-Content.',
      artifacts: [{ path: path.join(dir, 'hello.txt') }]
    });
    assert.equal(submitted.task.status, 'submitted');
    assert.equal(submitted.task.review.status, 'pending');

    const reviewed = store.reviewTask({
      task_id: claim.task.id,
      verdict: 'approved',
      reviewer: 'opencode',
      comment: 'File content matches acceptance criteria.',
      checklist: { file_exists: true, content_ok: true }
    });
    assert.equal(reviewed.task.status, 'approved');
    assert.equal(reviewed.task.review.reviewer, 'opencode');

    const events = store.getEvents(claim.task.id, 50).map((event) => event.type);
    assert.deepEqual(events, ['created', 'claimed', 'progress', 'submitted', 'approved']);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('claim is exclusive and expired leases are reclaimed', () => {
  const { dir, dbPath } = tempDb('claim');
  const first = new BridgeStore(dbPath);
  const second = new BridgeStore(dbPath);
  try {
    const task = first.createTask({
      title: 'Only once',
      instructions: 'Do the thing.'
    }).task;

    const claimed = first.claimTask({ worker: 'worker-a', task_id: task.id });
    assert.ok(claimed.task);
    const blocked = second.claimTask({ worker: 'worker-b' });
    assert.equal(blocked.task, null);

    // Force the lease into the past, then let the other process reclaim it.
    first.db
      .prepare('UPDATE tasks SET lease_expires_at = ? WHERE id = ?')
      .run(Date.now() - 1000, task.id);

    const reclaimed = second.claimTask({ worker: 'worker-b' });
    assert.ok(reclaimed.task);
    assert.equal(reclaimed.task.id, task.id);
    assert.equal(reclaimed.task.claimed_by, 'worker-b');
    assert.equal(reclaimed.task.attempts, 2);
    assert.equal(reclaimed.reclaimed, 1);
  } finally {
    first.close();
    second.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('claim token, self-review and idempotency guards', () => {
  const { dir, dbPath } = tempDb('guards');
  const store = new BridgeStore(dbPath);
  try {
    const task = store.createTask({
      title: 'Guarded task',
      instructions: 'Do it.',
      idempotency_key: 'same-key'
    }).task;
    const duplicate = store.createTask({
      title: 'Duplicate',
      instructions: 'Should not create.',
      idempotency_key: 'same-key'
    });
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.task.id, task.id);

    const claim = store.claimTask({ worker: 'accio-work', task_id: task.id });

    assert.throws(
      () =>
        store.submitResult({
          task_id: task.id,
          claim_token: 'wrong-token',
          summary: 'Nope'
        }),
      (error) => error.code === 'INVALID_CLAIM_TOKEN'
    );

    store.submitResult({
      task_id: task.id,
      claim_token: claim.claim_token,
      summary: 'Done'
    });

    assert.throws(
      () =>
        store.submitResult({
          task_id: task.id,
          claim_token: claim.claim_token,
          summary: 'Done again'
        }),
      (error) => error.code === 'TASK_NOT_ACTIVE'
    );

    assert.throws(
      () =>
        store.reviewTask({
          task_id: task.id,
          verdict: 'approved',
          reviewer: 'accio-work'
        }),
      (error) => error.code === 'SELF_REVIEW_FORBIDDEN'
    );
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('retryable errors return a task to pending', () => {
  const { dir, dbPath } = tempDb('retry');
  const store = new BridgeStore(dbPath);
  try {
    const task = store.createTask({
      title: 'Flaky task',
      instructions: 'Try it.'
    }).task;
    const claim = store.claimTask({ worker: 'accio-work', task_id: task.id });
    const failed = store.reportError({
      task_id: task.id,
      claim_token: claim.claim_token,
      error: 'Network timeout',
      retryable: true
    });
    assert.equal(failed.task.status, 'pending');
    assert.equal(failed.task.error, 'Network timeout');

    const secondClaim = store.claimTask({ worker: 'accio-work' });
    assert.ok(secondClaim.task);
    assert.equal(secondClaim.task.attempts, 2);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('two MCP client processes share one queue end to end', async () => {
  const { dir, dbPath } = tempDb('mcp');

  const orchestrator = new BridgeClient({ dbPath, name: 'opencode' });
  const worker = new BridgeClient({ dbPath, name: 'accio-work' });

  try {
    const init = await orchestrator.initialize();
    assert.equal(init.serverInfo.name, 'accio-work-bridge');
    await worker.initialize();

    const tools = await orchestrator.listTools();
    const names = tools.tools.map((tool) => tool.name);
    for (const required of [
      'accio_submit_task',
      'accio_get_status',
      'accio_get_result',
      'accio_review_failure',
      'accio_record_publication_verification',
      'accio_report_checkpoint',
      'accio_cancel_task',
      'accio_claim_task',
      'accio_report_progress',
      'accio_report_execution',
      'accio_record_external_action',
      'accio_attach_evidence',
      'accio_capabilities',
      'accio_read_session',
      'accio_submit_result',
      'accio_submit_late_result',
      'accio_request_fallback',
      'accio_record_fallback_result',
      'accio_record_lesson',
      'accio_automation_plan',
      'accio_create_recurring_automation',
      'accio_list_automation_creations',
      'accio_report_error'
    ]) {
      assert.ok(names.includes(required), `missing tool ${required}`);
    }
    assert.equal(names.length, 28);
    assert.ok(names.includes('accio_resolve_expert'));
    assert.ok(names.includes('accio_route_task'));

    const health = await orchestrator.call('accio_health');
    assert.equal(health.isError, false);
    assert.equal(health.payload.status, 'ok');
    assert.equal(path.resolve(health.payload.db_path), path.resolve(dbPath));

    const submitted = await orchestrator.call('accio_submit_task', {
      title: 'Create demo artifact',
      instructions: 'Create artifact.txt containing "bridge-ok".',
      acceptance_criteria: 'artifact.txt exists and contains bridge-ok.',
      workspace: dir,
      priority: 70,
      metadata: { source: 'test' }
    });
    assert.equal(submitted.isError, false);
    const taskId = submitted.payload.task_id;
    assert.ok(taskId);

    const workerHealth = await worker.call('accio_health');
    assert.equal(workerHealth.payload.db_path, health.payload.db_path);

    const claim = await worker.call('accio_claim_task', { worker: 'accio-work', lease_seconds: 120 });
    assert.equal(claim.isError, false);
    assert.equal(claim.payload.task.id, taskId);
    const claimToken = claim.payload.claim_token;
    assert.ok(claimToken);

    const progress = await worker.call('accio_report_progress', {
      task_id: taskId,
      claim_token: claimToken,
      message: 'Halfway',
      percent: 50
    });
    assert.equal(progress.payload.percent, 50);

    const status = await orchestrator.call('accio_get_status', { task_id: taskId });
    assert.equal(status.payload.task.status, 'running');
    assert.equal(status.payload.task.progress.percent, 50);

    fs.writeFileSync(path.join(dir, 'artifact.txt'), 'bridge-ok\n', 'utf8');

    const result = await worker.call('accio_submit_result', {
      task_id: taskId,
      claim_token: claimToken,
      summary: 'Created artifact.txt',
      result: 'Created artifact.txt and verified its content.',
      artifacts: [{ name: 'artifact.txt', path: path.join(dir, 'artifact.txt') }]
    });
    assert.equal(result.isError, false);
    assert.equal(result.payload.status, 'submitted');

    const fetched = await orchestrator.call('accio_get_result', {
      task_id: taskId,
      wait_seconds: 2,
      include_events: true
    });
    assert.equal(fetched.payload.ready, true);
    assert.equal(fetched.payload.result_summary, 'Created artifact.txt');

    const reviewed = await orchestrator.call('accio_review_task', {
      task_id: taskId,
      verdict: 'approved',
      reviewer: 'opencode',
      comment: 'Artifact exists; content matches acceptance criteria.',
      checklist: { exists: true, content: true }
    });
    assert.equal(reviewed.isError, false);
    assert.equal(reviewed.payload.task.status, 'approved');

    const finalStatus = await orchestrator.call('accio_get_status', { task_id: taskId });
    assert.equal(finalStatus.payload.task.review.status, 'approved');

    const summary = await worker.call('accio_get_status');
    assert.equal(summary.payload.queue.counts.approved, 1);

    const filtered = await orchestrator.call('accio_get_status', { status: 'approved' });
    assert.equal(filtered.payload.tasks.total, 1);
    assert.equal(filtered.payload.tasks.tasks[0].id, taskId);
  } finally {
    await orchestrator.close();
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
