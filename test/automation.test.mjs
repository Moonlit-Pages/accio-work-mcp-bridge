import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { BridgeClient } from '../src/client.js';

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `accio-automation-${label}-`));
}

async function startAdapter({ failKinds = [] } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      let parsed = null;
      try { parsed = body ? JSON.parse(body) : null; } catch { parsed = null; }
      const kind = String(req.url ?? '').replace(/^\//, '');
      requests.push({ kind, body: parsed });
      if (failKinds.includes(kind)) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'FORCED_FAILURE', error: `forced ${kind} failure` }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, id: `ext-${kind}-${requests.length}` }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    requests,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

async function withClient(label, options, fn) {
  const dir = tempDir(label);
  const adapter = await startAdapter(options);
  const client = new BridgeClient({
    dbPath: path.join(dir, 'bridge.db'),
    name: `automation-${label}`,
    env: {
      ACCIO_BRIDGE_DISPATCH_MODE: 'off',
      ACCIO_BRIDGE_AUTOMATION_ADAPTER_URL: adapter.url
    }
  });
  try {
    await client.initialize();
    await fn(client, { dir, adapter });
  } finally {
    await client.close();
    await adapter.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function createApprovedTask(client, { userId, patternKey, title, skill, plugin }) {
  const task = await client.call('accio_submit_task', {
    title,
    instructions: `Deliver ${title} consistently.`,
    acceptance_criteria: 'Verified artifact.',
    delivery: { kind: 'text' },
    metadata: {
      user_id: userId,
      pattern_key: patternKey,
      ...(skill ? { required_skill: skill } : {}),
      ...(plugin ? { plugin } : {})
    }
  });
  assert.equal(task.isError, false, JSON.stringify(task.payload));
  const taskId = task.payload.task.id;
  const claim = await client.call('accio_claim_task', {
    worker: 'accio-work',
    task_id: taskId
  });
  assert.equal(claim.isError, false, JSON.stringify(claim.payload));
  const submitted = await client.call('accio_submit_result', {
    task_id: taskId,
    claim_token: claim.payload.claim_token,
    summary: `${title} delivered.`,
    result: 'Verified artifact.',
    artifacts: [{ path: `work/${patternKey}.md` }]
  });
  assert.equal(submitted.isError, false, JSON.stringify(submitted.payload));
  const review = await client.call('accio_review_task', {
    task_id: taskId,
    verdict: 'approved',
    reviewer: 'opencode',
    comment: 'Accepted.',
    checklist: { verified: true },
    quality: { score: 0.98, delivery_ok: true }
  });
  assert.equal(review.isError, false, JSON.stringify(review.payload));
  return taskId;
}

async function createRejectedFallbackTask(client, { userId, patternKey }) {
  const task = await client.call('accio_submit_task', {
    title: 'Rejected fallback task',
    instructions: 'Deliver the artifact.',
    acceptance_criteria: 'Verified artifact.',
    delivery: { kind: 'text' },
    metadata: { user_id: userId, pattern_key: patternKey }
  });
  const taskId = task.payload.task.id;
  const claim = await client.call('accio_claim_task', {
    worker: 'accio-work',
    task_id: taskId
  });
  await client.call('accio_submit_result', {
    task_id: taskId,
    claim_token: claim.payload.claim_token,
    summary: 'Bad delivery.',
    artifacts: [{ path: 'work/bad.md' }]
  });
  const rejected = await client.call('accio_review_task', {
    task_id: taskId,
    verdict: 'rejected',
    reviewer: 'opencode',
    comment: 'Bad delivery.',
    issues: [{ id: 'issue-1', severity: 'high', observed: 'bad', expected: 'good' }],
    evidence: ['work/bad.md'],
    remediation: [{ action: 'Use the approved skill.', kind: 'skill' }]
  });
  assert.equal(rejected.isError, false, JSON.stringify(rejected.payload));
  const fallback = await client.call('accio_request_fallback', {
    task_id: taskId,
    reason: 'Accio cannot complete after remediation.',
    attempted_remediations: [{ action: 'Retried', result: 'Still bad.' }],
    evidence: ['work/bad.md']
  });
  assert.equal(fallback.isError, false, JSON.stringify(fallback.payload));
  return taskId;
}

test('automation creation is blocked until the last three reviews are approved', async () => {
  await withClient('not-eligible', {}, async (client, { adapter }) => {
    await createApprovedTask(client, {
      userId: 'user-a',
      patternKey: 'listing-check',
      title: 'Listing check 1'
    });
    await createApprovedTask(client, {
      userId: 'user-a',
      patternKey: 'listing-check',
      title: 'Listing check 2'
    });

    const created = await client.call('accio_create_recurring_automation', {
      user_id: 'user-a',
      pattern_key: 'listing-check',
      schedule: { kind: 'cron', expr: '0 9 * * *' }
    });
    assert.equal(created.isError, true);
    assert.equal(created.payload.error.code, 'AUTOMATION_NOT_ELIGIBLE');
    assert.ok(
      created.payload.error.details.blockers.some(
        (blocker) => blocker.code === 'INSUFFICIENT_APPROVALS'
      )
    );
    assert.equal(adapter.requests.length, 0);
    const list = await client.call('accio_list_automation_creations', {});
    assert.equal(list.payload.total, 0);
  });
});

test('eligible pattern creates scheduled task, heartbeat, skill and plugin with audit evidence', async () => {
  await withClient('eligible', {}, async (client, { adapter }) => {
    for (let index = 1; index <= 3; index += 1) {
      await createApprovedTask(client, {
        userId: 'user-a',
        patternKey: 'product-check',
        title: `Product check ${index}`,
        skill: 'JACC-product-diagnosis',
        plugin: 'alibaba-com-seller-assistant'
      });
    }

    const plan = await client.call('accio_automation_plan', {
      user_id: 'user-a',
      pattern_key: 'product-check',
      schedule: { kind: 'cron', expr: '0 9 * * *' }
    });
    assert.equal(plan.isError, false, JSON.stringify(plan.payload));
    assert.equal(plan.payload.eligible, true);
    assert.equal(plan.payload.last_reviews.length, 3);
    assert.equal(plan.payload.automation_plan.heartbeat.applicable, true);

    const created = await client.call('accio_create_recurring_automation', {
      user_id: 'user-a',
      pattern_key: 'product-check',
      schedule: { kind: 'cron', expr: '0 9 * * *' },
      heartbeat: 'auto',
      agent_id: 'MID-test-agent'
    });
    assert.equal(created.isError, false, JSON.stringify(created.payload));
    assert.equal(created.payload.created, true);
    assert.equal(created.payload.record.status, 'created');
    assert.equal(created.payload.record.items.length, 4);
    assert.deepEqual(
      adapter.requests.map((request) => request.kind),
      ['scheduled-task', 'heartbeat', 'skill', 'plugin']
    );
    assert.equal(created.payload.record.items.every((item) => item.status === 'created'), true);
    assert.ok(created.payload.record.evidence.last_reviews.length === 3);

    const list = await client.call('accio_list_automation_creations', {
      user_id: 'user-a',
      pattern_key: 'product-check'
    });
    assert.equal(list.payload.total, 1);
    assert.equal(list.payload.creations[0].status, 'created');

    const events = await client.call('accio_get_status', {
      task_id: plan.payload.evidence.latest_task_id,
      include_events: true
    });
    assert.ok(events.payload.events.some((event) => event.type === 'automation_created'));
  });
});

test('heartbeat is skipped for one-off schedules', async () => {
  await withClient('one-off', {}, async (client, { adapter }) => {
    for (let index = 1; index <= 3; index += 1) {
      await createApprovedTask(client, {
        userId: 'user-b',
        patternKey: 'one-off-check',
        title: `One off check ${index}`
      });
    }
    const created = await client.call('accio_create_recurring_automation', {
      user_id: 'user-b',
      pattern_key: 'one-off-check',
      schedule: { kind: 'at', atMs: Date.now() + 60 * 60 * 1000 },
      hearbeat: 'auto'
    });
    assert.equal(created.isError, false, JSON.stringify(created.payload));
    assert.equal(created.payload.record.status, 'created');
    assert.deepEqual(adapter.requests.map((request) => request.kind), ['scheduled-task']);
    const heartbeat = created.payload.record.items.find((item) => item.kind === 'heartbeat');
    assert.equal(heartbeat.status, 'skipped');
    assert.equal(heartbeat.reason, 'schedule_not_recurring');
    const skill = created.payload.record.items.find((item) => item.kind === 'skill');
    assert.equal(skill.status, 'skipped');
  });
});

test('repeated creation is idempotent and does not call Accio again', async () => {
  await withClient('idempotent', {}, async (client, { adapter }) => {
    for (let index = 1; index <= 3; index += 1) {
      await createApprovedTask(client, {
        userId: 'user-c',
        patternKey: 'repeat-check',
        title: `Repeat check ${index}`
      });
    }
    const first = await client.call('accio_create_recurring_automation', {
      user_id: 'user-c',
      pattern_key: 'repeat-check',
      schedule: { kind: 'cron', expr: '0 8 * * *' }
    });
    assert.equal(first.isError, false, JSON.stringify(first.payload));
    const requestCount = adapter.requests.length;
    const second = await client.call('accio_create_recurring_automation', {
      user_id: 'user-c',
      pattern_key: 'repeat-check',
      schedule: { kind: 'cron', expr: '0 8 * * *' }
    });
    assert.equal(second.isError, false, JSON.stringify(second.payload));
    assert.equal(second.payload.created, false);
    assert.equal(second.payload.idempotent, true);
    assert.equal(second.payload.record.id, first.payload.record.id);
    assert.equal(adapter.requests.length, requestCount);
    const list = await client.call('accio_list_automation_creations', {});
    assert.equal(list.payload.total, 1);
  });
});

test('Accio creation failures are recorded and never reported as success', async () => {
  await withClient(
    'failure',
    { failKinds: ['scheduled-task', 'heartbeat', 'skill', 'plugin'] },
    async (client) => {
      for (let index = 1; index <= 3; index += 1) {
        await createApprovedTask(client, {
          userId: 'user-d',
          patternKey: 'failure-check',
          title: `Failure check ${index}`,
          skill: 'skill-x',
          plugin: 'plugin-x'
        });
      }
      const created = await client.call('accio_create_recurring_automation', {
        user_id: 'user-d',
        pattern_key: 'failure-check',
        schedule: { kind: 'cron', expr: '0 9 * * *' }
      });
      assert.equal(created.isError, true);
      assert.equal(created.payload.error.code, 'AUTOMATION_CREATION_FAILED');
      assert.equal(created.payload.error.details.record.status, 'failed');
      assert.equal(
        created.payload.error.details.record.items.every((item) => item.status === 'failed'),
        true
      );
      assert.ok(created.payload.error.details.errors.length >= 1);

      const list = await client.call('accio_list_automation_creations', {
        user_id: 'user-d',
        pattern_key: 'failure-check'
      });
      assert.equal(list.payload.total, 1);
      assert.equal(list.payload.creations[0].status, 'failed');
      assert.ok(list.payload.creations[0].error);

      const repeated = await client.call('accio_create_recurring_automation', {
        user_id: 'user-d',
        pattern_key: 'failure-check'
      });
      assert.equal(repeated.isError, true);
      assert.equal(repeated.payload.error.code, 'AUTOMATION_CREATION_EXISTS_FAILED');
      assert.equal(repeated.payload.error.details.record.status, 'failed');
    }
  );
});

async function createRejectedTask(client, { userId, patternKey, title, issueId = 'issue-1' }) {
  const task = await client.call('accio_submit_task', {
    title,
    instructions: 'Deliver the artifact.',
    acceptance_criteria: 'Verified artifact.',
    delivery: { kind: 'text' },
    metadata: { user_id: userId, pattern_key: patternKey }
  });
  const taskId = task.payload.task.id;
  const claim = await client.call('accio_claim_task', {
    worker: 'accio-work',
    task_id: taskId
  });
  await client.call('accio_submit_result', {
    task_id: taskId,
    claim_token: claim.payload.claim_token,
    summary: 'Bad delivery.',
    artifacts: [{ path: 'work/bad.md' }]
  });
  const rejected = await client.call('accio_review_task', {
    task_id: taskId,
    verdict: 'rejected',
    reviewer: 'opencode',
    comment: 'Bad delivery.',
    issues: [{ id: issueId, severity: 'high', observed: 'bad', expected: 'good' }],
    evidence: ['work/bad.md'],
    remediation: [{ action: 'Use the approved skill.', kind: 'skill' }]
  });
  assert.equal(rejected.isError, false, JSON.stringify(rejected.payload));
  return taskId;
}

test('recent rejection, open remediation and repeated errors block automation', async () => {
  await withClient('gates', {}, async (client, { adapter }) => {
    await createRejectedTask(client, {
      userId: 'user-f',
      patternKey: 'repeated-error',
      title: 'Repeated bad 1',
      issueId: 'same-issue'
    });
    await createRejectedTask(client, {
      userId: 'user-f',
      patternKey: 'repeated-error',
      title: 'Repeated bad 2',
      issueId: 'same-issue'
    });
    for (let index = 1; index <= 3; index += 1) {
      await createApprovedTask(client, {
        userId: 'user-f',
        patternKey: 'repeated-error',
        title: `Repeated recovery ${index}`
      });
    }
    const repeated = await client.call('accio_automation_plan', {
      user_id: 'user-f',
      pattern_key: 'repeated-error'
    });
    assert.equal(repeated.payload.eligible, false);
    assert.ok(
      repeated.payload.blockers.some((blocker) => blocker.code === 'REPEATED_ERROR')
    );

    for (let index = 1; index <= 3; index += 1) {
      await createApprovedTask(client, {
        userId: 'user-f',
        patternKey: 'open-remediation',
        title: `Open remediation good ${index}`
      });
    }
    await createRejectedTask(client, {
      userId: 'user-f',
      patternKey: 'open-remediation',
      title: 'Open remediation latest',
      issueId: 'latest-issue'
    });
    const open = await client.call('accio_automation_plan', {
      user_id: 'user-f',
      pattern_key: 'open-remediation'
    });
    assert.equal(open.payload.eligible, false);
    assert.ok(
      open.payload.blockers.some((blocker) => blocker.code === 'RECENT_REJECTION')
    );
    assert.ok(
      open.payload.blockers.some((blocker) => blocker.code === 'OPEN_REMEDIATION')
    );

    const created = await client.call('accio_create_recurring_automation', {
      user_id: 'user-f',
      pattern_key: 'repeated-error'
    });
    assert.equal(created.isError, true);
    assert.equal(created.payload.error.code, 'AUTOMATION_NOT_ELIGIBLE');
    assert.equal(adapter.requests.length, 0);
  });
});

test('fallback usage blocks automation creation even after later approvals', async () => {
  await withClient('fallback-block', {}, async (client, { adapter }) => {
    await createRejectedFallbackTask(client, {
      userId: 'user-e',
      patternKey: 'fallback-check'
    });
    for (let index = 1; index <= 3; index += 1) {
      await createApprovedTask(client, {
        userId: 'user-e',
        patternKey: 'fallback-check',
        title: `Fallback recovery ${index}`
      });
    }
    const plan = await client.call('accio_automation_plan', {
      user_id: 'user-e',
      pattern_key: 'fallback-check'
    });
    assert.equal(plan.payload.eligible, false);
    assert.ok(
      plan.payload.blockers.some((blocker) => blocker.code === 'FALLBACK_USED')
    );
    const created = await client.call('accio_create_recurring_automation', {
      user_id: 'user-e',
      pattern_key: 'fallback-check'
    });
    assert.equal(created.isError, true);
    assert.equal(created.payload.error.code, 'AUTOMATION_NOT_ELIGIBLE');
    assert.equal(adapter.requests.length, 0);
    const list = await client.call('accio_list_automation_creations', {});
    assert.equal(list.payload.total, 0);
  });
});
