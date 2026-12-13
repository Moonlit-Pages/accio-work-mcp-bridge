import { findExpert, publicExpert, resolveExperts } from './experts.js';
import { findTeam, publicTeam, resolveTeams } from './teams.js';

const DOMAIN_SIGNALS = {
  seo: ['seo', '搜索排名', '关键词排名', '关键词', '流量'],
  listing: ['发品', '上架', 'listing', '发布商品', '商品发布'],
  design: ['设计', '图片', '主图', '详情页设计', '视觉', '海报'],
  data: ['数据分析', '数据', '报表', '统计'],
  research: ['调研', '研究', '市场机会', '趋势', '行业'],
  sourcing: ['采购', '供应商', '寻源'],
  reception: ['询盘', '谈单', '接待', '回复买家'],
  site: ['建站', '网站', '网页']
};

const DOMAIN_AGENT_TYPES = {
  seo: 'seo-geo-toolkit',
  listing: 'alibaba-com-seller-assistant',
  design: 'design_expert',
  data: 'data-analytics-reporter',
  research: 'industry-opportunity-assistant',
  sourcing: 'accio-com-buyer-assistant',
  reception: 'alibaba-com-reception-assistant',
  site: 'site-builder'
};

const AGENT_TYPE_DOMAINS = Object.fromEntries(
  Object.entries(DOMAIN_AGENT_TYPES).map(([domain, type]) => [type, domain])
);

