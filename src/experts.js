import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { debugEnabled, resolveBridgeHome } from './config.js';
import { basicAuthHeader, findAccioGateway } from './accio-gateway.js';

const CACHE_MAX_AGE_MS = 60 * 60 * 1000;

const EXPERT_ALIASES = {
  'alibaba-com-seller-assistant': [
    '国际站生意助手',
    '国际站商品优化',
    '商品详情页优化',
    '详情页优化',
    '详描优化',
    '商品详情',
    '商详',
    'product optimization',
    'listing optimization',
    'alibaba product'
  ],
  '1688-seller-assistant': ['1688生意助手', '1688商品优化', '1688详情页'],
  design_expert: ['设计专家', '图片设计', '视觉设计', '详情页设计', 'design'],
  'ugc-brief-builder': ['达人视频 Brief 编导', '达人视频Brief', 'UGC Brief'],
  'site-builder': ['建站专家', '网站搭建', 'Accio Site Builder'],
  'shopify-agent': ['Shopify 运营助手', 'Shopify 专家'],
  'accio-com-buyer-assistant': ['采购专家', 'Accio Sourcing Expert'],
  'alibaba-com-reception-assistant': ['谈单专家', 'Deal Negotiation Expert'],
  'data-analytics-reporter': ['数据分析专家', 'Data Analytics Expert'],
  'gpt-researcher-team': ['深度研究专家', 'Deep Research Expert'],
  'seo-geo-toolkit': ['SEO GEO 助手', 'SEO·GEO Assistant'],
  'omni-ecommerce-manager': ['电商管家', 'Ecommerce Mind'],
  'exhibition-copilot': ['展会助手'],
  'industry-opportunity-assistant': ['行业机会助手'],
  'jungle-scout-product-expert': ['Jungle Scout 选品专家'],
  'business-opportunity-expert': ['商机开发专家']
};

const EXPERT_KEYWORDS = {
  'alibaba-com-seller-assistant': ['国际站', '商品', '详情页', '商详', '详描', '优化', '发品', '选品', '上架'],
  '1688-seller-assistant': ['1688', '商品', '店铺', '选品', '发品'],
  design_expert: ['设计', '图片', '视觉', '详情页', '海报', '生图'],
  'ugc-brief-builder': ['达人', '视频', 'Brief', '编导'],
  'site-builder': ['建站', '网站', '网页'],
  'shopify-agent': ['Shopify', '独立站', '店铺'],
  'accio-com-buyer-assistant': ['采购', '供应商', '寻源'],
  'alibaba-com-reception-assistant': ['询盘', '谈单', '接待', '回复'],
  'data-analytics-reporter': ['数据', '分析', '报表'],
  'gpt-researcher-team': ['研究', '调研', '报告'],
  'seo-geo-toolkit': ['SEO', 'GEO', '关键词']
};

