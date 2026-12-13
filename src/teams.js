import fs from 'node:fs';
import path from 'node:path';

import { debugEnabled, resolveBridgeHome } from './config.js';
import { currentAccioSpaceDir } from './experts.js';

const CACHE_MAX_AGE_MS = 60 * 60 * 1000;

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

export function teamsCachePath(env = process.env) {
  const configured = env.ACCIO_BRIDGE_TEAMS_FILE;
  if (configured && configured.trim()) return path.resolve(configured.trim());
  return path.join(resolveBridgeHome(), 'teams.json');
}

export async function syncTeamRegistry(env = process.env) {
  const spaceDir = currentAccioSpaceDir();
  if (!spaceDir) throw new Error('Accio space directory not found');
  const teamsDir = path.join(spaceDir, 'conversations', 'team');
  const teams = [];

  for (const file of fs.existsSync(teamsDir) ? fs.readdirSync(teamsDir) : []) {
    if (!file.endsWith('.json') || file.includes('.seq') || file.includes('.branch')) continue;
    const data = readJson(path.join(teamsDir, file));
    if (data?.type !== 'team' || !data.metadata?.teamName) continue;
    const members = (data.metadata.members ?? [])
      .filter((member) => member?.isAgent !== false && member?.id)
      .map((member) => ({
        agent_id: member.id,
        name: member.name ?? member.id,
        role: member.role ?? 'member',
        status: member.status ?? null
      }));
    if (!members.length) continue;
    const lead = members.find((member) => member.role === 'owner') ?? members[0];
    teams.push({
      team_id: data.id,
      name: data.metadata.teamName,
      description: data.metadata.templateSummary ?? '',
      mode: data.metadata.mode ?? null,
      members,
      member_ids: members.map((member) => member.agent_id),
      lead_agent_id: lead.agent_id,
      updated_at: data.updatedAt ?? data.ts ?? null,
      source: 'team_conversation'
    });
  }

  teams.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  const registry = {
    schema_version: 1,
    synced_at: new Date().toISOString(),
    space_dir: spaceDir,
    teams
  };
  const cache = teamsCachePath(env);
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  fs.writeFileSync(cache, JSON.stringify(registry, null, 2), 'utf8');
  return registry;
}

export async function loadTeamRegistry({ refresh = false, env = process.env } = {}) {
  const cache = teamsCachePath(env);
  const cached = readJson(cache);
  if (!refresh && cached?.teams) {
    const age = Date.now() - Date.parse(cached.synced_at ?? 0);
    if (Number.isFinite(age) && age >= 0 && age < CACHE_MAX_AGE_MS) return cached;
  }
  try {
    return await syncTeamRegistry(env);
  } catch (error) {
    if (cached?.teams) return cached;
    if (debugEnabled()) {
      process.stderr.write(`[teams] sync failed: ${error?.message ?? error}\n`);
    }
    throw error;
  }
}

export function findTeam(registry, value) {
  const needle = normalize(value);
  if (!needle) return null;
  return (
    registry?.teams?.find(
      (team) => normalize(team.team_id) === needle || normalize(team.name) === needle
    ) ?? null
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

function scoreTeam(query, team) {
  const q = normalize(query);
  if (!q) return { score: 0, reasons: [] };
  const reasons = [];
  let score = 0;
  const names = [team.name, team.team_id].filter(Boolean);
  for (const name of names) {
    const n = normalize(name);
    if (!n) continue;
    if (q === n) {
      score += 10_000;
      reasons.push(`exact:${name}`);
    } else if (q.includes(n)) {
      score += 1_200 + n.length * 10;
      reasons.push(`name-in-query:${name}`);
    }
  }
  for (const member of team.members ?? []) {
    const n = normalize(member.name);
    if (n.length >= 2 && q.includes(n)) {
      score += 80;
      reasons.push(`member:${member.name}`);
    }
  }
  let hits = 0;
  for (const gram of ngrams(`${team.name} ${team.description ?? ''}`, 2, 4)) {
    if (q.includes(gram)) {
      hits += 1;
      score += hits <= 20 ? 10 : 0;
    }
  }
  if (hits) reasons.push(`ngram:${hits}`);
  return { score, reasons: reasons.slice(0, 8) };
}

export function resolveTeams(query, registry, { limit = 5 } = {}) {
  const candidates = (registry?.teams ?? [])
    .map((team) => {
      const { score, reasons } = scoreTeam(query, team);
      return { ...team, score, match_reasons: reasons };
    })
    .filter((team) => team.score > 0)
    .sort((a, b) => b.score - a.score || (b.updated_at ?? 0) - (a.updated_at ?? 0))
    .slice(0, limit);
  const top = candidates[0] ?? null;
  const second = candidates[1] ?? null;
  const strong = Boolean(
    top?.match_reasons?.some(
      (reason) =>
        reason.startsWith('exact:') ||
        (reason.startsWith('name-in-query:') &&
          reason.slice('name-in-query:'.length).length >= 4)
    )
  );
  const confident =
    Boolean(top) &&
    strong &&
    top.score >= 500 &&
    (!second || top.score - second.score >= 100);
  return {
    candidates,
    recommended: confident ? top : null,
    ambiguous: Boolean(top) && !confident,
    strong_name_match: strong,
    reason: confident
      ? 'High-confidence team name match.'
      : top
        ? 'No exact/strong team name match; ask the user to choose a team_id.'
        : 'No matching existing team.'
  };
}

export function publicTeam(team) {
  if (!team) return null;
  return {
    team_id: team.team_id,
    name: team.name,
    description: team.description,
    mode: team.mode,
    lead_agent_id: team.lead_agent_id,
    member_ids: team.member_ids,
    members: team.members,
    updated_at: team.updated_at,
    score: team.score,
    match_reasons: team.match_reasons
  };
}