function normalize(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[\s\-_/\\.,:;|()[\]{}<>"'`]+/g, '')
    .trim();
}

function detectDomains(query) {
  const q = normalize(query);
  const domains = [];
  for (const [domain, signals] of Object.entries(DOMAIN_SIGNALS)) {
    if (signals.some((signal) => q.includes(normalize(signal)))) domains.push(domain);
  }
  return domains;
}

function teamCoverage(team, domains, expertById) {
  const covered = new Set();
  for (const member of team.members ?? []) {
    const expert = expertById.get(member.agent_id);
    const domain = AGENT_TYPE_DOMAINS[expert?.agent_type];
    if (domain && domains.includes(domain)) covered.add(domain);
  }
  return covered;
}

function expertsForDomains(domains, expertRegistry, expertCandidates) {
  const byType = new Map(
    (expertRegistry?.experts ?? []).map((expert) => [expert.agent_type, expert])
  );
  const chosen = [];
  const seen = new Set();
  for (const domain of domains) {
    const type = DOMAIN_AGENT_TYPES[domain];
    const expert = type ? byType.get(type) : null;
    if (expert && !seen.has(expert.expert_id)) {
      chosen.push(expert);
      seen.add(expert.expert_id);
    }
  }
  for (const candidate of expertCandidates ?? []) {
    if (chosen.length >= 4) break;
    if (!seen.has(candidate.expert_id)) {
      chosen.push(candidate);
      seen.add(candidate.expert_id);
    }
  }
  return chosen;
}

function newTeamSuggestion(query, domains, expertRegistry, expertCandidates, teamName) {
  const members = expertsForDomains(domains, expertRegistry, expertCandidates);
  if (members.length < 2) return null;
  const lead = members[0];
  return {
    name: teamName || `Bridge team: ${String(query).trim().slice(0, 60)}`,
    lead_agent_id: lead.expert_id,
    agent_ids: members.map((member) => member.expert_id),
    members: members.map(publicExpert),
    rationale:
      'The task spans multiple capabilities and no existing team covers enough of them; create a new team with these members.'
  };
}

function explicitNewTeam(query, expertRegistry, teamName, agentIds) {
  const members = (agentIds ?? [])
    .map((id) => findExpert(expertRegistry, id))
    .filter(Boolean);
  if (members.length < 2) return null;
  const lead = members[0];
  return {
    name: teamName || `Bridge team: ${String(query).trim().slice(0, 60)}`,
    lead_agent_id: lead.expert_id,
    agent_ids: members.map((member) => member.expert_id),
    members: members.map(publicExpert),
    rationale: 'Explicit new-team members supplied by the caller.'
  };
}

/**
 * Decide between a single expert, an existing team's composition, or a new team.
 * This is a recommendation engine, not an automatic authority: ambiguous
 * decisions must be confirmed by the caller/user.
 */
export function routeTask(
  {
    query,
    expert_id: expertId,
    team_id: teamId,
    team_name: teamName,
    team_agent_ids: teamAgentIds,
    force_mode: forceMode
  },
  { expertRegistry, teamRegistry }
) {
  const domains = detectDomains(query);
  const expertRes = resolveExperts(query, expertRegistry, { limit: 6 });
  const teamRes = resolveTeams(query, teamRegistry, { limit: 6 });
  const expertById = new Map(
    (expertRegistry?.experts ?? []).map((expert) => [expert.expert_id, expert])
  );

  const result = {
    decision: 'ambiguous',
    expert: null,
    team: null,
    new_team: null,
    domains,
    ambiguous: true,
    reason: 'Insufficient evidence; ask the user to choose an expert or team.',
    candidates: {
      experts: expertRes.candidates.map(publicExpert),
      teams: teamRes.candidates.map(publicTeam)
    }
  };

  if (expertId) {
    const expert = findExpert(expertRegistry, expertId);
    if (!expert) {
      return { ...result, reason: `Expert '${expertId}' is not installed.` };
    }
    if (teamId || teamAgentIds?.length) {
      return { ...result, reason: 'Cannot combine expert_id with a team selection.' };
    }
    return {
      ...result,
      decision: 'expert',
      expert: publicExpert(expert),
      ambiguous: false,
      reason: 'Explicit expert_id.'
    };
  }

  if (teamId) {
    const team = findTeam(teamRegistry, teamId);
    if (!team) {
      return { ...result, reason: `Team '${teamId}' is not installed.` };
    }
    return {
      ...result,
      decision: 'existing_team',
      team: publicTeam(team),
      ambiguous: false,
      reason: 'Explicit team_id; reuse the team composition in a new team session.'
    };
  }

  if (teamAgentIds?.length) {
    const suggestion = explicitNewTeam(query, expertRegistry, teamName, teamAgentIds);
    if (!suggestion) {
      return { ...result, reason: 'A new team needs at least two installed experts.' };
    }
    return {
      ...result,
      decision: 'new_team',
      new_team: suggestion,
      ambiguous: false,
      reason: 'Explicit team_agent_ids.'
    };
  }

  if (teamName) {
    const team = findTeam(teamRegistry, teamName);
    if (team) {
      return {
        ...result,
        decision: 'existing_team',
        team: publicTeam(team),
        ambiguous: false,
        reason: 'Explicit team_name matches an installed team.'
      };
    }
    const suggestion = newTeamSuggestion(query, domains, expertRegistry, expertRes.candidates, teamName);
    if (suggestion) {
      return {
        ...result,
        decision: 'new_team',
        new_team: suggestion,
        ambiguous: false,
        reason: 'team_name was not found; proposed a new team with matching experts.'
      };
    }
  }

  if (forceMode === 'expert') {
    if (expertRes.recommended) {
      return {
        ...result,
        decision: 'expert',
        expert: publicExpert(expertRes.recommended),
        ambiguous: false,
        reason: 'force_mode=expert and a strong expert name match.'
      };
    }
    return { ...result, reason: 'force_mode=expert but no strong expert match.' };
  }

  if (forceMode === 'existing_team') {
    if (teamRes.recommended) {
      return {
        ...result,
        decision: 'existing_team',
        team: publicTeam(teamRes.recommended),
        ambiguous: false,
        reason: 'force_mode=existing_team and a strong team name match.'
      };
    }
    return { ...result, reason: 'force_mode=existing_team but no strong team match.' };
  }

  if (forceMode === 'new_team') {
    const suggestion = newTeamSuggestion(query, domains, expertRegistry, expertRes.candidates, teamName);
    if (suggestion) {
      return {
        ...result,
        decision: 'new_team',
        new_team: suggestion,
        ambiguous: false,
        reason: 'force_mode=new_team.'
      };
    }
    return { ...result, reason: 'force_mode=new_team but fewer than two matching experts.' };
  }

  // An exact/strong team name wins over a single expert.
  if (teamRes.recommended) {
    return {
      ...result,
      decision: 'existing_team',
      team: publicTeam(teamRes.recommended),
      ambiguous: false,
      reason: 'Strong team name match.'
    };
  }

  // A multi-capability task should go to a team even if one expert name matches.
  if (domains.length >= 2) {
    let best = null;
    let bestCoverage = 0;
    for (const team of teamRegistry?.teams ?? []) {
      const coverage = teamCoverage(team, domains, expertById);
      if (coverage.size > bestCoverage) {
        best = team;
        bestCoverage = coverage.size;
      }
    }
    const needed = Math.min(3, domains.length);
    if (best && bestCoverage >= needed) {
      return {
        ...result,
        decision: 'existing_team',
        team: publicTeam(best),
        ambiguous: false,
        reason: `Existing team covers ${bestCoverage}/${domains.length} detected capabilities.`
      };
    }
    const suggestion = newTeamSuggestion(query, domains, expertRegistry, expertRes.candidates);
    if (suggestion) {
      return {
        ...result,
        decision: 'new_team',
        new_team: suggestion,
        ambiguous: false,
        reason: `No existing team covers ${needed}/${domains.length} detected capabilities; create a new team.`
      };
    }
  }

  if (expertRes.recommended) {
    return {
      ...result,
      decision: 'expert',
      expert: publicExpert(expertRes.recommended),
      ambiguous: false,
      reason: 'Strong expert name match and no team/multi-capability match.'
    };
  }

  return result;
}
