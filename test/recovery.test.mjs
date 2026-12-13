import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DEFAULT_LEASE_SECONDS } from '../src/config.js';
import { BridgeStore } from '../src/db.js';
import { BridgeClient } from '../src/client.js';

function tempStore(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `accio-bridge-${label}-`));
  const store = new BridgeStore(path.join(dir, 'bridge.db'));
  return { dir, store };
}

function cleanup({ dir, store }) {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

function createAndClaim(store, worker = 'accio-work') {
  const task = store.createTask({
    title: 'Recovery test task',
    instructions: 'Do the thing.'
  }).task;
  const claim = store.claimTask({ worker, task_id: task.id, lease_seconds: 60 });
  return { task, claim };
}

test('cancel refuses a live lease unless forced, and records the audit fields', () => {
  const fixture = tempStore('cancel-guard');
  const { store } = fixture;
  try {
    const { task } = createAndClaim(store);

    assert.throws(
      () =>
        store.cancelTask({
          task_id: task.id,
          reason: 'premature cancellation',
          actor: 'opencode'
        }),
      (error) =>
        error.code === 'WORKER_STILL_ACTIVE' &&
        error.details?.lease_remaining_seconds > 0 &&
        error.details?.claimed_by === 'accio-work'
    );

    const forced = store.cancelTask({
      task_id: task.id,
      reason: 'confirmed cancellation',
      actor: 'opencode',
      force: true
    });
    assert.equal(forced.changed, true);
    assert.equal(forced.forced, true);
    assert.equal(forced.task.status, 'cancelled');

    const cancelled = store
      .getEvents(task.id, 50)
      .find((event) => event.type === 'cancelled');
    assert.equal(cancelled.actor, 'opencode');
    assert.equal(cancelled.data.previous_status, 'claimed');
    assert.equal(cancelled.data.previous_worker, 'accio-work');
    assert.equal(cancelled.data.previous_attempts, 1);
    assert.equal(cancelled.data.forced, true);
    assert.equal(cancelled.data.lease_expired, false);
    assert.ok(cancelled.data.claim_token_fingerprint);
  } finally {
    cleanup(fixture);
  }
});

test('late results authenticate with the original claim token and are idempotent', () => {
  const fixture = tempStore('late-token');
  const { store } = fixture;
  try {
    const { task, claim } = createAndClaim(store);
    store.cancelTask({
      task_id: task.id,
      reason: 'orchestrator cancelled while worker was running',
      actor: 'opencode',
      force: true
    });

    const late = store.submitLateResult({
      task_id: task.id,
      claim_token: claim.claim_token,
      summary: 'Business completed before the cancellation was observed.',
      result: 'Product published and verified.',
      artifacts: [{ url: 'https://example.com/evidence' }]
    });
    assert.equal(late.late, true);
    assert.equal(late.idempotent, false);
    assert.equal(late.task.status, 'cancelled');
    assert.equal(late.task.late_result.summary, 'Business completed before the cancellation was observed.');
    assert.equal(late.task.late_result.submitted_by, 'accio-work');
    assert.equal(late.task.late_result.artifacts.length, 1);

    const event = store.getEvents(task.id, 50).find((entry) => entry.type === 'late_result');
    assert.equal(event.data.token_authenticated, true);
    assert.equal(event.data.late, true);

    const repeated = store.submitLateResult({
      task_id: task.id,
      claim_token: claim.claim_token,
      summary: 'Business completed before the cancellation was observed.',
      result: 'Product published and verified.',
      artifacts: [{ url: 'https://example.com/evidence' }]
    });
    assert.equal(repeated.idempotent, true);

    assert.throws(
      () =>
        store.submitLateResult({
          task_id: task.id,
          claim_token: claim.claim_token,
          summary: 'Different result'
        }),
      (error) => error.code === 'LATE_RESULT_ALREADY_RECORDED'
    );
  } finally {
    cleanup(fixture);
  }
});

test('late results reject a wrong token and allow audited manual reconciliation', () => {
  const fixture = tempStore('late-manual');
  const { store } = fixture;
  try {
    const first = createAndClaim(store);
    store.cancelTask({
      task_id: first.task.id,
      reason: 'cancelled',
      actor: 'opencode',
      force: true
    });
    assert.throws(
      () =>
        store.submitLateResult({
          task_id: first.task.id,
          claim_token: 'wrong-token',
          summary: 'Wrong token'
        }),
      (error) => error.code === 'INVALID_CLAIM_TOKEN'
    );

    assert.throws(
      () =>
        store.submitLateResult({
          task_id: first.task.id,
          summary: 'No auth'
        }),
      (error) => error.code === 'LATE_RESULT_AUTH_REQUIRED'
    );

    const manual = store.submitLateResult({
      task_id: first.task.id,
      summary: 'Manual reconciliation from external evidence.',
      result: 'External product readback confirms the change.',
      actor: 'opencode',
      reason: 'Business evidence recovered from the worker session.'
    });
    assert.equal(manual.task.status, 'cancelled');
    assert.equal(manual.task.late_result.submitted_by, 'opencode');
    assert.equal(manual.task.late_result.reason, 'Business evidence recovered from the worker session.');

    const event = store.getEvents(first.task.id, 50).find((entry) => entry.type === 'late_result');
    assert.equal(event.data.token_authenticated, false);
  } finally {
    cleanup(fixture);
  }
});

test('a worker cannot claim a second task while one is active', () => {
  const fixture = tempStore('worker-busy');
  const { store } = fixture;
  try {
    const first = store.createTask({ title: 'First', instructions: 'First.' }).task;
    const second = store.createTask({ title: 'Second', instructions: 'Second.' }).task;

    const claim = store.claimTask({ worker: 'accio-work', task_id: first.id });
    assert.throws(
      () => store.claimTask({ worker: 'accio-work', task_id: second.id }),
      (error) =>
        error.code === 'WORKER_BUSY' && error.details?.task_id === first.id
    );

    store.submitResult({
      task_id: first.id,
      claim_token: claim.claim_token,
      summary: 'First done.'
    });

    const next = store.claimTask({ worker: 'accio-work', task_id: second.id });
    assert.equal(next.task.id, second.id);
  } finally {
    cleanup(fixture);
  }
});

test('progress renews the lease to the 30-minute default and reports it', () => {
  const fixture = tempStore('progress-lease');
  const { store } = fixture;
  try {
    const { task, claim } = createAndClaim(store);
    const before = Date.now();
    const progress = store.reportProgress({
      task_id: task.id,
      claim_token: claim.claim_token,
      message: 'Still working'
    });
    assert.equal(progress.lease_seconds, DEFAULT_LEASE_SECONDS);
    assert.equal(progress.lease_seconds, 1800);
    const expiresAt = Date.parse(progress.lease_expires_at);
    assert.ok(expiresAt >= before + (DEFAULT_LEASE_SECONDS - 5) * 1000);

    const event = store.getEvents(task.id, 50).find((entry) => entry.type === 'progress');
    assert.equal(event.data.lease_seconds, DEFAULT_LEASE_SECONDS);
  } finally {
    cleanup(fixture);
  }
});

test('MCP late result tool records cancelled business evidence without reopening the task', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'accio-bridge-mcp-late-'));
  const client = new BridgeClient({
    dbPath: path.join(dir, 'bridge.db'),
    name: 'recovery-client',
    env: { ACCIO_BRIDGE_DISPATCH_MODE: 'off' }
  });
  try {
    await client.initialize();
    const submitted = await client.call('accio_submit_task', {
      title: 'MCP late result task',
      instructions: 'Do the thing.'
    });
    const taskId = submitted.payload.task.id;
    const claimed = await client.call('accio_claim_task', {
      worker: 'accio-work',
      task_id: taskId
    });
    const token = claimed.payload.claim_token;

    const blocked = await client.call('accio_cancel_task', {
      task_id: taskId,
      reason: 'premature'
    });
    assert.equal(blocked.isError, true);
    assert.equal(blocked.payload.error.code, 'WORKER_STILL_ACTIVE');

    const cancelled = await client.call('accio_cancel_task', {
      task_id: taskId,
      reason: 'confirmed',
      force: true
    });
    assert.equal(cancelled.payload.task.status, 'cancelled');

    const late = await client.call('accio_submit_late_result', {
      task_id: taskId,
      claim_token: token,
      summary: 'Business done',
      result: 'Evidence from the external system.'
    });
    assert.equal(late.isError, false);
    assert.equal(late.payload.late, true);
    assert.equal(late.payload.task.status, 'cancelled');
    assert.equal(late.payload.task.late_result.submitted_by, 'accio-work');

    const result = await client.call('accio_get_result', { task_id: taskId });
    assert.equal(result.payload.status, 'cancelled');
    assert.equal(result.payload.ready, true);
    assert.equal(result.payload.late, true);
    assert.equal(result.payload.late_result.summary, 'Business done');
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