function normalize(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[\s\-_/\\.,:;|()[\]{}<>"'`]+/g, '')
    .trim();
}

function uniq(values) {
  return [...new Set(values.filter(Boolean))];
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function expertsCachePath(env = process.env) {
  const configured = env.ACCIO_BRIDGE_EXPERTS_FILE;
  if (configured && configured.trim()) return path.resolve(configured.trim());
  return path.join(resolveBridgeHome(), 'experts.json');
}

export function currentAccioSpaceDir() {
  const state = readJson(path.join(os.homedir(), '.accio', 'state', 'current-space.json'));
  if (state?.accountId) {
    const directory =
      state.kind === 'team' && state.teamId
        ? `${state.accountId}_${state.teamId}`
        : String(state.accountId);
    const candidate = path.join(os.homedir(), '.accio', 'accounts', directory);
    if (fs.existsSync(candidate)) return candidate;
  }

  const accountsDir = path.join(os.homedir(), '.accio', 'accounts');
  if (!fs.existsSync(accountsDir)) return null;
  const candidates = fs
    .readdirSync(accountsDir)
    .map((name) => path.join(accountsDir, name))
    .filter((dir) => fs.existsSync(path.join(dir, 'agents')));
  candidates.sort((a, b) => {
    const at = fs.statSync(a).mtimeMs;
    const bt = fs.statSync(b).mtimeMs;
    return bt - at;
  });
  return candidates[0] ?? null;
}

function pluginSkillsFor(spaceDir, agentType) {
  if (!agentType) return [];
  const candidates = [];
  if (spaceDir) candidates.push(spaceDir);
  const accountsDir = path.join(os.homedir(), '.accio', 'accounts');
  if (fs.existsSync(accountsDir)) {
    for (const account of fs.readdirSync(accountsDir)) {
      candidates.push(path.join(accountsDir, account));
    }
  }
  const files = uniq(candidates).flatMap((directory) => [
    path.join(directory, 'plugins', 'installed', agentType, 'plugin.json'),
    path.join(directory, 'plugins', agentType, 'plugin.json')
  ]);
  const manifest = files.map(readJson).find(Boolean);
  if (!manifest) return [];
  const skills = [];
  const routing = Array.isArray(manifest.routingType) ? manifest.routingType : [];
  for (const group of routing) {
    for (const branch of Object.values(group ?? {})) {
      if (Array.isArray(branch?.skillIds)) skills.push(...branch.skillIds);
    }
  }
  for (const subAgent of manifest.subAgents ?? []) {
    for (const skill of subAgent.skills ?? []) {
      if (typeof skill === 'string') skills.push(skill);
      else if (skill?.id) skills.push(skill.id);
    }
  }
  return uniq(skills);
}

async function fetchHubItems() {
  const gateway = findAccioGateway();
  if (!gateway) return [];
  try {
    const response = await fetch(`${gateway.url}/agent-hub/list`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: basicAuthHeader(gateway.username, gateway.password)
      },
      body: '{}',
      signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) return [];
    const body = await response.json();
    return Array.isArray(body?.data?.items) ? body.data.items : [];
  } catch (error) {
    if (debugEnabled()) {
      process.stderr.write(`[experts] hub sync skipped: ${error?.message ?? error}\n`);
    }
    return [];
  }
}

/**
 * Scan the installed agents in the current Accio space and merge optional
 * marketplace metadata. Only installed agents can actually receive a task.
 */
export async function syncExpertRegistry(env = process.env) {
  const spaceDir = currentAccioSpaceDir();
  if (!spaceDir) throw new Error('Accio space directory not found');

  const agentsDir = path.join(spaceDir, 'agents');
  const entries = [];
  for (const directory of fs.existsSync(agentsDir) ? fs.readdirSync(agentsDir) : []) {
    const agentId = directory;
    const agentJsonPath = path.join(agentsDir, directory, 'agent-core', 'agent.json');
    const manifest = readJson(agentJsonPath);
    if (!manifest?.name) continue;
    const agentType = manifest.agentType ?? null;
    const pluginSkills = pluginSkillsFor(spaceDir, agentType);
    const catalogSkills = Array.isArray(manifest.catalogSkillIds) ? manifest.catalogSkillIds : [];
    entries.push({
      expert_id: agentId,
      name: manifest.name,
      agent_type: agentType,
      description: manifest.description ?? '',
      source: 'local',
      channel: null,
      author: null,
      category: null,
      package_code: null,
      tool_preset: manifest.toolPreset ?? null,
      skills: uniq([...catalogSkills, ...pluginSkills]),
      keywords: EXPERT_KEYWORDS[agentType] ?? [],
      aliases: uniq([
        manifest.name,
        agentType,
        directory,
        ...(EXPERT_ALIASES[agentType] ?? [])
      ])
    });
  }

  const byId = new Map(entries.map((entry) => [entry.expert_id, entry]));
  for (const item of await fetchHubItems()) {
    if (!item?.installedAgentId || !byId.has(item.installedAgentId)) continue;
    const entry = byId.get(item.installedAgentId);
    entry.source = item.channel ?? entry.source;
    entry.channel = item.channel ?? null;
    entry.author = item.author ?? null;
    entry.category = item.category?.key ?? item.category?.text ?? null;
    entry.package_code = item.packageCode ?? null;
    if (item.name) entry.aliases = uniq([...entry.aliases, item.name]);
  }

  const experts = entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  const registry = {
    schema_version: 1,
    synced_at: new Date().toISOString(),
    space_dir: spaceDir,
    experts
  };
  const cache = expertsCachePath(env);
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  fs.writeFileSync(cache, JSON.stringify(registry, null, 2), 'utf8');
  return registry;
}

export async function loadExpertRegistry({ refresh = false, env = process.env } = {}) {
  const cache = expertsCachePath(env);
  const cached = readJson(cache);
  if (!refresh && cached?.experts) {
    const age = Date.now() - Date.parse(cached.synced_at ?? 0);
    if (Number.isFinite(age) && age >= 0 && age < CACHE_MAX_AGE_MS) return cached;
  }
  try {
    return await syncExpertRegistry(env);
  } catch (error) {
    if (cached?.experts) return cached;
    throw error;
  }
}

export function findExpert(registry, value) {
  const needle = normalize(value);
  if (!needle) return null;
  return (
    registry?.experts?.find((expert) => {
      const candidates = [expert.expert_id, expert.name, expert.agent_type, ...(expert.aliases ?? [])];
      return candidates.some((candidate) => normalize(candidate) === needle);
    }) ?? null
  );
}

function ngrams(value, min = 2, max = 4) {
  const normalized = normalize(value);
  const output = new Set();
  for (let size = min; size <= max; size += 1) {
    for (let index = 0; index + size <= normalized.length; index += 1) {
      output.add(normalized.slice(index, index + size));
    }
  }
  return output;
}

function scoreExpert(query, expert) {
  const q = normalize(query);
  if (!q) return { score: 0, reasons: [] };
  const reasons = [];
  let score = 0;

  const names = uniq([expert.name, expert.agent_type, ...(expert.aliases ?? [])]);
  for (const name of names) {
    const n = normalize(name);
    if (!n) continue;
    if (q === n) {
      score += 10_000;
      reasons.push(`exact:${name}`);
    } else if (q.includes(n)) {
      score += 1_000 + n.length * 10;
      reasons.push(`name-in-query:${name}`);
    } else if (n.includes(q) && q.length >= 2) {
      score += 800 + q.length * 10;
      reasons.push(`query-in-name:${name}`);
    }
  }

  for (const skill of expert.skills ?? []) {
    const s = normalize(skill);
    if (s.length >= 3 && (q.includes(s) || s.includes(q))) {
      score += 120;
      reasons.push(`skill:${skill}`);
    }
  }

  const keywords = expert.keywords?.length
    ? expert.keywords
    : EXPERT_KEYWORDS[expert.agent_type] ?? [];
  for (const keyword of keywords) {
    const k = normalize(keyword);
    if (k && q.includes(k)) {
      score += 40;
      reasons.push(`keyword:${keyword}`);
    }
  }

  const nameGrams = ngrams(names.join(' '), 2, 4);
  let nameHits = 0;
  for (const gram of nameGrams) {
    if (q.includes(gram)) {
      nameHits += 1;
      score += 20;
    }
  }
  if (nameHits) reasons.push(`name-ngram:${nameHits}`);

  const descGrams = ngrams(expert.description ?? '', 3, 4);
  let descHits = 0;
  for (const gram of descGrams) {
    if (q.includes(gram)) {
      descHits += 1;
      if (descHits <= 20) score += 4;
    }
  }
  if (descHits) reasons.push(`description-ngram:${descHits}`);

  return { score, reasons: reasons.slice(0, 6) };
}

export function resolveExperts(query, registry, { limit = 5 } = {}) {
  const candidates = (registry?.experts ?? [])
    .map((expert) => {
      const { score, reasons } = scoreExpert(query, expert);
      return { ...expert, score, match_reasons: reasons };
    })
    .filter((expert) => expert.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  const top = candidates[0] ?? null;
  const second = candidates[1] ?? null;
  const strongNameMatch = Boolean(
    top?.match_reasons?.some((reason) => {
      if (reason.startsWith('exact:')) return true;
      if (reason.startsWith('name-in-query:')) {
        return reason.slice('name-in-query:'.length).length >= 5;
      }
      return false;
    })
  );
  const confident =
    Boolean(top) &&
    strongNameMatch &&
    top.score >= 180 &&
    (!second || top.score - second.score >= 80);

  return {
    candidates,
    recommended: confident ? top : null,
    ambiguous: Boolean(top) && !confident,
    strongNameMatch,
    reason: confident
      ? 'High-confidence exact or strong name match.'
      : top
        ? 'No exact/strong expert name match; ask the user to choose an expert_id.'
        : 'No matching installed expert.'
  };
}

export function publicExpert(expert) {
  if (!expert) return null;
  return {
    expert_id: expert.expert_id,
    name: expert.name,
    agent_type: expert.agent_type,
    description: expert.description,
    source: expert.source,
    channel: expert.channel,
    author: expert.author,
    category: expert.category,
    skills: expert.skills,
    score: expert.score,
    match_reasons: expert.match_reasons
  };
}
