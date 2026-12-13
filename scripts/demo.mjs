#!/usr/bin/env node
/**
 * End-to-end demo with two independent MCP client processes sharing one queue:
 *   opencode (orchestrator)  <-> SQLite bridge <->  accio-work (worker)
 *
 * Run: npm run demo
 * Keep the temporary workspace: npm run demo -- --keep
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BridgeClient } from '../src/client.js';

const keep = process.argv.includes('--keep');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'accio-bridge-demo-'));
const dbPath = path.join(root, 'bridge.db');
const workspace = path.join(root, 'workspace');
fs.mkdirSync(workspace, { recursive: true });

const step = (number, text) => console.log(`\n[${String(number).padStart(2, '0')}] ${text}`);
const ok = (text) => console.log(`     OK  ${text}`);

const planner = new BridgeClient({ dbPath, name: 'opencode' });
const worker = new BridgeClient({ dbPath, name: 'accio-work' });

try {
  step(1, 'Start two MCP clients (OpenCode + Accio Work) on one database');
  const plannerInit = await planner.initialize();
  const workerInit = await worker.initialize();
  ok(`${plannerInit.serverInfo.name} v${plannerInit.serverInfo.version}`);
  ok(`orchestrator pid=${planner.proc.pid}, worker pid=${worker.proc.pid}`);
  ok(`shared db: ${dbPath}`);

  const tools = await planner.listTools();
  ok(`tools exposed: ${tools.tools.length}`);

  step(2, 'OpenCode submits a task');
  const submitted = await planner.call('accio_submit_task', {
    title: 'Write the bridge demo report',
    instructions:
      'Create report.md in the workspace. It must contain a heading "# Bridge Demo" and the exact token BRIDGE-OK. Then report the path.',
    acceptance_criteria:
      'report.md exists, starts with "# Bridge Demo" and contains BRIDGE-OK.',
    workspace,
    priority: 80,
    metadata: { demo: true }
  });
  if (submitted.isError) throw new Error(JSON.stringify(submitted.payload));
  const taskId = submitted.payload.task_id;
  ok(`task_id=${taskId} status=${submitted.payload.status}`);

  step(3, 'Accio Work claims the task');
  const claim = await worker.call('accio_claim_task', {
    worker: 'accio-work',
    lease_seconds: 300
  });
  if (claim.isError) throw new Error(JSON.stringify(claim.payload));
  if (!claim.payload.task) throw new Error('Expected a pending task');
  const claimToken = claim.payload.claim_token;
  ok(`claimed by ${claim.payload.task.claimed_by}, lease=${claim.payload.task.lease_expires_in_seconds}s`);
  ok(`claim_token=${claimToken.slice(0, 8)}... (kept private)`);

  step(4, 'Worker reports progress, then performs the work');
  await worker.call('accio_report_progress', {
    task_id: taskId,
    claim_token: claimToken,
    message: 'Creating report.md',
    percent: 35
  });
  const reportPath = path.join(workspace, 'report.md');
  fs.writeFileSync(
    reportPath,
    '# Bridge Demo\n\nThis file was produced by the simulated Accio Work worker.\n\nBRIDGE-OK\n',
    'utf8'
  );
  ok(`wrote ${reportPath}`);
  await worker.call('accio_report_progress', {
    task_id: taskId,
    claim_token: claimToken,
    message: 'File written; verifying content',
    percent: 85
  });

  step(5, 'OpenCode observes progress independently');
  const live = await planner.call('accio_get_status', { task_id: taskId });
  ok(`status=${live.payload.task.status} progress=${live.payload.task.progress.percent}%`);

  step(6, 'Worker submits the result');
  const finished = await worker.call('accio_submit_result', {
    task_id: taskId,
    claim_token: claimToken,
    summary: 'Created report.md with the required heading and token.',
    result: [
      '## Deliverable',
      `Created \`${reportPath}\`.`,
      '',
      '## Verification',
      '- File exists',
      '- Contains "# Bridge Demo"',
      '- Contains BRIDGE-OK'
    ].join('\n'),
    artifacts: [
      { name: 'report.md', path: reportPath, description: 'Demo report' }
    ]
  });
  if (finished.isError) throw new Error(JSON.stringify(finished.payload));
  ok(`status=${finished.payload.status} review=${finished.payload.review_status}`);

  step(7, 'OpenCode fetches the result and audits it independently');
  const fetched = await planner.call('accio_get_result', {
    task_id: taskId,
    wait_seconds: 3,
    include_events: true
  });
  ok(`ready=${fetched.payload.ready}`);
  const content = fs.readFileSync(reportPath, 'utf8');
  const checks = {
    exists: fs.existsSync(reportPath),
    heading: content.startsWith('# Bridge Demo'),
    token: content.includes('BRIDGE-OK')
  };
  ok(`audit checklist: ${JSON.stringify(checks)}`);
  const approved = Object.values(checks).every(Boolean);

  const review = await planner.call('accio_review_task', {
    task_id: taskId,
    verdict: approved ? 'approved' : 'rejected',
    reviewer: 'opencode',
    comment: approved
      ? 'Artifact matches every acceptance criterion.'
      : 'Artifact failed the acceptance check; see checklist.',
    checklist: checks
  });
  ok(`review verdict=${review.payload.verdict}`);

  step(8, 'Inspect the event timeline');
  const status = await planner.call('accio_get_status', {
    task_id: taskId,
    include_events: true
  });
  for (const event of status.payload.events) {
    console.log(`     ${event.at}  ${event.type.padEnd(14)} ${event.actor ?? ''}`);
  }

  const summary = await planner.call('accio_get_status');
  console.log('\nQueue summary:', JSON.stringify(summary.payload.queue.counts));

  console.log(
    `\nDemo complete. ${keep ? `Kept: ${root}` : 'Temporary files will be removed.'}`
  );
} finally {
  await planner.close();
  await worker.close();
  if (!keep) fs.rmSync(root, { recursive: true, force: true });
}
