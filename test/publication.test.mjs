import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { BridgeClient } from '../src/client.js';

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `accio-publication-${label}-`));
}

async function withClient(label, fn) {
  const dir = tempDir(label);
  const client = new BridgeClient({
    dbPath: path.join(dir, 'bridge.db'),
    name: `publication-${label}`,
    env: {
      ACCIO_BRIDGE_DISPATCH_MODE: 'off',
      ACCIO_BRIDGE_GOVERNANCE_DIR: path.join(dir, 'governance')
    }
  });
  try {
    await client.initialize();
    await fn(client, { dir });
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function createTask(client, args) {
  const response = await client.call('accio_submit_task', args);
  assert.equal(response.isError, false, JSON.stringify(response.payload));
  return response.payload.task;
}

async function claimTask(client, taskId, worker = 'accio-work') {
  const response = await client.call('accio_claim_task', { worker, task_id: taskId });
  assert.equal(response.isError, false, JSON.stringify(response.payload));
  return response.payload.claim_token;
}

async function submitResult(client, taskId, claimToken, args = {}) {
  return client.call('accio_submit_result', {
    task_id: taskId,
    claim_token: claimToken,
    summary: 'Delivery complete.',
    result: 'Evidence recorded.',
    ...args
  });
}

async function review(client, taskId, args = {}) {
  return client.call('accio_review_task', {
    task_id: taskId,
    verdict: 'approved',
    reviewer: 'opencode',
    comment: 'Accepted after independent verification.',
    ...args
  });
}

function publication(overrides = {}) {
  return {
    tool: 'product_submit_draft',
    result: 'success',
    readback: {
      readback_at: new Date().toISOString(),
      productDescType: 5,
      isAiEdit: true,
      status: 'published'
    },
    ...overrides
  };
}

async function approvedDraft(client, { userId, patternKey, productId } = {}) {
  const task = await createTask(client, {
    title: 'Generate product draft',
    instructions: 'Generate a draft only; do not publish.',
    acceptance_criteria: 'Draft modules are complete and read back.',
    phase: 'draft',
    risk: 'write',
    metadata: {
      ...(userId ? { user_id: userId } : {}),
      ...(patternKey ? { pattern_key: patternKey } : {}),
      ...(productId ? { product_id: productId } : {})
    }
  });
  const token = await claimTask(client, task.id);
  const submitted = await submitResult(client, task.id, token);
  assert.equal(submitted.isError, false, JSON.stringify(submitted.payload));
  const reviewed = await review(client, task.id, {
    review_phase: 'draft',
    checklist: { draft_complete: true }
  });
  assert.equal(reviewed.isError, false, JSON.stringify(reviewed.payload));
  assert.equal(reviewed.payload.task.status, 'approved');
  return task.id;
}

async function submittedPublishTask(client, { draftId, userId, patternKey, productId } = {}) {
  const task = await createTask(client, {
    title: 'Publish approved product draft',
    instructions: 'Publish only the approved draft, then read back the live product.',
    acceptance_criteria: 'Live readback confirms productDescType and isAiEdit.',
    phase: 'publish',
    approved_task_id: draftId,
    metadata: {
      ...(userId ? { user_id: userId } : {}),
      ...(patternKey ? { pattern_key: patternKey } : {}),
      product_id: productId ?? '1600208293494'
    }
  });
  const token = await claimTask(client, task.id);
  const submitted = await submitResult(client, task.id, token, {
    publication: publication()
  });
  assert.equal(submitted.isError, false, JSON.stringify(submitted.payload));
  return task.id;
}

test('publish tasks require an approved draft parent', async () => {
  await withClient('parent-gate', async (client) => {
    const draft = await createTask(client, {
      title: 'Draft pending approval',
      instructions: 'Draft.',
      phase: 'draft'
    });

    const notApproved = await client.call('accio_submit_task', {
      title: 'Publish too early',
      instructions: 'Publish.',
      phase: 'publish',
      approved_task_id: draft.id
    });
    assert.equal(notApproved.isError, true);
    assert.equal(notApproved.payload.error.code, 'PUBLISH_PARENT_NOT_APPROVED');
    assert.equal(notApproved.payload.error.details.status, 'pending');

    const missingParent = await client.call('accio_submit_task', {
      title: 'Publish without parent',
      instructions: 'Publish.',
      phase: 'publish'
    });
    assert.equal(missingParent.isError, true);
    assert.equal(missingParent.payload.error.code, 'INVALID_ARGUMENT');

    const single = await createTask(client, {
      title: 'Single task',
      instructions: 'Write text.'
    });
    const singleToken = await claimTask(client, single.id);
    await submitResult(client, single.id, singleToken);
    const singleApproved = await review(client, single.id);
    assert.equal(singleApproved.isError, false, JSON.stringify(singleApproved.payload));
    const wrongPhaseParent = await client.call('accio_submit_task', {
      title: 'Publish from a non-draft parent',
      instructions: 'Publish.',
      phase: 'publish',
      approved_task_id: single.id
    });
    assert.equal(wrongPhaseParent.isError, true);
    assert.equal(wrongPhaseParent.payload.error.code, 'PUBLISH_PARENT_NOT_APPROVED');
    assert.equal(wrongPhaseParent.payload.error.details.phase, 'single');

    const badDraft = await client.call('accio_submit_task', {
      title: 'Draft that publishes',
      instructions: 'Draft.',
      phase: 'draft',
      publish_required: true
    });
    assert.equal(badDraft.isError, true);
    assert.equal(badDraft.payload.error.code, 'INVALID_ARGUMENT');

    const readOnlyPublish = await client.call('accio_submit_task', {
      title: 'Read only publish',
      instructions: 'Read.',
      risk: 'read_only',
      publish_required: true
    });
    assert.equal(readOnlyPublish.isError, true);
    assert.equal(readOnlyPublish.payload.error.code, 'INVALID_ARGUMENT');
  });
});

test('draft phase cannot submit publication evidence and publish phase must provide it', async () => {
  await withClient('evidence', async (client) => {
    const draft = await createTask(client, {
      title: 'Draft with premature publish',
      instructions: 'Draft.',
      phase: 'draft',
      metadata: { product_id: '1600208293494' }
    });
    const token = await claimTask(client, draft.id);
    const premature = await submitResult(client, draft.id, token, {
      publication: publication()
    });
    assert.equal(premature.isError, true);
    assert.equal(premature.payload.error.code, 'PUBLICATION_NOT_ALLOWED_IN_DRAFT');

    const draftSubmitted = await submitResult(client, draft.id, token);
    assert.equal(draftSubmitted.isError, false, JSON.stringify(draftSubmitted.payload));

    const wrongPhase = await review(client, draft.id, { review_phase: 'post_publish' });
    assert.equal(wrongPhase.isError, true);
    assert.equal(wrongPhase.payload.error.code, 'INVALID_ARGUMENT');
    assert.deepEqual(wrongPhase.payload.error.details, {
      task_id: draft.id,
      phase: 'draft',
      review_phase: 'post_publish'
    });

    const draftApproved = await review(client, draft.id, { review_phase: 'draft' });
    assert.equal(draftApproved.isError, false, JSON.stringify(draftApproved.payload));

    const publish = await createTask(client, {
      title: 'Publish approved draft',
      instructions: 'Publish.',
      phase: 'publish',
      approved_task_id: draft.id,
      metadata: { product_id: '1600208293494' }
    });
    assert.equal(publish.phase, 'publish');
    assert.equal(publish.publish_required, true);
    assert.equal(publish.approved_task_id, draft.id);

    const publishToken = await claimTask(client, publish.id);

    const missing = await submitResult(client, publish.id, publishToken);
    assert.equal(missing.isError, true);
    assert.equal(missing.payload.error.code, 'PUBLICATION_EVIDENCE_REQUIRED');
    assert.equal(missing.payload.error.details.publish_required, true);

    const incomplete = await submitResult(client, publish.id, publishToken, {
      publication: { tool: 'product_submit_draft', result: 'success' }
    });
    assert.equal(incomplete.isError, true);
    assert.equal(incomplete.payload.error.code, 'PUBLICATION_EVIDENCE_REQUIRED');
    assert.ok(incomplete.payload.error.details.missing.includes('readback'));

    const noProductFields = await submitResult(client, publish.id, publishToken, {
      publication: {
        tool: 'product_submit_draft',
        result: 'success',
        readback: { readback_at: new Date().toISOString(), status: 'published' }
      }
    });
    assert.equal(noProductFields.isError, true);
    assert.equal(noProductFields.payload.error.code, 'PUBLICATION_EVIDENCE_REQUIRED');
    assert.ok(
      noProductFields.payload.error.details.missing.includes('readback.productDescType')
    );
    assert.ok(noProductFields.payload.error.details.missing.includes('readback.isAiEdit'));

    const noTimestamp = await submitResult(client, publish.id, publishToken, {
      publication: publication({ readback: { productDescType: 5, isAiEdit: true } })
    });
    assert.equal(noTimestamp.isError, true);
    assert.equal(noTimestamp.payload.error.code, 'PUBLICATION_EVIDENCE_REQUIRED');
    assert.ok(
      noTimestamp.payload.error.details.missing.includes('readback.readback_at')
    );

    const accepted = await submitResult(client, publish.id, publishToken, {
      publication: publication()
    });
    assert.equal(accepted.isError, false, JSON.stringify(accepted.payload));
    assert.equal(accepted.payload.task.status, 'submitted');
    assert.equal(accepted.payload.task.publication.result, 'success');

    const wrongPublishPhase = await review(client, publish.id, {
      review_phase: 'draft'
    });
    assert.equal(wrongPublishPhase.isError, true);
    assert.equal(wrongPublishPhase.payload.error.code, 'INVALID_ARGUMENT');

    const approved = await review(client, publish.id, { review_phase: 'post_publish' });
    assert.equal(approved.isError, false, JSON.stringify(approved.payload));
    assert.equal(approved.payload.task.status, 'approved');
    assert.equal(approved.payload.task.review.phase, 'post_publish');

    const abandoned = await createTask(client, {
      title: 'Publish attempt that was abandoned',
      instructions: 'Publish.',
      phase: 'publish',
      approved_task_id: draft.id,
      metadata: { product_id: '1600208293494' }
    });
    await claimTask(client, abandoned.id);
    const cancelled = await client.call('accio_cancel_task', {
      task_id: abandoned.id,
      force: true,
      reason: 'Publish was abandoned before the external action.'
    });
    assert.equal(cancelled.isError, false, JSON.stringify(cancelled.payload));
    const late = await client.call('accio_submit_late_result', {
      task_id: abandoned.id,
      summary: 'No publication happened; the product remains unchanged.',
      actor: 'opencode',
      reason: 'Post-cancel business evidence.'
    });
    assert.equal(late.isError, false, JSON.stringify(late.payload));
    assert.equal(late.payload.task.late_result.publication, null);
    assert.equal(late.payload.task.status, 'cancelled');
  });
});

test('publication verification records readback and rejection requires reconciliation', async () => {
  await withClient('verification', async (client) => {
    const draftId = await approvedDraft(client, { productId: '1600208293494' });
    const taskId = await submittedPublishTask(client, {
      draftId,
      productId: '1600208293494'
    });
    const approved = await review(client, taskId, { review_phase: 'post_publish' });
    assert.equal(approved.isError, false, JSON.stringify(approved.payload));

    const verified = await client.call('accio_record_publication_verification', {
      task_id: taskId,
      verdict: 'verified',
      reviewer: 'opencode',
      comment: 'Live product matches the published draft.',
      readback: {
        readback_at: new Date().toISOString(),
        productDescType: 5,
        isAiEdit: true,
        status: 'published'
      },
      evidence: ['https://www.alibaba.com/product-detail/1600208293494.html']
    });
    assert.equal(verified.isError, false, JSON.stringify(verified.payload));
    assert.equal(verified.payload.task.verification.status, 'verified');
    assert.equal(verified.payload.task.status, 'approved');
    assert.equal(verified.payload.task.reconciliation, null);

    const idempotent = await client.call('accio_record_publication_verification', {
      task_id: taskId,
      verdict: 'verified',
      reviewer: 'opencode',
      comment: 'Live product matches the published draft.',
      readback: verified.payload.task.verification.readback,
      evidence: ['https://www.alibaba.com/product-detail/1600208293494.html']
    });
    assert.equal(idempotent.isError, false);
    assert.equal(idempotent.payload.idempotent, true);

    const different = await client.call('accio_record_publication_verification', {
      task_id: taskId,
      verdict: 'rejected',
      reviewer: 'opencode',
      comment: 'Different verdict for the same publication.',
      readback: { readback_at: new Date().toISOString(), status: 'offline' }
    });
    assert.equal(different.isError, true);
    assert.equal(different.payload.error.code, 'VERIFICATION_ALREADY_RECORDED');

    const secondDraft = await approvedDraft(client, { productId: '1600208293494' });
    const secondTask = await submittedPublishTask(client, {
      draftId: secondDraft,
      productId: '1600208293494'
    });
    await review(client, secondTask, { review_phase: 'post_publish' });
    const rejected = await client.call('accio_record_publication_verification', {
      task_id: secondTask,
      verdict: 'rejected',
      reviewer: 'opencode',
      comment: 'Live product does not match the approved draft.',
      readback: {
        readback_at: new Date().toISOString(),
        productDescType: 1,
        isAiEdit: false,
        status: 'published'
      }
    });
    assert.equal(rejected.isError, false, JSON.stringify(rejected.payload));
    assert.equal(rejected.payload.task.verification.status, 'rejected');
    assert.equal(rejected.payload.task.status, 'approved');
    assert.equal(rejected.payload.reconciliation.required, true);
    assert.equal(rejected.payload.task.reconciliation.required, true);

    const blockedRetry = await client.call('accio_submit_task', {
      title: 'Retry the same product while reconciliation is open',
      instructions: 'Publish.',
      phase: 'publish',
      approved_task_id: secondDraft,
      metadata: { product_id: '1600208293494' }
    });
    assert.equal(blockedRetry.isError, true);
    assert.equal(blockedRetry.payload.error.code, 'RECONCILIATION_REQUIRED');
    assert.equal(blockedRetry.payload.error.details.product_id, '1600208293494');
    assert.equal(
      blockedRetry.payload.error.details.reconciliation_task_id,
      secondTask
    );

    const otherProduct = await client.call('accio_submit_task', {
      title: 'Publish a different product',
      instructions: 'Publish.',
      phase: 'publish',
      approved_task_id: secondDraft,
      metadata: { product_id: '1600208299999' }
    });
    assert.equal(otherProduct.isError, false, JSON.stringify(otherProduct.payload));

    const nonPublish = await createTask(client, {
      title: 'Text task',
      instructions: 'Write text.'
    });
    const noVerification = await client.call('accio_record_publication_verification', {
      task_id: nonPublish.id,
      verdict: 'verified',
      readback: { readback_at: new Date().toISOString() }
    });
    assert.equal(noVerification.isError, true);
    assert.equal(noVerification.payload.error.code, 'VERIFICATION_NOT_ALLOWED');
  });
});

test('blocked tasks are visible as pending work instead of normal queue entries', async () => {
  await withClient('blocked', async (client) => {
    const task = await createTask(client, {
      title: 'Blocked product publish',
      instructions: 'Publish after the completeness gate.',
      phase: 'draft'
    });
    const token = await claimTask(client, task.id);
    const reason =
      'Pre-publish completeness gate failed: productSellingPoint and detailImage were not returned.';

    const progress = await client.call('accio_report_progress', {
      task_id: task.id,
      claim_token: token,
      percent: 35,
      message: 'Optimize task finished; re-reading the draft.'
    });
    assert.equal(progress.isError, false, JSON.stringify(progress.payload));

    const blockedCheckpoint = await client.call('accio_report_checkpoint', {
      task_id: task.id,
      claim_token: token,
      checkpoint: 'pre_publish_gate',
      status: 'blocked',
      message: reason,
      evidence: ['work/draft-readback.json']
    });
    assert.equal(blockedCheckpoint.isError, false, JSON.stringify(blockedCheckpoint.payload));
    assert.equal(blockedCheckpoint.payload.blocked, true);

    const checkpointed = await client.call('accio_get_status', { task_id: task.id });
    assert.equal(checkpointed.payload.task.status, 'running');
    assert.equal(checkpointed.payload.task.blocked, true);
    assert.equal(checkpointed.payload.task.blocked_reason, reason);
    assert.equal(checkpointed.payload.task.checkpoint.name, 'pre_publish_gate');
    assert.equal(checkpointed.payload.task.checkpoint.status, 'blocked');

    const passed = await client.call('accio_report_checkpoint', {
      task_id: task.id,
      claim_token: token,
      checkpoint: 'pre_publish_gate',
      status: 'passed'
    });
    assert.equal(passed.isError, false);
    assert.equal(passed.payload.blocked, false);
    const unblocked = await client.call('accio_get_status', { task_id: task.id });
    assert.equal(unblocked.payload.task.blocked, false);

    const retry = await client.call('accio_report_error', {
      task_id: task.id,
      claim_token: token,
      error: reason,
      retryable: true
    });
    assert.equal(retry.isError, false, JSON.stringify(retry.payload));
    assert.equal(retry.payload.task.status, 'pending');

    const pending = await client.call('accio_get_status', { task_id: task.id });
    assert.equal(pending.payload.task.blocked, true);
    assert.equal(pending.payload.task.blocked_reason, reason);

    const summary = await client.call('accio_get_status', {});
    assert.ok(summary.payload.queue.blocked >= 1, JSON.stringify(summary.payload));
    const listed = await client.call('accio_list_tasks', { status: 'pending' });
    const listedTask = listed.payload.tasks.find((entry) => entry.id === task.id);
    assert.ok(listedTask);
    assert.equal(listedTask.blocked, true);
    assert.equal(listedTask.blocked_reason, reason);
  });
});

test('failed tasks can be reviewed and produce a governance lesson', async () => {
  await withClient('failure-review', async (client) => {
    const task = await createTask(client, {
      title: 'Product blocked by category restriction',
      instructions: 'Publish the product.',
      phase: 'draft'
    });
    const token = await claimTask(client, task.id);
    const failure = await client.call('accio_report_error', {
      task_id: task.id,
      claim_token: token,
      error: 'PUB_BIZCHECK_CAT_PUB_RESTRICT: category 100000157 is not enabled.',
      retryable: false
    });
    assert.equal(failure.isError, false, JSON.stringify(failure.payload));
    assert.equal(failure.payload.task.status, 'failed');
    assert.equal(failure.payload.task.blocked, false);

    const reviewed = await client.call('accio_review_failure', {
      task_id: task.id,
      reviewer: 'opencode',
      comment: 'The task failed before publishing; the category must be enabled first.',
      issues: [
        {
          id: 'issue-1',
          severity: 'high',
          requirement: 'Publish only after the store category is enabled.',
          observed: 'PUB_BIZCHECK_CAT_PUB_RESTRICT',
          expected: 'Category 100000157 enabled and publish succeeds.'
        }
      ],
      evidence: ['bridge://events/PUB_BIZCHECK_CAT_PUB_RESTRICT'],
      remediation: [
        {
          action: 'Enable category 100000157 in the seller console.',
          kind: 'manual',
          target: 'Alibaba seller console',
          acceptance: 'Category shows enabled before the next publish attempt.'
        }
      ]
    });
    assert.equal(reviewed.isError, false, JSON.stringify(reviewed.payload));
    assert.equal(reviewed.payload.task.status, 'failed');
    assert.equal(reviewed.payload.task.review.status, 'rejected');
    assert.equal(reviewed.payload.task.review.phase, 'failure');
    assert.equal(reviewed.payload.task.blocked_reason.includes('PUB_BIZCHECK'), true);

    const lesson = await client.call('accio_record_lesson', {
      task_id: task.id,
      constraint: 'Never publish a product when the platform category is not enabled.',
      regression_check: {
        command: 'npm test -- test/publication.test.mjs',
        expected: 'PUB_BIZCHECK_CAT_PUB_RESTRICT is reported as a blocked failure.'
      }
    });
    assert.equal(lesson.isError, false, JSON.stringify(lesson.payload));
    assert.equal(lesson.payload.lesson.source, 'failure_review');

    const invalid = await client.call('accio_review_failure', {
      task_id: task.id,
      comment: 'No issues.'
    });
    assert.equal(invalid.isError, true);
    assert.equal(invalid.payload.error.code, 'REVIEW_REMEDIATION_REQUIRED');
  });
});

test('automation stability ignores approved publish tasks without publication verification', async () => {
  await withClient('automation-gate', async (client) => {
    const userId = 'user-publish';
    const patternKey = 'product-publish';
    const taskIds = [];
    for (let index = 1; index <= 3; index += 1) {
      const draftId = await approvedDraft(client, {
        userId,
        patternKey,
        productId: '1600208293494'
      });
      const taskId = await submittedPublishTask(client, {
        draftId,
        userId,
        patternKey,
        productId: '1600208293494'
      });
      await review(client, taskId, { review_phase: 'post_publish' });
      taskIds.push(taskId);
    }

    const blocked = await client.call('accio_automation_plan', {
      user_id: userId,
      pattern_key: patternKey
    });
    assert.equal(blocked.isError, false, JSON.stringify(blocked.payload));
    assert.equal(blocked.payload.eligible, false);
    assert.ok(
      blocked.payload.blockers.some((blocker) => blocker.code === 'PUBLICATION_NOT_VERIFIED'),
      JSON.stringify(blocked.payload.blockers)
    );

    for (const taskId of taskIds) {
      const verified = await client.call('accio_record_publication_verification', {
        task_id: taskId,
        verdict: 'verified',
        reviewer: 'opencode',
        readback: {
          readback_at: new Date().toISOString(),
          productDescType: 5,
          isAiEdit: true,
          status: 'published'
        }
      });
      assert.equal(verified.isError, false, JSON.stringify(verified.payload));
    }

    const eligible = await client.call('accio_automation_plan', {
      user_id: userId,
      pattern_key: patternKey
    });
    assert.equal(eligible.isError, false, JSON.stringify(eligible.payload));
    assert.equal(eligible.payload.eligible, true, JSON.stringify(eligible.payload.blockers));
    assert.deepEqual(eligible.payload.blockers, []);
  });
});
