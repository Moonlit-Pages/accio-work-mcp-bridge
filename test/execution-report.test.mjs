import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { BridgeClient } from '../src/client.js';
import { BridgeStore } from '../src/db.js';

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `accio-execution-${label}-`));
}

async function withClient(label, fn) {
  const dir = tempDir(label);
  const client = new BridgeClient({
    dbPath: path.join(dir, 'bridge.db'),
    name: `execution-${label}`,
    env: { ACCIO_BRIDGE_DISPATCH_MODE: 'off' }
  });
  try {
    await client.initialize();
    await fn(client, { dir });
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function createTask(client, title = 'Execution report task') {
  const response = await client.call('accio_submit_task', {
    title,
    instructions: 'Use the approved skill and publish the result.',
    acceptance_criteria: 'Report every execution item.'
  });
  assert.equal(response.isError, false, JSON.stringify(response.payload));
  return response.payload.task;
}

async function claimTask(client, taskId) {
  const response = await client.call('accio_claim_task', {
    worker: 'accio-work',
    task_id: taskId
  });
  assert.equal(response.isError, false, JSON.stringify(response.payload));
  return response.payload.claim_token;
}

function item(overrides = {}) {
  return {
    type: 'tool',
    name: 'product_query_information',
    started_at: '2026-12-13T10:00:00.000Z',
    finished_at: '2026-12-13T10:00:05.000Z',
    status: 'success',
    ...overrides
  };
}

test('execution report is stored, finalized and returned by get_status', async () => {
  await withClient('happy', async (client) => {
    const task = await createTask(client);
    const token = await claimTask(client, task.id);

    const reported = await client.call('accio_report_execution', {
      task_id: task.id,
      claim_token: token,
      items: [
        item({
          type: 'skill',
          name: 'JACC国际站商品诊断优化',
          params_summary: { product_id: '1600208293494', mode: 'premium' }
        }),
        item({ type: 'tool', name: 'product_submit_draft' })
      ]
    });
    assert.equal(reported.isError, false, JSON.stringify(reported.payload));
    assert.equal(reported.payload.accepted, 2);
    assert.equal(reported.payload.total_items, 2);

    const submitted = await client.call('accio_submit_result', {
      task_id: task.id,
      claim_token: token,
      summary: 'Draft published and read back.',
      result: 'productDescType=5, isAiEdit=true.',
      execution_report: {
        items: [
          item({ type: 'plugin', name: 'alibaba-com-seller-assistant' }),
          item({ type: 'mcp', name: 'accio-work-bridge' }),
          item({ type: 'cli', name: 'node scripts/extract-video-frames.mjs' }),
          item({ type: 'other', name: 'manual-review', status: 'skipped' })
        ]
      }
    });
    assert.equal(submitted.isError, false, JSON.stringify(submitted.payload));
    assert.equal(submitted.payload.status, 'submitted');
    assert.equal(submitted.payload.execution_report.reported, true);
    assert.equal(submitted.payload.execution_report.summary.total, 6);
    assert.equal(submitted.payload.execution_report.finalized_at !== null, true);

    const status = await client.call('accio_get_status', { task_id: task.id });
    const report = status.payload.task.execution_report;
    assert.ok(report);
    assert.equal(report.reported, true);
    assert.equal(report.items.length, 6);
    assert.deepEqual(
      report.items.map((entry) => entry.type),
      ['skill', 'tool', 'plugin', 'mcp', 'cli', 'other']
    );
    for (const entry of report.items) {
      assert.ok(entry.name);
      assert.ok(entry.started_at);
      assert.ok(entry.finished_at);
      assert.ok(['success', 'failed', 'skipped', 'unknown'].includes(entry.status));
    }
    assert.equal(report.summary.by_type.tool, 1);
    assert.equal(report.summary.by_type.skill, 1);
    assert.equal(report.summary.by_status.success, 5);
    assert.equal(report.summary.by_status.skipped, 1);

    const result = await client.call('accio_get_result', { task_id: task.id });
    assert.equal(result.payload.task.execution_report.items.length, 6);

    const queue = await client.call('accio_get_status', {});
    assert.ok(queue.payload.queue.execution_reports.reported >= 1);
    assert.ok(queue.payload.queue.execution_reports.items >= 6);
    assert.ok(queue.payload.queue.execution_reports.by_type.tool >= 1);
    assert.ok(queue.payload.queue.execution_reports.by_type.skill >= 1);

    const listed = await client.call('accio_list_tasks', {});
    const listedTask = listed.payload.tasks.find((entry) => entry.id === task.id);
    assert.equal(listedTask.execution_reported, true);
  });
});

test('sensitive parameters, errors and names are redacted', async () => {
  await withClient('redaction', async (client) => {
    const task = await createTask(client, 'Secret redaction task');
    const token = await claimTask(client, task.id);

    const submitted = await client.call('accio_submit_result', {
      task_id: task.id,
      claim_token: token,
      summary: 'Reported with secrets to test redaction.',
      executions: [
        {
          type: 'tool',
          name: 'product_submit_draft token=supersecret',
          started_at: '2026-12-13T10:00:00.000Z',
          finished_at: '2026-12-13T10:00:01.000Z',
          status: 'failed',
          error:
            'request failed: Authorization: Bearer abcdefghijklmnop cookie=sessionid password=hunter2',
          params_summary: {
            product_id: '1600208293494',
            access_token: 'abc123secret',
            apiKey: 'key-123456',
            nested: { password: 'hunter2', cookie: 'sid=xyz', note: 'token=abc123 and cookie=def456' },
            authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature'
          }
        }
      ]
    });
    assert.equal(submitted.isError, false, JSON.stringify(submitted.payload));

    const status = await client.call('accio_get_status', { task_id: task.id });
    const serialized = JSON.stringify(status.payload.task.execution_report);
    assert.equal(serialized.includes('$1'), false);
    for (const secret of [
      'supersecret',
      'abc123secret',
      'key-123456',
      'hunter2',
      'sid=xyz',
      'eyJhbGciOiJIUzI1NiJ9'
    ]) {
      assert.equal(serialized.includes(secret), false, `leaked ${secret}`);
    }
    assert.ok(serialized.includes('[REDACTED]'));
    assert.ok(status.payload.task.execution_report.redactions >= 5);
    assert.equal(
      status.payload.task.execution_report.items[0].params_summary.product_id,
      '1600208293494'
    );
  });
});

test('execution items are validated and deduplicated by id', async () => {
  await withClient('validation', async (client) => {
    const task = await createTask(client, 'Execution validation task');
    const token = await claimTask(client, task.id);

    const first = await client.call('accio_report_execution', {
      task_id: task.id,
      claim_token: token,
      items: [item({ id: 'step-1', status: 'unknown', name: 'draft-readback' })]
    });
    assert.equal(first.isError, false, JSON.stringify(first.payload));

    const badType = await client.call('accio_report_execution', {
      task_id: task.id,
      claim_token: token,
      items: [item({ type: 'browser' })]
    });
    assert.equal(badType.isError, true);
    assert.equal(badType.payload.error.code, 'INVALID_ARGUMENT');

    const badStatus = await client.call('accio_report_execution', {
      task_id: task.id,
      claim_token: token,
      items: [item({ status: 'done' })]
    });
    assert.equal(badStatus.isError, true);
    assert.equal(badStatus.payload.error.code, 'INVALID_ARGUMENT');

    const badTime = await client.call('accio_report_execution', {
      task_id: task.id,
      claim_token: token,
      items: [item({ started_at: 'not-a-time' })]
    });
    assert.equal(badTime.isError, true);
    assert.equal(badTime.payload.error.code, 'INVALID_ARGUMENT');

    const reversed = await client.call('accio_report_execution', {
      task_id: task.id,
      claim_token: token,
      items: [
        item({ started_at: '2026-12-13T10:00:10.000Z', finished_at: '2026-12-13T10:00:00.000Z' })
      ]
    });
    assert.equal(reversed.isError, true);
    assert.equal(reversed.payload.error.code, 'INVALID_ARGUMENT');

    const tooMany = await client.call('accio_report_execution', {
      task_id: task.id,
      claim_token: token,
      items: Array.from({ length: 51 }, (_, index) => item({ name: `step-${index}` }))
    });
    assert.equal(tooMany.isError, true);
    assert.equal(tooMany.payload.error.code, 'EXECUTION_REPORT_TOO_LARGE');

    const submitted = await client.call('accio_submit_result', {
      task_id: task.id,
      claim_token: token,
      summary: 'Draft read back.',
      executions: [item({ id: 'step-1', status: 'success', name: 'draft-readback' })]
    });
    assert.equal(submitted.isError, false, JSON.stringify(submitted.payload));
    const report = submitted.payload.task.execution_report;
    assert.equal(report.items.length, 1);
    assert.equal(report.items[0].status, 'success');

    const emptyTask = await createTask(client, 'Empty execution report task');
    const emptyToken = await claimTask(client, emptyTask.id);
    const missingItems = await client.call('accio_submit_result', {
      task_id: emptyTask.id,
      claim_token: emptyToken,
      summary: 'No report.',
      execution_report: { items: [] }
    });
    assert.equal(missingItems.isError, false, JSON.stringify(missingItems.payload));
    assert.equal(missingItems.payload.execution_report.reported, false);
    assert.equal(missingItems.payload.execution_report.summary.total, 0);
  });
});

test('old tasks without execution data remain readable and count as missing', () => {
  const dir = tempDir('legacy');
  const dbPath = path.join(dir, 'bridge.db');
  const store = new BridgeStore(dbPath);
  let taskId;
  try {
    const created = store.createTask({
      title: 'Legacy task',
      instructions: 'Old task without an execution report.'
    });
    taskId = created.task.id;
    const claim = store.claimTask({ worker: 'accio-work', task_id: taskId });
    store.submitResult({
      task_id: taskId,
      claim_token: claim.claim_token,
      summary: 'Legacy submission.'
    });
    store.close();

    const raw = new DatabaseSync(dbPath);
    raw.exec('PRAGMA user_version = 5;');
    raw.exec('ALTER TABLE tasks DROP COLUMN execution_json;');
    raw.close();

    const migrated = new BridgeStore(dbPath);
    const version = migrated.db.prepare('PRAGMA user_version').get().user_version;
    assert.equal(version, 7);
    const columns = migrated.db
      .prepare('PRAGMA table_info(tasks)')
      .all()
      .map((column) => column.name);
    assert.ok(columns.includes('execution_json'));

    const task = migrated.getTask(taskId);
    assert.ok(task);
    assert.equal(task.execution_report, null);
    assert.equal(task.execution_reported, false);
    assert.equal(task.status, 'submitted');
    assert.equal(migrated.getTask(taskId).blocked, false);

    const summary = migrated.summary();
    assert.ok(summary.execution_reports.missing >= 1);
    assert.equal(summary.execution_reports.by_type.tool, 0);

    const brief = migrated.listTasks({}).tasks.find((entry) => entry.id === taskId);
    assert.equal(brief.execution_reported, false);
    migrated.close();

    const reopened = new BridgeStore(dbPath);
    assert.equal(reopened.getTask(taskId).status, 'submitted');
    reopened.close();
  } finally {
    try {
      store.close();
    } catch {
      // Already closed.
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missing item timestamps default to ISO claim and report times', async () => {
  await withClient('timestamps', async (client) => {
    const task = await createTask(client, 'Timestamp defaults task');
    const token = await claimTask(client, task.id);
    const submitted = await client.call('accio_submit_result', {
      task_id: task.id,
      claim_token: token,
      summary: 'Reported without timestamps.',
      execution_report: {
        items: [{ type: 'mcp', name: 'accio-work-bridge', status: 'success' }]
      }
    });
    assert.equal(submitted.isError, false, JSON.stringify(submitted.payload));
    const entry = submitted.payload.task.execution_report.items[0];
    assert.equal(typeof entry.started_at, 'string');
    assert.equal(typeof entry.finished_at, 'string');
    assert.ok(Number.isFinite(Date.parse(entry.started_at)));
    assert.ok(Number.isFinite(Date.parse(entry.finished_at)));
    assert.ok(Date.parse(entry.finished_at) >= Date.parse(entry.started_at));
  });
});

test('items reported during the run are not duplicated at submit without ids', async () => {
  await withClient('dedupe-auto', async (client) => {
    const task = await createTask(client, 'Automatic dedupe task');
    const token = await claimTask(client, task.id);
    const items = [
      item({ type: 'skill', name: 'JACC-ALIBABA-PRODUCT-OPTIMIZATION' }),
      item({ type: 'mcp', name: 'product_query_information' }),
      item({ type: 'mcp', name: 'optimize_product_detail' }),
      item({ type: 'mcp', name: 'product_generate_query_task_list' })
    ];

    const reported = await client.call('accio_report_execution', {
      task_id: task.id,
      claim_token: token,
      items
    });
    assert.equal(reported.isError, false, JSON.stringify(reported.payload));

    const submitted = await client.call('accio_submit_result', {
      task_id: task.id,
      claim_token: token,
      summary: 'Same items submitted again without ids.',
      executions: items
    });
    assert.equal(submitted.isError, false, JSON.stringify(submitted.payload));
    const report = submitted.payload.task.execution_report;
    assert.equal(report.summary.total, 4);
    assert.equal(report.items.length, 4);

    const sameNameDifferentTime = [
      item({
        type: 'mcp',
        name: 'product_query_information',
        started_at: '2026-12-13T11:00:00.000Z',
        finished_at: '2026-12-13T11:00:01.000Z'
      }),
      item({
        type: 'mcp',
        name: 'product_query_information',
        started_at: '2026-12-13T11:05:00.000Z',
        finished_at: '2026-12-13T11:05:01.000Z'
      })
    ];
    const secondTask = await createTask(client, 'Distinct calls task');
    const secondToken = await claimTask(client, secondTask.id);
    const secondSubmitted = await client.call('accio_submit_result', {
      task_id: secondTask.id,
      claim_token: secondToken,
      summary: 'Two distinct calls to the same tool.',
      executions: sameNameDifferentTime
    });
    assert.equal(secondSubmitted.isError, false, JSON.stringify(secondSubmitted.payload));
    assert.equal(secondSubmitted.payload.task.execution_report.items.length, 2);
  });
});

test('execution report survives review and is visible on approved tasks', async () => {
  await withClient('reviewed', async (client) => {
    const task = await createTask(client, 'Reviewed execution task');
    const token = await claimTask(client, task.id);
    const submitted = await client.call('accio_submit_result', {
      task_id: task.id,
      claim_token: token,
      summary: 'Done.',
      execution_report: {
        items: [item({ type: 'tool', name: 'product_submit_draft', status: 'success' })]
      }
    });
    assert.equal(submitted.isError, false, JSON.stringify(submitted.payload));

    const reviewed = await client.call('accio_review_task', {
      task_id: task.id,
      verdict: 'approved',
      reviewer: 'opencode',
      comment: 'Verified the execution report and artifact.'
    });
    assert.equal(reviewed.isError, false, JSON.stringify(reviewed.payload));
    assert.equal(reviewed.payload.task.execution_report.reported, true);
    assert.equal(reviewed.payload.task.execution_report.items.length, 1);
  });
});

test('terminal failure finalizes a report that was already reported', async () => {
  await withClient('failed-report', async (client) => {
    const task = await createTask(client, 'Failing execution task');
    const token = await claimTask(client, task.id);
    const reported = await client.call('accio_report_execution', {
      task_id: task.id,
      claim_token: token,
      items: [
        item({
          type: 'skill',
          name: 'JACC国际站商品诊断优化',
          status: 'failed',
          error: 'PUB_BIZCHECK_CAT_PUB_RESTRICT'
        })
      ]
    });
    assert.equal(reported.isError, false, JSON.stringify(reported.payload));

    const failed = await client.call('accio_report_error', {
      task_id: task.id,
      claim_token: token,
      error: 'Category is not enabled.',
      retryable: false
    });
    assert.equal(failed.isError, false, JSON.stringify(failed.payload));
    assert.equal(failed.payload.task.status, 'failed');
    assert.equal(failed.payload.task.execution_report.reported, true);
    assert.ok(failed.payload.task.execution_report.finalized_at);
    assert.equal(failed.payload.task.execution_report.items[0].status, 'failed');
  });
});
