import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { BridgeClient } from '../src/client.js';

function fixtureRegistry(dir) {
  const file = path.join(dir, 'experts.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      schema_version: 1,
      synced_at: new Date().toISOString(),
      space_dir: 'fixture',
      experts: [
        {
          expert_id: 'MID-SELLER',
          name: '国际站生意助手',
          agent_type: 'alibaba-com-seller-assistant',
          description: '国际站商品优化、发品、详情页、经营分析',
          source: 'official',
          skills: ['alibaba-product-optimization', 'alibaba-product-publish'],
          aliases: ['国际站生意助手', '国际站商品优化']
        },
        {
          expert_id: 'MID-DESIGN',
          name: '设计专家',
          agent_type: 'design_expert',
          description: '图片、视觉、详情页设计',
          source: 'official',
          skills: ['image-generation'],
          aliases: ['设计专家', '详情页设计']
        },
        {
          expert_id: 'MID-1688',
          name: '1688生意助手',
          agent_type: '1688-seller-assistant',
          description: '1688 商品与店铺运营',
          source: 'official',
          skills: [],
          aliases: ['1688生意助手']
        }
      ]
    })
  );
  return file;
}

test('expert resolver ranks the installed seller expert and supports exact submission', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'accio-experts-'));
  const dbPath = path.join(dir, 'bridge.db');
  const expertsFile = fixtureRegistry(dir);
  const client = new BridgeClient({
    dbPath,
    name: 'opencode',
    env: { ACCIO_BRIDGE_EXPERTS_FILE: expertsFile }
  });
  try {
    await client.initialize();

    const resolved = await client.call('accio_resolve_expert', {
      query: '国际站生意助手 优化并发布国际站商品 1600226543932 详情页'
    });
    assert.equal(resolved.isError, false);
    assert.equal(resolved.payload.recommended.expert_id, 'MID-SELLER');
    assert.equal(resolved.payload.ambiguous, false);

    const submitted = await client.call('accio_submit_task', {
      title: '优化国际站商品详情页',
      instructions: '使用国际站生意助手优化商品 1600226543932 的详情页',
      expert_id: 'MID-SELLER'
    });
    assert.equal(submitted.isError, false);
    assert.equal(submitted.payload.expert.expert_id, 'MID-SELLER');
    assert.equal(submitted.payload.task.metadata.expert_id, 'MID-SELLER');
    assert.equal(submitted.payload.task.metadata.expert_name, '国际站生意助手');

    const byName = await client.call('accio_submit_task', {
      title: '继续优化详情页',
      instructions: '继续使用同一个专家',
      expert_name: '国际站生意助手',
      parent_id: submitted.payload.task_id
    });
    assert.equal(byName.isError, false);
    assert.equal(byName.payload.task.metadata.expert_id, 'MID-SELLER');
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('expert resolver rejects unknown experts and exposes ambiguity', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'accio-experts-guard-'));
  const dbPath = path.join(dir, 'bridge.db');
  const expertsFile = fixtureRegistry(dir);
  const client = new BridgeClient({
    dbPath,
    name: 'opencode',
    env: { ACCIO_BRIDGE_EXPERTS_FILE: expertsFile }
  });
  try {
    await client.initialize();
    const unknown = await client.call('accio_submit_task', {
      title: 'Unknown expert',
      instructions: 'No real expert',
      expert_id: 'MID-DOES-NOT-EXIST'
    });
    assert.equal(unknown.isError, true);
    assert.equal(unknown.payload.error.code, 'EXPERT_NOT_FOUND');

    const ambiguous = await client.call('accio_resolve_expert', { query: '商品 详情页' });
    assert.equal(ambiguous.isError, false);
    assert.equal(ambiguous.payload.recommended, null);
    assert.equal(ambiguous.payload.ambiguous, true);
    assert.ok(ambiguous.payload.candidates.length >= 2);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
