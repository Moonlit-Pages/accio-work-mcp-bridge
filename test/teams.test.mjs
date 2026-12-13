import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { BridgeClient } from '../src/client.js';
import { routeTask } from '../src/router.js';

const EXPERTS = [
  {
    expert_id: 'MID-SELLER',
    name: '国际站生意助手',
    agent_type: 'alibaba-com-seller-assistant',
    description: '国际站商品优化、发品、详情页',
    skills: ['alibaba-product-optimization'],
    aliases: ['国际站生意助手', '国际站商品优化'],
    keywords: ['国际站', '商品', '详情页', '优化', '发品']
  },
  {
    expert_id: 'MID-SEO',
    name: 'SEO·GEO 助手',
    agent_type: 'seo-geo-toolkit',
    description: 'SEO、GEO、关键词',
    skills: [],
    aliases: ['SEO·GEO 助手', 'SEO助手'],
    keywords: ['SEO', '关键词']
  },
  {
    expert_id: 'MID-DESIGN',
    name: '设计专家',
    agent_type: 'design_expert',
    description: '图片、视觉、详情页设计',
    skills: ['image-generation'],
    aliases: ['设计专家', '详情页设计'],
    keywords: ['设计', '图片', '视觉', '详情页']
  },
  {
    expert_id: 'MID-DATA',
    name: '数据分析专家',
    agent_type: 'data-analytics-reporter',
    description: '数据分析、报表',
    skills: [],
    aliases: ['数据分析专家'],
    keywords: ['数据', '分析', '报表']
  },
  {
    expert_id: 'MID-RESEARCH',
    name: '行业机会助手',
    agent_type: 'industry-opportunity-assistant',
    description: '市场研究、行业机会',
    skills: [],
    aliases: ['行业机会助手'],
    keywords: ['研究', '市场机会', '行业']
  },
  {
    expert_id: 'MID-ACCIO',
    name: 'Accio 助手',
    agent_type: 'accio',
    description: '通用助手',
    skills: [],
    aliases: ['Accio 助手'],
    keywords: []
  }
];

const TEAMS = [
  {
    team_id: 'CID-SEO',
    name: '国际站SEO优化',
    description: 'SEO 和发品',
    lead_agent_id: 'MID-SELLER',
    member_ids: ['MID-SELLER', 'MID-SEO', 'MID-ACCIO'],
    members: [
      { agent_id: 'MID-SELLER', name: '国际站生意助手', role: 'owner' },
      { agent_id: 'MID-SEO', name: 'SEO·GEO 助手', role: 'member' },
      { agent_id: 'MID-ACCIO', name: 'Accio 助手', role: 'member' }
    ]
  },
  {
    team_id: 'CID-LISTING',
    name: '国际站发品',
    description: '发品和设计',
    lead_agent_id: 'MID-ACCIO',
    member_ids: ['MID-ACCIO', 'MID-SELLER', 'MID-DESIGN'],
    members: [
      { agent_id: 'MID-ACCIO', name: 'Accio 助手', role: 'owner' },
      { agent_id: 'MID-SELLER', name: '国际站生意助手', role: 'member' },
      { agent_id: 'MID-DESIGN', name: '设计专家', role: 'member' }
    ]
  },
  {
    team_id: 'CID-MARKET',
    name: '市场机会与新品开发',
    description: '市场研究、数据、设计',
    lead_agent_id: 'MID-RESEARCH',
    member_ids: ['MID-RESEARCH', 'MID-DATA', 'MID-DESIGN'],
    members: [
      { agent_id: 'MID-RESEARCH', name: '行业机会助手', role: 'owner' },
      { agent_id: 'MID-DATA', name: '数据分析专家', role: 'member' },
      { agent_id: 'MID-DESIGN', name: '设计专家', role: 'member' }
    ]
  }
];

