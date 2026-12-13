import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { BridgeClient } from '../src/client.js';
import { planFrames, extractVideoFrames } from '../scripts/extract-video-frames.mjs';

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `accio-delivery-${label}-`));
}

async function withClient(label, fn) {
  const dir = tempDir(label);
  const governance = path.join(dir, 'governance');
  const client = new BridgeClient({
    dbPath: path.join(dir, 'bridge.db'),
    name: `delivery-${label}`,
    env: {
      ACCIO_BRIDGE_DISPATCH_MODE: 'off',
      ACCIO_BRIDGE_GOVERNANCE_DIR: governance
    }
  });
  try {
    await client.initialize();
    await fn(client, { dir, governance });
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

async function claimTask(client, taskId) {
  const response = await client.call('accio_claim_task', {
    worker: 'accio-work',
    task_id: taskId
  });
  assert.equal(response.isError, false, JSON.stringify(response.payload));
  return response.payload.claim_token;
}

async function submitResult(client, taskId, claimToken, args = {}) {
  return client.call('accio_submit_result', {
    task_id: taskId,
    claim_token: claimToken,
    summary: 'Delivery complete.',
    result: 'Evidence.',
    ...args
  });
}

async function submitAndReject(client, { delivery, artifacts, metadata, issues, remediation }) {
  const task = await createTask(client, {
    title: 'Rejected delivery',
    instructions: 'Deliver the artifact.',
    acceptance_criteria: 'Artifact must match the brief.',
    delivery
  });
  const claimToken = await claimTask(client, task.id);
  const submitted = await submitResult(client, task.id, claimToken, {
    artifacts,
    delivery_metadata: metadata
  });
  assert.equal(submitted.isError, false, JSON.stringify(submitted.payload));
  const reviewed = await client.call('accio_review_task', {
    task_id: task.id,
    verdict: 'rejected',
    reviewer: 'opencode',
    comment: 'The delivery does not meet the acceptance criteria.',
    issues,
    evidence: ['work/task-output.txt'],
    remediation,
    quality: { score: 0.4, delivery_ok: false }
  });
  assert.equal(reviewed.isError, false, JSON.stringify(reviewed.payload));
  return { task, claimToken };
}

const rejectionIssues = [
  {
    id: 'issue-1',
    severity: 'high',
    requirement: 'Use the approved skill and produce the required artifact.',
    observed: 'Wrong tool and missing artifact.',
    expected: 'Artifact produced with the approved skill and verified.',
    evidence: 'work/task-output.txt'
  }
];
const remediation = [
  {
    action: 'Use the approved skill instead of the generic one.',
    kind: 'skill',
    target: 'JACC international product diagnosis and optimization',
    acceptance: 'Result names the approved skill and the artifact exists.'
  },
  {
    action: 'Install the missing CLI dependency.',
    kind: 'cli',
    command: 'winget install ffmpeg',
    acceptance: 'ffmpeg -version succeeds.'
  }
];

test('text and image deliveries are accepted; raw video artifacts are rejected', async () => {
  await withClient('text-image', async (client, { dir }) => {
    const text = await createTask(client, {
      title: 'Text delivery',
      instructions: 'Return a report.',
      delivery: { kind: 'text' }
    });
    const textToken = await claimTask(client, text.id);
    const textResult = await submitResult(client, text.id, textToken, {
      result: 'Report body.',
      artifacts: [{ path: path.join(dir, 'report.md') }]
    });
    assert.equal(textResult.isError, false, JSON.stringify(textResult.payload));
    assert.equal(textResult.payload.task.delivery.kind, 'text');

    const image1 = path.join(dir, 'image-1.jpg');
    const image2 = path.join(dir, 'image-2.png');
    fs.writeFileSync(image1, 'image-1');
    fs.writeFileSync(image2, 'image-2');
    const images = await createTask(client, {
      title: 'Image delivery',
      instructions: 'Return two image assets.',
      delivery: { kind: 'images', min_images: 2 }
    });
    const imageToken = await claimTask(client, images.id);
    const imageResult = await submitResult(client, images.id, imageToken, {
      artifacts: [image1, image2]
    });
    assert.equal(imageResult.isError, false, JSON.stringify(imageResult.payload));
    assert.equal(imageResult.payload.task.delivery.kind, 'images');

    const video = await createTask(client, {
      title: 'No raw video delivery',
      instructions: 'Return a report.',
      delivery: { kind: 'text' }
    });
    const videoToken = await claimTask(client, video.id);
    const rejected = await submitResult(client, video.id, videoToken, {
      artifacts: [path.join(dir, 'source.mp4')]
    });
    assert.equal(rejected.isError, true);
    assert.equal(rejected.payload.error.code, 'DELIVERY_POLICY_VIOLATION');
    assert.ok(
      rejected.payload.error.details.issues.some(
        (issue) => issue.code === 'VIDEO_ARTIFACT_FORBIDDEN'
      )
    );
  });
});

test('video delivery requires extracted frames and metadata, never the source video', async () => {
  await withClient('video', async (client, { dir }) => {
    const frameFiles = [1, 2, 3].map((index) => {
      const file = path.join(dir, `frame_${index}.jpg`);
      fs.writeFileSync(file, `frame-${index}`);
      return file;
    });
    const metadata = {
      frame_count: 3,
      frame_format: 'jpg',
      frames: frameFiles.map((file, index) => ({
        index: index + 1,
        timestamp_seconds: index + 0.5,
        file
      }))
    };
    const metadataFile = path.join(dir, 'frames.json');
    fs.writeFileSync(metadataFile, JSON.stringify(metadata));

    const task = await createTask(client, {
      title: 'Video frame delivery',
      instructions: 'Extract frames and return images plus metadata.',
      delivery: { kind: 'video_frames', frame_count: 3, frame_format: 'jpg' }
    });
    const claimToken = await claimTask(client, task.id);

    const rawVideo = await submitResult(client, task.id, claimToken, {
      artifacts: [path.join(dir, 'source.mp4')]
    });
    assert.equal(rawVideo.isError, true);
    assert.equal(rawVideo.payload.error.code, 'DELIVERY_POLICY_VIOLATION');
    assert.ok(
      rawVideo.payload.error.details.issues.some(
        (issue) => issue.code === 'VIDEO_ARTIFACT_FORBIDDEN'
      )
    );

    const tooFewFrames = await submitResult(client, task.id, claimToken, {
      artifacts: frameFiles.slice(0, 2),
      delivery_metadata: { ...metadata, frame_count: 2, frames: metadata.frames.slice(0, 2) }
    });
    assert.equal(tooFewFrames.isError, true);
    assert.equal(tooFewFrames.payload.error.code, 'DELIVERY_POLICY_VIOLATION');
    assert.ok(
      tooFewFrames.payload.error.details.issues.some(
        (issue) => issue.code === 'INSUFFICIENT_FRAMES'
      )
    );

    const missingMetadata = await submitResult(client, task.id, claimToken, {
      artifacts: [...frameFiles, metadataFile]
    });
    assert.equal(missingMetadata.isError, true);
    assert.ok(
      missingMetadata.payload.error.details.issues.some(
        (issue) => issue.code === 'FRAME_METADATA_REQUIRED'
      )
    );

    const delivered = await submitResult(client, task.id, claimToken, {
      artifacts: [...frameFiles, metadataFile],
      delivery_metadata: metadata
    });
    assert.equal(delivered.isError, false, JSON.stringify(delivered.payload));
    assert.equal(delivered.payload.task.status, 'submitted');
    assert.equal(delivered.payload.task.delivery.kind, 'video_frames');
    assert.equal(delivered.payload.task.artifacts.length, 4);
    assert.ok(
      delivered.payload.task.artifacts.every(
        (artifact) => !String(artifact.path ?? artifact).toLowerCase().endsWith('.mp4')
      )
    );
  });
});

test('rejected review requires issues and executable remediation', async () => {
  await withClient('review', async (client, { dir }) => {
    const task = await createTask(client, {
      title: 'Review shape',
      instructions: 'Return a report.',
      delivery: { kind: 'text' }
    });
    const claimToken = await claimTask(client, task.id);
    await submitResult(client, task.id, claimToken, {
      artifacts: [path.join(dir, 'report.md')]
    });

    const incomplete = await client.call('accio_review_task', {
      task_id: task.id,
      verdict: 'rejected',
      reviewer: 'opencode',
      comment: 'Not good enough.',
      issues: [{ id: 'issue-1', severity: 'high' }]
    });
    assert.equal(incomplete.isError, true);
    assert.equal(incomplete.payload.error.code, 'REVIEW_REMEDIATION_REQUIRED');

    const rejected = await client.call('accio_review_task', {
      task_id: task.id,
      verdict: 'rejected',
      reviewer: 'opencode',
      comment: 'The delivery does not meet the acceptance criteria.',
      issues: rejectionIssues,
      evidence: ['work/task-output.txt'],
      remediation,
      quality: { score: 0.4, delivery_ok: false }
    });
    assert.equal(rejected.isError, false, JSON.stringify(rejected.payload));
    assert.equal(rejected.payload.task.status, 'rejected');
    assert.equal(rejected.payload.task.review.issues.length, 1);
    assert.equal(rejected.payload.task.review.remediation.length, 2);
    assert.equal(rejected.payload.task.review.quality.score, 0.4);
  });
});

test('fallback is gated by rejected review, remediation attempts and evidence', async () => {
  await withClient('fallback', async (client) => {
    const { task } = await submitAndReject(client, {
      delivery: { kind: 'text' },
      artifacts: [{ path: 'work/report.md' }],
      issues: rejectionIssues,
      remediation
    });

    const noAttempts = await client.call('accio_request_fallback', {
      task_id: task.id,
      reason: 'Accio cannot complete the task.',
      attempted_remediations: [],
      evidence: ['review event']
    });
    assert.equal(noAttempts.isError, true);
    assert.equal(noAttempts.payload.error.code, 'FALLBACK_PRECONDITIONS_NOT_MET');

    const noEvidence = await client.call('accio_request_fallback', {
      task_id: task.id,
      reason: 'Accio cannot complete the task.',
      attempted_remediations: [
        { action: 'Retried with approved skill', result: 'Still wrong output.' }
      ],
      evidence: []
    });
    assert.equal(noEvidence.isError, true);
    assert.equal(noEvidence.payload.error.code, 'FALLBACK_EVIDENCE_REQUIRED');

    const authorized = await client.call('accio_request_fallback', {
      task_id: task.id,
      reason: 'Accio failed after trying the approved skill and CLI remediation.',
      attempted_remediations: [
        { action: 'Retried with approved skill', result: 'Output still missing.' },
        { action: 'Installed ffmpeg and retried', result: 'Still no valid artifact.' }
      ],
      evidence: ['review event', 'work/task-output.txt']
    });
    assert.equal(authorized.isError, false, JSON.stringify(authorized.payload));
    assert.equal(authorized.payload.fallback.status, 'authorized');
    assert.ok(authorized.payload.fallback.id);

    const unauthorizedRecord = await client.call('accio_record_fallback_result', {
      task_id: task.id,
      fallback_id: 'wrong-fallback-id',
      summary: 'OpenCode completed the task.'
    });
    assert.equal(unauthorizedRecord.isError, true);
    assert.equal(unauthorizedRecord.payload.error.code, 'FALLBACK_NOT_AUTHORIZED');

    const recorded = await client.call('accio_record_fallback_result', {
      task_id: task.id,
      fallback_id: authorized.payload.fallback.id,
      summary: 'OpenCode completed the task and verified the artifact.',
      result: 'Created work/report.md and verified its contents.',
      artifacts: [{ path: 'work/report.md' }],
      evidence: ['independent test run']
    });
    assert.equal(recorded.isError, false, JSON.stringify(recorded.payload));
    assert.equal(recorded.payload.task.status, 'rejected');
    assert.equal(recorded.payload.fallback.status, 'completed');
    assert.equal(recorded.payload.fallback.result_summary, 'OpenCode completed the task and verified the artifact.');
    assert.equal(recorded.payload.fallback.completion_evidence.length, 1);

    const events = await client.call('accio_get_status', {
      task_id: task.id,
      include_events: true
    });
    const types = events.payload.events.map((event) => event.type);
    assert.ok(types.includes('fallback_authorized'));
    assert.ok(types.includes('fallback_completed'));
  });
});

test('fallback cannot be requested before a rejected review, and cannot be recorded without authorization', async () => {
  await withClient('fallback-negative', async (client) => {
    const task = await createTask(client, {
      title: 'Normal Accio task',
      instructions: 'Return a report.',
      delivery: { kind: 'text' }
    });
    const claimToken = await claimTask(client, task.id);
    await submitResult(client, task.id, claimToken, {
      artifacts: [{ path: 'work/report.md' }]
    });

    const request = await client.call('accio_request_fallback', {
      task_id: task.id,
      reason: 'No rejection yet.',
      attempted_remediations: [{ action: 'none', result: 'none' }],
      evidence: ['none']
    });
    assert.equal(request.isError, true);
    assert.equal(request.payload.error.code, 'FALLBACK_NOT_ALLOWED');

    const approve = await client.call('accio_review_task', {
      task_id: task.id,
      verdict: 'approved',
      reviewer: 'opencode',
      comment: 'Good.'
    });
    assert.equal(approve.isError, false);

    const record = await client.call('accio_record_fallback_result', {
      task_id: task.id,
      fallback_id: 'fb-never-authorized',
      summary: 'OpenCode should not be allowed.'
    });
    assert.equal(record.isError, true);
    assert.equal(record.payload.error.code, 'FALLBACK_NOT_AUTHORIZED');
  });
});

test('governance lesson records constraint and regression check after rejection', async () => {
  await withClient('governance', async (client, { governance }) => {
    const { task } = await submitAndReject(client, {
      delivery: { kind: 'text' },
      artifacts: [{ path: 'work/report.md' }],
      issues: rejectionIssues,
      remediation
    });

    const lesson = await client.call('accio_record_lesson', {
      task_id: task.id,
      constraint:
        'Video and image tasks must use the approved skill and deliver verified artifacts; raw video is forbidden.',
      regression_check: {
        command: 'npm test -- delivery',
        expected: 'all delivery tests pass'
      }
    });
    assert.equal(lesson.isError, false, JSON.stringify(lesson.payload));
    assert.ok(lesson.payload.lesson.lesson_id);
    assert.equal(lesson.payload.idempotent, false);

    const lessonsFile = path.join(governance, 'lessons.jsonl');
    const constraintsFile = path.join(governance, 'CONSTRAINTS.md');
    const regressionFile = path.join(governance, 'REGRESSION.md');
    assert.ok(fs.existsSync(lessonsFile));
    assert.ok(fs.existsSync(constraintsFile));
    assert.ok(fs.existsSync(regressionFile));
    const lessonLines = fs.readFileSync(lessonsFile, 'utf8').trim().split(/\r?\n/);
    assert.equal(lessonLines.length, 1);
    const stored = JSON.parse(lessonLines[0]);
    assert.equal(stored.task_id, task.id);
    assert.ok(stored.event_id);
    assert.equal(stored.constraint.includes('raw video is forbidden'), true);
    assert.equal(stored.regression_check.command, 'npm test -- delivery');
    assert.equal(stored.status, 'open');
    assert.ok(fs.readFileSync(constraintsFile, 'utf8').includes(stored.lesson_id));
    assert.ok(fs.readFileSync(regressionFile, 'utf8').includes('npm test -- delivery'));

    const duplicate = await client.call('accio_record_lesson', {
      task_id: task.id,
      constraint:
        'Video and image tasks must use the approved skill and deliver verified artifacts; raw video is forbidden.',
      regression_check: {
        command: 'npm test -- delivery',
        expected: 'all delivery tests pass'
      }
    });
    assert.equal(duplicate.isError, false);
    assert.equal(duplicate.payload.idempotent, true);
    assert.equal(
      fs.readFileSync(lessonsFile, 'utf8').trim().split(/\r?\n/).length,
      1
    );

    const events = await client.call('accio_get_status', {
      task_id: task.id,
      include_events: true
    });
    assert.ok(events.payload.events.some((event) => event.type === 'governance_lesson'));
  });
});

test('governance lesson is forbidden without a rejected review', async () => {
  await withClient('governance-negative', async (client) => {
    const task = await createTask(client, {
      title: 'Approved task',
      instructions: 'Return a report.',
      delivery: { kind: 'text' }
    });
    const claimToken = await claimTask(client, task.id);
    await submitResult(client, task.id, claimToken, {
      artifacts: [{ path: 'work/report.md' }]
    });
    await client.call('accio_review_task', {
      task_id: task.id,
      verdict: 'approved',
      reviewer: 'opencode',
      comment: 'Good.'
    });

    const lesson = await client.call('accio_record_lesson', {
      task_id: task.id,
      constraint: 'This should not be recorded.',
      regression_check: 'npm test'
    });
    assert.equal(lesson.isError, true);
    assert.equal(lesson.payload.error.code, 'GOVERNANCE_LESSON_NOT_ALLOWED');
  });
});

test('frame planner distributes timestamps across the video duration', () => {
  assert.deepEqual(
    planFrames(10, 5).map((frame) => frame.timestamp_seconds),
    [1, 3, 5, 7, 9]
  );
  assert.throws(() => planFrames(0, 3));
});

test('ffmpeg frame extraction produces images and metadata without the source video', (t) => {
  const ffmpeg = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
  const ffprobe = spawnSync('ffprobe', ['-version'], { encoding: 'utf8' });
  if (ffmpeg.status !== 0 || ffprobe.status !== 0) {
    t.skip('ffmpeg/ffprobe not installed');
    return;
  }

  const dir = tempDir('ffmpeg');
  try {
    const video = path.join(dir, 'sample.mp4');
    const generated = spawnSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=size=160x120:rate=10',
        '-t',
        '1',
        '-pix_fmt',
        'yuv420p',
        video
      ],
      { encoding: 'utf8' }
    );
    assert.equal(generated.status, 0, generated.stderr);

    const outDir = path.join(dir, 'frames');
    const result = extractVideoFrames({ input: video, outDir, count: 3, format: 'jpg' });
    assert.equal(result.frames.length, 3);
    assert.equal(result.metadata.frame_count, 3);
    assert.equal(result.video_artifact, null);
    for (const frame of result.frames) {
      assert.ok(fs.existsSync(frame.file));
      assert.ok(frame.file.endsWith('.jpg'));
    }
    assert.ok(fs.existsSync(result.metadata_path));
    const files = fs.readdirSync(outDir);
    assert.equal(files.some((name) => name.toLowerCase().endsWith('.mp4')), false);
    assert.ok(files.includes('frames.json'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
