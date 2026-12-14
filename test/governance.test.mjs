import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { BridgeClient } from '../src/client.js';

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `accio-governance-${label}-`));
}

async function withClient(label, fn) {
  const dir = tempDir(label);
  const accioHome = path.join(dir, 'accio-home');
  fs.mkdirSync(path.join(accioHome, 'acct-1', 'skills', 'demo-skill'), { recursive: true });
  fs.writeFileSync(
    path.join(accioHome, 'acct-1', 'skills', 'demo-skill', 'SKILL.md'),
    '---\nname: demo-skill\n---\n',
    'utf8'
  );
  fs.mkdirSync(path.join(accioHome, 'acct-1', 'plugins', 'installed', 'demo-plugin'), {
    recursive: true
  });
  fs.mkdirSync(path.join(accioHome, 'acct-1', 'agents', 'MID-1'), { recursive: true });
  fs.mkdirSync(path.join(accioHome, 'acct-1', 'conversations', 'dm'), { recursive: true });
  const conversationId = 'CID-demo';
  fs.writeFileSync(
    path.join(accioHome, 'acct-1', 'conversations', 'dm', `${conversationId}.message_1.jsonl`),
    [
      JSON.stringify({ role: 'user', text: 'hello', timestamp: '2026-12-14T00:00:00Z' }),
      JSON.stringify({
        role: 'assistant',
        status: 'finished',
        text: 'token=supersecret and cookie=abc',
        timestamp: '2026-12-14T00:00:01Z'
      })
    ].join('\n'),
    'utf8'
  );

  const client = new BridgeClient({
    dbPath: path.join(dir, 'bridge.db'),
    name: `governance-${label}`,
    env: {
      ACCIO_BRIDGE_DISPATCH_MODE: 'off',
      ACCIO_BRIDGE_ACCIO_HOME: accioHome
    }
  });
  try {
    await client.initialize();
    await fn(client, { dir, accioHome, conversationId });
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function createTask(client, args = {}) {
  const response = await client.call('accio_submit_task', {
    title: 'Governance task',
    instructions: 'Do the work.',
    acceptance_criteria: 'Evidence recorded.',
    ...args
  });
  assert.equal(response.isError, false, JSON.stringify(response.payload));
  return response.payload.task;
}

async function claim(client, taskId) {
  const response = await client.call('accio_claim_task', {
    worker: 'accio-work',
    task_id: taskId
  });
  assert.equal(response.isError, false, JSON.stringify(response.payload));
  return response.payload.claim_token;
}

function publication() {
  return {
    tool: 'product_submit_draft',
    result: 'success',
    readback: {
      readback_at: new Date().toISOString(),
      productDescType: 4,
      isAiEdit: false,
      status: 'modified'
    }
  };
}

test('external actions set provenance and can satisfy publish review', async () => {
  await withClient('external-action', async (client) => {
    const task = await createTask(client, {
      risk: 'publish',
      publish_required: true,
      metadata: { product_id: '1600208293494' }
    });
    const token = await claim(client, task.id);
    const submitted = await client.call('accio_submit_result', {
      task_id: task.id,
      claim_token: token,
      summary: 'Published externally.',
      publication: publication()
    });
    assert.equal(submitted.isError, false, JSON.stringify(submitted.payload));

    const external = await client.call('accio_record_external_action', {
      task_id: task.id,
      actor: 'opencode',
      channel: 'cli',
      tool: 'product_submit_draft',
      summary: 'OpenCode called the Accio CLI directly.',
      evidence: ['work/readback.json']
    });
    assert.equal(external.isError, false, JSON.stringify(external.payload));
    assert.equal(external.payload.task.execution_provenance, 'external_cli');
    assert.equal(external.payload.task.execution_channel, 'cli');
    assert.equal(external.payload.task.external_actions.length, 1);
    assert.equal(external.payload.task.external_actions[0].tool, 'product_submit_draft');

    const reviewed = await client.call('accio_review_task', {
      task_id: task.id,
      verdict: 'approved',
      reviewer: 'opencode',
      review_phase: 'post_publish',
      comment: 'External action and publication evidence recorded.'
    });
    assert.equal(reviewed.isError, false, JSON.stringify(reviewed.payload));
    assert.equal(reviewed.payload.task.status, 'approved');
  });
});

test('publish reviews reject a task with no execution provenance', async () => {
  await withClient('missing-provenance', async (client, { dir }) => {
    const task = await createTask(client, {
      risk: 'publish',
      publish_required: true,
      metadata: { product_id: '1600208293494' }
    });
    const token = await claim(client, task.id);
    const submitted = await client.call('accio_submit_result', {
      task_id: task.id,
      claim_token: token,
      summary: 'Published.',
      publication: publication()
    });
    assert.equal(submitted.isError, false, JSON.stringify(submitted.payload));

    const raw = new DatabaseSync(path.join(dir, 'bridge.db'));
    raw.prepare('UPDATE tasks SET execution_provenance = NULL WHERE id = ?').run(task.id);
    raw.close();

    const reviewed = await client.call('accio_review_task', {
      task_id: task.id,
      verdict: 'approved',
      reviewer: 'opencode',
      review_phase: 'post_publish',
      comment: 'No provenance.'
    });
    assert.equal(reviewed.isError, true);
    assert.equal(reviewed.payload.error.code, 'PROVENANCE_REQUIRED');
  });
});

test('evidence can be attached without changing task status', async () => {
  await withClient('evidence', async (client) => {
    const task = await createTask(client);
    const token = await claim(client, task.id);
    await client.call('accio_submit_result', {
      task_id: task.id,
      claim_token: token,
      summary: 'Done.'
    });

    const attached = await client.call('accio_attach_evidence', {
      task_id: task.id,
      actor: 'opencode',
      kind: 'screenshot',
      summary: 'Draft preview screenshots.',
      evidence: [
        { path: 'work/draft-01.png', description: 'Draft overview' },
        'https://example.test/draft-02.png'
      ]
    });
    assert.equal(attached.isError, false, JSON.stringify(attached.payload));
    assert.equal(attached.payload.attached, 2);
    assert.equal(attached.payload.task.status, 'submitted');
    assert.equal(attached.payload.task.evidence.length, 2);
    assert.equal(attached.payload.task.evidence[0].kind, 'screenshot');

    const empty = await client.call('accio_attach_evidence', {
      task_id: task.id,
      evidence: []
    });
    assert.equal(empty.isError, true);
    assert.equal(empty.payload.error.code, 'INVALID_ARGUMENT');
  });
});

test('publish reviews can require attached evidence', async () => {
  await withClient('evidence-gate', async (client) => {
    const task = await createTask(client, {
      risk: 'publish',
      publish_required: true,
      metadata: { product_id: '1600208293494', require_evidence: true }
    });
    const token = await claim(client, task.id);
    const submitted = await client.call('accio_submit_result', {
      task_id: task.id,
      claim_token: token,
      summary: 'Published.',
      publication: publication()
    });
    assert.equal(submitted.isError, false, JSON.stringify(submitted.payload));

    const blocked = await client.call('accio_review_task', {
      task_id: task.id,
      verdict: 'approved',
      reviewer: 'opencode',
      review_phase: 'post_publish',
      comment: 'No screenshots yet.'
    });
    assert.equal(blocked.isError, true);
    assert.equal(blocked.payload.error.code, 'EVIDENCE_REQUIRED');

    await client.call('accio_attach_evidence', {
      task_id: task.id,
      kind: 'screenshot',
      evidence: [{ path: 'work/publish-01.png' }]
    });
    const approved = await client.call('accio_review_task', {
      task_id: task.id,
      verdict: 'approved',
      reviewer: 'opencode',
      review_phase: 'post_publish',
      comment: 'Screenshot attached.'
    });
    assert.equal(approved.isError, false, JSON.stringify(approved.payload));
  });
});

test('checkpoint-blocked tasks are skipped by generic claims but can be claimed explicitly', async () => {
  await withClient('blocked-claim', async (client) => {
    const task = await createTask(client, {
      title: 'Blocked claim task',
      instructions: 'Wait for a gate.'
    });
    const token = await claim(client, task.id);
    await client.call('accio_report_checkpoint', {
      task_id: task.id,
      claim_token: token,
      checkpoint: 'pre_publish_gate',
      status: 'blocked',
      message: 'Blocked for evidence.'
    });
    const retry = await client.call('accio_report_error', {
      task_id: task.id,
      claim_token: token,
      error: 'Blocked for evidence.',
      retryable: true
    });
    assert.equal(retry.isError, false, JSON.stringify(retry.payload));

    const generic = await client.call('accio_claim_task', { worker: 'accio-work' });
    assert.equal(generic.isError, false);
    assert.equal(generic.payload.task, null);

    const explicit = await client.call('accio_claim_task', {
      worker: 'accio-work',
      task_id: task.id
    });
    assert.equal(explicit.isError, false, JSON.stringify(explicit.payload));
    assert.equal(explicit.payload.task.id, task.id);
  });
});

test('capability catalog is read-only and includes installed Accio skills', async () => {
  await withClient('capabilities', async (client) => {
    const response = await client.call('accio_capabilities', {});
    assert.equal(response.isError, false, JSON.stringify(response.payload));
    assert.equal(response.payload.bridge.tool_count, 28);
    assert.ok(response.payload.bridge.tools.some((tool) => tool.name === 'accio_attach_evidence'));
    assert.equal(response.payload.accio.detected, true);
    assert.ok(response.payload.accio.skills.some((skill) => skill.name === 'demo-skill'));
    assert.ok(response.payload.accio.plugins.some((plugin) => plugin.name === 'demo-plugin'));
  });
});

test('session reader is paginated and redacts secrets', async () => {
  await withClient('session', async (client, { conversationId }) => {
    const response = await client.call('accio_read_session', {
      conversation_id: conversationId,
      limit: 10
    });
    assert.equal(response.isError, false, JSON.stringify(response.payload));
    assert.equal(response.payload.messages.length, 2);
    assert.equal(response.payload.messages[0].role, 'user');
    assert.equal(response.payload.messages[1].status, 'finished');
    assert.ok(response.payload.messages[1].text.includes('[REDACTED]'));
    assert.equal(response.payload.messages[1].text.includes('supersecret'), false);
  });
});