function writeFixtures(dir) {
  const expertsFile = path.join(dir, 'experts.json');
  const teamsFile = path.join(dir, 'teams.json');
  fs.writeFileSync(
    expertsFile,
    JSON.stringify({
      schema_version: 1,
      synced_at: new Date().toISOString(),
      space_dir: 'fixture',
      experts: EXPERTS
    })
  );
  fs.writeFileSync(
    teamsFile,
    JSON.stringify({
      schema_version: 1,
      synced_at: new Date().toISOString(),
      space_dir: 'fixture',
      teams: TEAMS
    })
  );
  return { expertsFile, teamsFile };
}

const expertRegistry = { experts: EXPERTS };
const teamRegistry = { teams: TEAMS };

test('router chooses a single expert for a single-capability task', () => {
  const result = routeTask(
    { query: '国际站生意助手 优化商品 1600226543932 详情页' },
    { expertRegistry, teamRegistry }
  );
  assert.equal(result.decision, 'expert');
  assert.equal(result.expert.expert_id, 'MID-SELLER');
  assert.equal(result.ambiguous, false);
});

test('router chooses an existing team when the team name is explicit', () => {
  const result = routeTask(
    { query: '国际站SEO优化 做 SEO 和发品' },
    { expertRegistry, teamRegistry }
  );
  assert.equal(result.decision, 'existing_team');
  assert.equal(result.team.team_id, 'CID-SEO');
  assert.equal(result.ambiguous, false);
});

test('router prefers an exact team name even when capability coverage is partial', () => {
  const result = routeTask(
    { query: '国际站SEO优化 只读检查商品标题' },
    { expertRegistry, teamRegistry }
  );
  assert.equal(result.decision, 'existing_team');
  assert.equal(result.team.team_id, 'CID-SEO');
  assert.equal(result.ambiguous, false);
});

test('router proposes a new team when no existing team covers the capabilities', () => {
  const result = routeTask(
    { query: '同时做 SEO、发品、详情页设计和数据分析' },
    { expertRegistry, teamRegistry }
  );
  assert.equal(result.decision, 'new_team');
  assert.ok(result.new_team.agent_ids.length >= 3);
  assert.ok(result.new_team.agent_ids.includes('MID-SELLER'));
  assert.ok(result.new_team.agent_ids.includes('MID-SEO'));
  assert.ok(result.new_team.agent_ids.includes('MID-DESIGN'));
  assert.ok(result.new_team.agent_ids.includes('MID-DATA'));
});

test('MCP route tool and team submission use exact IDs and reject expert/team conflicts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'accio-team-routing-'));
  const dbPath = path.join(dir, 'bridge.db');
  const { expertsFile, teamsFile } = writeFixtures(dir);
  const client = new BridgeClient({
    dbPath,
    name: 'opencode',
    env: {
      ACCIO_BRIDGE_EXPERTS_FILE: expertsFile,
      ACCIO_BRIDGE_TEAMS_FILE: teamsFile
    }
  });
  try {
    await client.initialize();

    const routed = await client.call('accio_route_task', {
      query: '国际站SEO优化 做 SEO 和发品'
    });
    assert.equal(routed.isError, false);
    assert.equal(routed.payload.decision, 'existing_team');
    assert.equal(routed.payload.team.team_id, 'CID-SEO');

    const submitted = await client.call('accio_submit_task', {
      title: 'SEO 与发品任务',
      instructions: '按团队分工完成 SEO 和发品',
      team_id: 'CID-SEO'
    });
    assert.equal(submitted.isError, false);
    assert.equal(submitted.payload.team.team_id, 'CID-SEO');
    assert.equal(submitted.payload.task.metadata.team_id, 'CID-SEO');
    assert.deepEqual(submitted.payload.task.metadata.team_agent_ids, [
      'MID-SELLER',
      'MID-SEO',
      'MID-ACCIO'
    ]);

    const conflict = await client.call('accio_submit_task', {
      title: '冲突',
      instructions: 'expert + team',
      expert_id: 'MID-SELLER',
      team_id: 'CID-SEO'
    });
    assert.equal(conflict.isError, true);
    assert.equal(conflict.payload.error.code, 'INVALID_ARGUMENT');
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
