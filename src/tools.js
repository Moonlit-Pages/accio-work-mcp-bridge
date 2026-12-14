import fs from 'node:fs';

import {
  DEFAULT_LEASE_SECONDS,
  MAX_LEASE_SECONDS,
  MIN_LEASE_SECONDS,
  SERVER_NAME,
  STATUSES,
  TERMINAL_STATUSES,
  VERSION,
  byteLength,
  clampInt,
  sleep,
  toIso
} from './config.js';
import { fail } from './errors.js';
import { dispatchTask } from './dispatch.js';
import { normalizeDelivery, validateDelivery } from './delivery.js';
import { recordLesson } from './governance.js';
import {
  analyzePattern,
  collectPatternTasks,
  discoverPatterns,
  requirePatternKey,
  requireUserId
} from './recurring.js';
import { createAutomationAdapter } from './automation-adapter.js';
import {
  findExpert,
  loadExpertRegistry,
  publicExpert,
  resolveExperts
} from './experts.js';
import { findTeam, loadTeamRegistry, publicTeam, resolveTeams } from './teams.js';
import { routeTask } from './router.js';
import { listInstalledAccioCapabilities, readAccioSession } from './accio-catalog.js';

const MAX_RESULT_BYTES = (() => {
  const configured = Number(process.env.ACCIO_BRIDGE_MAX_RESULT_BYTES);
  return Number.isFinite(configured) && configured > 0 ? Math.trunc(configured) : 8 * 1024 * 1024;
})();
const READY_STATUSES = new Set(['submitted', 'approved', 'rejected', 'failed', 'cancelled']);

function asArgs(args) {
  if (args === undefined || args === null) return {};
  if (typeof args !== 'object' || Array.isArray(args)) {
    fail('INVALID_ARGUMENT', 'Tool arguments must be a JSON object');
  }
  return args;
}

function readString(args, name, options = {}) {
  const value = args[name];
  if (value === undefined || value === null) {
    if (options.required) fail('INVALID_ARGUMENT', `${name} is required`);
    return options.default;
  }
  if (typeof value !== 'string') {
    fail('INVALID_ARGUMENT', `${name} must be a string`);
  }
  const trimmed = options.trim === false ? value : value.trim();
  if (options.required && trimmed === '') {
    fail('INVALID_ARGUMENT', `${name} must not be empty`);
  }
  if (options.maxLength && trimmed.length > options.maxLength) {
    fail('INVALID_ARGUMENT', `${name} is longer than ${options.maxLength} characters`);
  }
  return trimmed;
}

function readOptionalString(args, name, maxLength) {
  return readString(args, name, { required: false, maxLength });
}

function readInteger(args, name, options = {}) {
  const value = args[name];
  if (value === undefined || value === null) return options.default;
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    fail('INVALID_ARGUMENT', `${name} must be an integer`);
  }
  if (options.min !== undefined && n < options.min) {
    fail('INVALID_ARGUMENT', `${name} must be >= ${options.min}`);
  }
  if (options.max !== undefined && n > options.max) {
    fail('INVALID_ARGUMENT', `${name} must be <= ${options.max}`);
  }
  return n;
}

function readBoolean(args, name, defaultValue = false) {
  const value = args[name];
  if (value === undefined || value === null) return defaultValue;
  if (typeof value !== 'boolean') fail('INVALID_ARGUMENT', `${name} must be a boolean`);
  return value;
}

function readObject(args, name) {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    fail('INVALID_ARGUMENT', `${name} must be an object`);
  }
  return value;
}

function readArtifacts(args) {
  const value = args.artifacts;
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail('INVALID_ARGUMENT', 'artifacts must be an array');
  return value.map((item, index) => {
    if (typeof item === 'string') return { path: item };
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      fail('INVALID_ARGUMENT', `artifacts[${index}] must be a string or an object`);
    }
    return item;
  });
}

function readArray(args, name) {
  const value = args[name];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail('INVALID_ARGUMENT', `${name} must be an array`);
  return value;
}

function normalizeRisk(value) {
  const risk = value ?? 'write';
  if (!['read_only', 'write', 'publish', 'destructive'].includes(risk)) {
    fail('INVALID_ARGUMENT', 'risk must be read_only, write, publish or destructive');
  }
  return risk;
}

function normalizePhase(value) {
  const phase = value ?? 'single';
  if (!['single', 'draft', 'publish', 'verify'].includes(phase)) {
    fail('INVALID_ARGUMENT', 'phase must be single, draft, publish or verify');
  }
  return phase;
}

function validatePublicationForTask(task, publication, options = {}) {
  const required = options.required !== false;
  const requiresPublication = Boolean(
    task.publish_required ||
      task.phase === 'publish' ||
      ['publish', 'destructive'].includes(task.risk)
  );
  if (task.phase === 'draft' && publication) {
    fail(
      'PUBLICATION_NOT_ALLOWED_IN_DRAFT',
      'Draft phase must not submit publication evidence; publish in a separate publish task.',
      { task_id: task.id, phase: task.phase }
    );
  }
  if (!requiresPublication || !publication) {
    if (requiresPublication && required) {
      fail('PUBLICATION_EVIDENCE_REQUIRED', 'Structured publication evidence is required', {
        task_id: task.id,
        phase: task.phase ?? 'single',
        publish_required: Boolean(task.publish_required)
      });
    }
    return publication;
  }
  if (typeof publication !== 'object' || Array.isArray(publication)) {
    fail('PUBLICATION_EVIDENCE_REQUIRED', 'Structured publication evidence is required', {
      task_id: task.id,
      phase: task.phase ?? 'single',
      publish_required: Boolean(task.publish_required)
    });
  }
  const missing = [];
  const tool = publication.tool ?? publication.publish_tool;
  const outcome = publication.result ?? publication.publish_result;
  if (typeof tool !== 'string' || tool.trim() === '') missing.push('tool');
  if (typeof outcome !== 'string' || outcome.trim() === '') missing.push('result');
  const readback =
    publication.readback && typeof publication.readback === 'object' && !Array.isArray(publication.readback)
      ? publication.readback
      : null;
  if (!readback) missing.push('readback');
  else {
    const at = readback.readback_at ?? readback.readbackAt;
    if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) missing.push('readback.readback_at');
    if (Object.keys(readback).length === 0) missing.push('readback.evidence');
  }
  if (task.metadata?.product_id && readback) {
    if (readback.productDescType === undefined && readback.product_desc_type === undefined) {
      missing.push('readback.productDescType');
    }
    if (readback.isAiEdit === undefined && readback.is_ai_edit === undefined) {
      missing.push('readback.isAiEdit');
    }
  }
  if (missing.length > 0) {
    fail('PUBLICATION_EVIDENCE_REQUIRED', 'Publication evidence is incomplete', {
      task_id: task.id,
      missing
    });
  }
  return publication;
}

function validateTaskDelivery(store, taskId, artifacts, deliveryMetadata) {
  const task = store.getTask(taskId);
  if (!task) fail('TASK_NOT_FOUND', `Task '${taskId}' does not exist`);
  const policy = task.delivery?.policy ?? { kind: task.delivery?.kind ?? 'text' };
  const validation = validateDelivery({
    delivery: policy,
    artifacts,
    deliveryMetadata
  });
  if (!validation.ok) {
    fail('DELIVERY_POLICY_VIOLATION', 'Delivery does not satisfy the task delivery policy', {
      task_id: taskId,
      delivery_kind: task.delivery?.kind ?? 'text',
      issues: validation.issues
    });
  }
  return { task, validation };
}

function parseDueAt(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') fail('INVALID_ARGUMENT', 'due_at must be an ISO-8601 string');
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) fail('INVALID_ARGUMENT', 'due_at is not a valid ISO-8601 date');
  return ms;
}

function resultSize(result, summary, artifacts) {
  return byteLength(result) + byteLength(summary) + byteLength(artifacts);
}

function publicSummary(extra = {}) {
  return {
    ok: true,
    bridge: SERVER_NAME,
    version: VERSION,
    ...extra
  };
}

function defaultSchedule() {
  return { kind: 'cron', expr: '0 9 * * *', tz: 'Asia/Shanghai' };
}

function normalizeSchedule(input) {
  if (input === undefined || input === null) return defaultSchedule();
  if (typeof input !== 'object' || Array.isArray(input)) {
    fail('INVALID_ARGUMENT', 'schedule must be an object');
  }
  const kind = input.kind ?? 'cron';
  if (kind === 'at') {
    const atMs = Number(input.atMs ?? input.at_ms);
    if (!Number.isFinite(atMs) || atMs <= Date.now()) {
      fail('INVALID_ARGUMENT', 'schedule.atMs must be a future epoch millisecond value');
    }
    return { kind: 'at', atMs };
  }
  if (kind === 'every') {
    const everyMs = Number(input.everyMs ?? input.every_ms);
    if (!Number.isFinite(everyMs) || everyMs < 60_000) {
      fail('INVALID_ARGUMENT', 'schedule.everyMs must be at least 60000');
    }
    return { kind: 'every', everyMs };
  }
  if (kind === 'cron') {
    const expr = readOptionalString(input, 'expr', 200);
    if (!expr || expr.trim() === '') fail('INVALID_ARGUMENT', 'schedule.expr is required for cron');
    return {
      kind: 'cron',
      expr: expr.trim(),
      ...(readOptionalString(input, 'tz', 100)
        ? { tz: readOptionalString(input, 'tz', 100) }
        : {})
    };
  }
  fail('INVALID_ARGUMENT', 'schedule.kind must be at, every or cron');
}

function scheduleIsRecurring(schedule) {
  return schedule.kind === 'every' || schedule.kind === 'cron';
}

function normalizeNamedRequest(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && value.trim() !== '') return { name: value.trim() };
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  fail('INVALID_ARGUMENT', 'skill/plugin must be a string or object');
}

function defaultAutomationPrompt(userId, patternKey) {
  return `Recurring Accio task pattern "${patternKey}" for user "${userId}". Claim the next pending bridge task with metadata.pattern_key="${patternKey}" and metadata.user_id="${userId}", then execute it with the established workflow. Report progress and submit evidence. Do not create or review tasks.`;
}

export function buildTools(store) {
  const tools = [];
  const automationAdapter = createAutomationAdapter(process.env);

  // ---------------------------------------------------------------------------
  // Orchestrator tools (OpenCode / Codex)
  // ---------------------------------------------------------------------------

  tools.push({
    name: 'accio_route_task',
    title: 'Choose expert or expert team',
    description:
      'Decide whether a task should go to one installed expert, an existing Accio expert team, or a newly composed team. Uses exact/strong name matches and multi-capability signals; returns an explicit decision with candidate IDs. Ambiguous decisions must be confirmed by the user.',
    annotations: {
      title: 'Choose expert or expert team',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: {
          type: 'string',
          minLength: 1,
          description: 'Task title plus goal, platform, required capabilities and deliverables.'
        },
        expert_id: {
          type: 'string',
          description: 'Force a specific installed expert (from accio_resolve_expert).'
        },
        team_id: {
          type: 'string',
          description: 'Force a specific existing team (from teams list).'
        },
        team_name: {
          type: 'string',
          description: 'Exact existing team name, or the name for a proposed new team.'
        },
        team_agent_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Explicit member agent IDs for a new team (at least two installed experts).'
        },
        force_mode: {
          type: 'string',
          enum: ['auto', 'expert', 'existing_team', 'new_team'],
          default: 'auto'
        },
        refresh: { type: 'boolean', default: false }
      },
      required: ['query']
    },
    async handler(args) {
      const input = asArgs(args);
      const query = readString(input, 'query', { required: true });
      const refresh = readBoolean(input, 'refresh');
      let expertRegistry;
      let teamRegistry;
      try {
        [expertRegistry, teamRegistry] = await Promise.all([
          loadExpertRegistry({ refresh }),
          loadTeamRegistry({ refresh })
        ]);
      } catch (error) {
        fail('EXPERT_REGISTRY_UNAVAILABLE', String(error?.message ?? error), {
          hint: 'Run `node src/cli.js experts sync` and `node src/cli.js teams sync`.'
        });
      }

      const teamAgentIds = Array.isArray(input.team_agent_ids)
        ? input.team_agent_ids.filter((id) => typeof id === 'string' && id.trim())
        : [];
      if (teamAgentIds.length) {
        const missing = teamAgentIds.filter((id) => !findExpert(expertRegistry, id));
        if (missing.length) {
          fail('EXPERT_NOT_FOUND', `Unknown new-team member(s): ${missing.join(', ')}`);
        }
        if (teamAgentIds.length < 2) {
          fail('INVALID_ARGUMENT', 'A new team requires at least two installed experts');
        }
      }

      const result = routeTask(
        {
          query,
          expert_id: readOptionalString(input, 'expert_id'),
          team_id: readOptionalString(input, 'team_id'),
          team_name: readOptionalString(input, 'team_name'),
          team_agent_ids: teamAgentIds,
          force_mode: readOptionalString(input, 'force_mode') ?? 'auto'
        },
        { expertRegistry, teamRegistry }
      );

      return publicSummary({
        query,
        ...result,
        registry: {
          experts: expertRegistry.experts?.length ?? 0,
          teams: teamRegistry.teams?.length ?? 0,
          synced_at: expertRegistry.synced_at
        }
      });
    }
  });

  tools.push({
    name: 'accio_resolve_expert',
    title: 'Resolve the right Accio expert',
    description:
      'Rank installed Accio experts for a task description using the locally synced expert registry. Returns candidates with expert_id, name, agent_type, skills and match reasons. If ambiguous, ask the user to choose; do not guess. Use the chosen expert_id in accio_submit_task.',
    annotations: {
      title: 'Resolve the right Accio expert',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: {
          type: 'string',
          minLength: 1,
          description:
            'Task title plus the key goal, platform, artifact and constraints. Include Chinese/English domain terms when they matter.'
        },
        limit: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
        refresh: {
          type: 'boolean',
          default: false,
          description: 'Re-sync installed experts from the current Accio space before ranking.'
        }
      },
      required: ['query']
    },
    async handler(args) {
      const input = asArgs(args);
      const query = readString(input, 'query', { required: true });
      const limit = readInteger(input, 'limit', { min: 1, max: 10, default: 5 });
      const refresh = readBoolean(input, 'refresh');
      let registry;
      try {
        registry = await loadExpertRegistry({ refresh });
      } catch (error) {
        fail('EXPERT_REGISTRY_UNAVAILABLE', String(error?.message ?? error), {
          hint: 'Run `node src/cli.js experts sync` on the desktop.'
        });
      }
      if (!registry.experts?.length) {
        fail('EXPERT_REGISTRY_EMPTY', 'No installed Accio experts found', {
          hint: 'Run `node src/cli.js experts sync` on the desktop.'
        });
      }
      const result = resolveExperts(query, registry, { limit });
      return publicSummary({
        query,
        recommended: publicExpert(result.recommended),
        ambiguous: result.ambiguous,
        strong_name_match: result.strongNameMatch,
        reason: result.reason,
        candidates: result.candidates.map(publicExpert),
        registry: {
          synced_at: registry.synced_at,
          count: registry.experts.length,
          space_dir: registry.space_dir
        }
      });
    }
  });

  tools.push({
    name: 'accio_submit_task',
    title: 'Submit task to Accio Work',
    description:
      'Create a task for the Accio Work worker in the shared local queue. Provide complete, self-contained instructions: the worker cannot see this conversation. Include the workspace path, expected output format and acceptance criteria. Returns a task_id used by all other calls.',
    annotations: {
      title: 'Submit task to Accio Work',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 300, description: 'Short task title.' },
        instructions: {
          type: 'string',
          minLength: 1,
          description:
            'Full task brief, including context, exact deliverable, constraints and what to verify. The worker sees only this text plus acceptance_criteria.'
        },
        acceptance_criteria: {
          type: 'string',
          description: 'Concrete, checkable criteria the independent reviewer will use.'
        },
        workspace: {
          type: 'string',
          description: 'Absolute path on this PC where the worker should operate.'
        },
        priority: {
          type: 'integer',
          minimum: 0,
          maximum: 100,
          default: 50,
          description: 'Higher priority is claimed first.'
        },
        parent_id: {
          type: 'string',
          description: 'Parent task id when this is a follow-up or rework task.'
        },
        expert_id: {
          type: 'string',
          description:
            'Installed Accio agent id from accio_resolve_expert (for example MID-...). Exact; never guess.'
        },
        expert_name: {
          type: 'string',
          description:
            'Exact installed expert name as an alternative to expert_id. Resolved against the local registry.'
        },
        required_skill: {
          type: 'string',
          description:
            'Exact skill identifier the worker must use, when the user named one. Preserved verbatim in metadata and the task brief.'
        },
        team_id: {
          type: 'string',
          description:
            'Existing Accio expert-team id (team conversation id) from accio_route_task. Cannot be combined with expert_id.'
        },
        team_name: {
          type: 'string',
          description: 'Exact existing team name, or the name for a new team.'
        },
        team_agent_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Member agent IDs for a new team (at least two installed experts).'
        },
        team_lead_agent_id: {
          type: 'string',
          description: 'Optional lead agent id for a new team; defaults to the first member.'
        },
        due_at: {
          type: 'string',
          description: 'Optional ISO-8601 deadline, for example 2026-12-31T18:00:00+08:00.'
        },
        metadata: {
          type: 'object',
          description: 'Small JSON object for trace ids, repo, branch or other labels.'
        },
        delivery: {
          type: 'object',
          additionalProperties: false,
          description:
            'Delivery policy. text (default), images, or video_frames. Video tasks must deliver extracted images plus frame metadata; raw video artifacts are rejected.',
          properties: {
            kind: { type: 'string', enum: ['text', 'images', 'video_frames'], default: 'text' },
            frame_count: { type: 'integer', minimum: 1, maximum: 120, default: 6 },
            frame_format: { type: 'string', enum: ['jpg', 'jpeg', 'png', 'webp'], default: 'jpg' },
            metadata_required: { type: 'boolean', default: true },
            min_images: { type: 'integer', minimum: 1, maximum: 50, default: 1 }
          }
        },
        risk: {
          type: 'string',
          enum: ['read_only', 'write', 'publish', 'destructive'],
          default: 'write'
        },
        phase: {
          type: 'string',
          enum: ['single', 'draft', 'publish', 'verify'],
          default: 'single'
        },
        publish_required: { type: 'boolean', default: false },
        approved_task_id: {
          type: 'string',
          description: 'For phase=publish: the approved draft task id.'
        },
        idempotency_key: {
          type: 'string',
          description: 'Optional unique key. Re-submitting with the same key returns the existing task.'
        },
        actor: {
          type: 'string',
          default: 'opencode',
          description: 'Who is submitting the task.'
        }
      },
      required: ['title', 'instructions']
    },
    async handler(args) {
      const input = asArgs(args);
      const title = readString(input, 'title', { required: true, maxLength: 300 });
      const instructions = readString(input, 'instructions', { required: true });
      const acceptanceCriteria = readOptionalString(input, 'acceptance_criteria');
      const workspace = readOptionalString(input, 'workspace');
      const priority = readInteger(input, 'priority', { min: 0, max: 100, default: 50 });
      const parentId = readOptionalString(input, 'parent_id');
      const dueAt = parseDueAt(input.due_at);
      const metadata = readObject(input, 'metadata');
      const delivery = normalizeDelivery(readObject(input, 'delivery'));
      const phase = normalizePhase(input.phase);
      const risk = normalizeRisk(input.risk ?? (phase === 'publish' ? 'publish' : 'write'));
      let publishRequired = readBoolean(input, 'publish_required');
      if (['publish', 'destructive'].includes(risk)) publishRequired = true;
      let approvedTaskId = readOptionalString(input, 'approved_task_id') ?? parentId ?? null;
      if (phase === 'publish') {
        if (!approvedTaskId) {
          fail('INVALID_ARGUMENT', 'phase=publish requires approved_task_id or parent_id');
        }
        const approvedTask = store.getTask(approvedTaskId);
        if (!approvedTask) {
          fail('TASK_NOT_FOUND', `Approved draft task '${approvedTaskId}' does not exist`);
        }
        if (approvedTask.status !== 'approved') {
          fail(
            'PUBLISH_PARENT_NOT_APPROVED',
            `Publish phase requires an approved parent task (status=${approvedTask.status}).`,
            { approved_task_id: approvedTask.id, status: approvedTask.status }
          );
        }
        if ((approvedTask.phase ?? 'single') !== 'draft') {
          fail(
            'PUBLISH_PARENT_NOT_APPROVED',
            `Publish phase requires a draft-phase parent (phase=${approvedTask.phase ?? 'single'}).`,
            { approved_task_id: approvedTask.id, phase: approvedTask.phase ?? 'single' }
          );
        }
        approvedTaskId = approvedTask.id;
        publishRequired = true;
      }
      if (phase === 'draft' && publishRequired) {
        fail('INVALID_ARGUMENT', 'phase=draft cannot set publish_required=true');
      }
      if (risk === 'read_only' && publishRequired) {
        fail('INVALID_ARGUMENT', 'read_only tasks cannot require publication');
      }
      const idempotencyKey = readOptionalString(input, 'idempotency_key', 200);
      const actor = readOptionalString(input, 'actor') ?? 'opencode';
      const expertId = readOptionalString(input, 'expert_id');
      const expertName = readOptionalString(input, 'expert_name');
      const requiredSkill = readOptionalString(input, 'required_skill');
      const teamId = readOptionalString(input, 'team_id');
      const teamName = readOptionalString(input, 'team_name');
      const teamAgentIds = Array.isArray(input.team_agent_ids)
        ? input.team_agent_ids.filter((id) => typeof id === 'string' && id.trim())
        : [];
      const teamLeadAgentId = readOptionalString(input, 'team_lead_agent_id');

      let expert = null;
      let team = null;

      if (expertId || expertName) {
        let registry;
        try {
          registry = await loadExpertRegistry();
        } catch (error) {
          fail('EXPERT_REGISTRY_UNAVAILABLE', String(error?.message ?? error), {
            hint: 'Run `node src/cli.js experts sync` on the desktop.'
          });
        }
        expert = findExpert(registry, expertId ?? expertName);
        if (!expert) {
          fail(
            'EXPERT_NOT_FOUND',
            `No installed Accio expert matches '${expertId ?? expertName}'`,
            {
              requested: expertId ?? expertName,
              hint: 'Call accio_resolve_expert and use the exact expert_id.'
            }
          );
        }
      }

      if (teamId) {
        let teamRegistry;
        try {
          teamRegistry = await loadTeamRegistry();
        } catch (error) {
          fail('TEAM_REGISTRY_UNAVAILABLE', String(error?.message ?? error), {
            hint: 'Run `node src/cli.js teams sync` on the desktop.'
          });
        }
        team = findTeam(teamRegistry, teamId);
        if (!team) {
          fail('TEAM_NOT_FOUND', `No installed Accio team matches '${teamId}'`, {
            requested: teamId,
            hint: 'Call accio_route_task and use the exact team_id.'
          });
        }
      } else if (teamAgentIds.length) {
        if (teamAgentIds.length < 2) {
          fail('INVALID_ARGUMENT', 'A new team requires at least two installed experts');
        }
        let registry;
        try {
          registry = await loadExpertRegistry();
        } catch (error) {
          fail('EXPERT_REGISTRY_UNAVAILABLE', String(error?.message ?? error));
        }
        const members = teamAgentIds.map((id) => findExpert(registry, id));
        const missing = teamAgentIds.filter((_, index) => !members[index]);
        if (missing.length) {
          fail('EXPERT_NOT_FOUND', `Unknown new-team member(s): ${missing.join(', ')}`);
        }
        if (teamLeadAgentId && !members.some((member) => member.expert_id === teamLeadAgentId)) {
          fail('INVALID_ARGUMENT', 'team_lead_agent_id must be one of team_agent_ids');
        }
        team = {
          team_id: null,
          name: teamName ?? `Bridge team: ${title.slice(0, 60)}`,
          lead_agent_id: teamLeadAgentId ?? members[0].expert_id,
          member_ids: members.map((member) => member.expert_id),
          members: members.map((member) => ({
            agent_id: member.expert_id,
            name: member.name,
            role: member.expert_id === (teamLeadAgentId ?? members[0].expert_id) ? 'owner' : 'member'
          }))
        };
      } else if (teamName) {
        let teamRegistry;
        try {
          teamRegistry = await loadTeamRegistry();
        } catch (error) {
          fail('TEAM_REGISTRY_UNAVAILABLE', String(error?.message ?? error));
        }
        team = findTeam(teamRegistry, teamName);
        if (!team) {
          fail(
            'TEAM_NOT_FOUND',
            `No installed Accio team matches '${teamName}'; supply team_agent_ids to create a new team.`
          );
        }
      }

      if (expert && team) {
        fail('INVALID_ARGUMENT', 'Use either expert_id/expert_name or a team selection, not both');
      }

      const mergedMetadata = {
        ...(metadata ?? {}),
        ...(expert
          ? {
              expert_id: expert.expert_id,
              expert_name: expert.name,
              expert_agent_type: expert.agent_type
            }
          : {}),
        ...(team
          ? {
              team_id: team.team_id ?? null,
              team_name: team.name,
              team_lead_agent_id: team.lead_agent_id,
              team_agent_ids: team.member_ids
            }
          : {}),
        ...(requiredSkill ? { required_skill: requiredSkill } : {}),
        ...(delivery.kind !== 'text' ? { delivery } : {})
      };

      if (resultSize(instructions, acceptanceCriteria, mergedMetadata) > MAX_RESULT_BYTES) {
        fail('PAYLOAD_TOO_LARGE', `Task brief exceeds ${MAX_RESULT_BYTES} bytes`);
      }

      const created = store.createTask({
        title,
        instructions,
        acceptance_criteria: acceptanceCriteria,
        workspace,
        priority,
        parent_id: parentId,
        due_at: dueAt,
        metadata: mergedMetadata,
        idempotency_key: idempotencyKey,
        delivery_kind: delivery.kind,
        delivery_policy: delivery,
        risk,
        phase,
        publish_required: publishRequired,
        approved_task_id: approvedTaskId,
        actor
      });

      const dispatch = created.created
        ? await dispatchTask(created.task, { reason: 'task_submitted' })
        : { attempted: false, ok: true, mode: 'skipped', reason: 'deduplicated' };

      return publicSummary({
        task_id: created.task.id,
        status: created.task.status,
        created: created.created,
        deduplicated: created.deduplicated,
        task: created.task,
        expert: publicExpert(expert),
        team: publicTeam(team),
        dispatch,
        next:
          'The Accio Work worker will claim this task on its next scheduled run. Poll accio_get_status or accio_get_result.'
      });
    }
  });

  tools.push({
    name: 'accio_get_status',
    title: 'Get task status',
    description:
      'Read task state. With task_id: returns one task with progress, lease, blocked state, execution provenance, external actions, evidence, review state and its execution_report (actual tool/plugin/skill/mcp/cli items). Without task_id: returns queue counts, active workers, blocked count, execution_reports summary, pending tasks and tasks awaiting review. wait_seconds long-polls until the task changes.',
    annotations: {
      title: 'Get task status',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string', description: 'Task id. Omit for a queue summary.' },
        status: {
          description: 'Filter by one status or an array of statuses.',
          anyOf: [
            { type: 'string', enum: STATUSES },
            { type: 'array', items: { type: 'string', enum: STATUSES } }
          ]
        },
        worker: { type: 'string', description: 'Filter by claiming worker.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
        wait_seconds: {
          type: 'integer',
          minimum: 0,
          maximum: 110,
          default: 0,
          description: 'Long-poll for up to this many seconds until the task changes.'
        },
        include_events: {
          type: 'boolean',
          default: false,
          description: 'Include the event timeline for a single task.'
        }
      }
    },
    async handler(args) {
      const input = asArgs(args);
      const taskId = readOptionalString(input, 'task_id');
      if (!taskId) {
        const status = input.status;
        const worker = readOptionalString(input, 'worker');
        const limit = readInteger(input, 'limit', { min: 1, max: 100, default: 20 });
        const filtered = status !== undefined || worker;
        return publicSummary({
          queue: store.summary(),
          filter: {
            status: status ?? null,
            worker: worker ?? null
          },
          ...(filtered
            ? { tasks: store.listTasks({ status, worker, limit }) }
            : {})
        });
      }

      const waitSeconds = clampInt(input.wait_seconds ?? 0, 0, 0, 110);
      const includeEvents = readBoolean(input, 'include_events');
      let task = store.getTask(taskId);
      if (!task) fail('TASK_NOT_FOUND', `Task '${taskId}' does not exist`);

      const initialUpdatedAt = task.timestamps.updated_at;
      const deadline = Date.now() + waitSeconds * 1000;
      while (waitSeconds > 0 && Date.now() < deadline) {
        if (task.timestamps.updated_at !== initialUpdatedAt) break;
        if (TERMINAL_STATUSES.includes(task.status) || task.status === 'submitted') break;
        await sleep(750);
        task = store.getTask(taskId);
      }

      return publicSummary({
        task,
        ...(includeEvents ? { events: store.getEvents(taskId, 50) } : {}),
        waited: waitSeconds > 0
      });
    }
  });

  tools.push({
    name: 'accio_get_result',
    title: 'Get execution result',
    description:
      'Fetch the worker result (summary, markdown, artifacts, error, execution_report) for a task. Optionally long-poll until the worker submits or the task reaches a terminal state. Use this before accio_review_task.',
    annotations: {
      title: 'Get execution result',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string', description: 'Task id.' },
        wait_seconds: {
          type: 'integer',
          minimum: 0,
          maximum: 110,
          default: 0,
          description: 'Wait up to this many seconds for a result.'
        },
        include_events: { type: 'boolean', default: false }
      },
      required: ['task_id']
    },
    async handler(args) {
      const input = asArgs(args);
      const taskId = readString(input, 'task_id', { required: true });
      const waitSeconds = clampInt(input.wait_seconds ?? 0, 0, 0, 110);
      const includeEvents = readBoolean(input, 'include_events');

      let task = store.getTask(taskId);
      if (!task) fail('TASK_NOT_FOUND', `Task '${taskId}' does not exist`);

      const deadline = Date.now() + waitSeconds * 1000;
      while (!READY_STATUSES.has(task.status) && !task.late_result && Date.now() < deadline) {
        await sleep(750);
        task = store.getTask(taskId);
      }

      const ready = READY_STATUSES.has(task.status) || Boolean(task.late_result);
      return publicSummary({
        task_id: task.id,
        status: task.status,
        ready,
        result_summary: task.result_summary,
        result: task.result,
        artifacts: task.artifacts,
        delivery: task.delivery,
        late_result: task.late_result,
        late: Boolean(task.late_result),
        fallback: task.fallback,
        error: task.error,
        review: task.review,
        timestamps: task.timestamps,
        task,
        ...(includeEvents ? { events: store.getEvents(taskId, 50) } : {}),
        ...(ready
          ? {}
          : {
              hint:
                'No result yet. Check accio_get_status, or wait with a larger wait_seconds.'
            })
      });
    }
  });

  tools.push({
    name: 'accio_cancel_task',
    title: 'Cancel task',
    description:
      'Request cancellation of a pending, claimed, running or submitted task. A claimed/running task with an unexpired lease is protected: the call returns WORKER_STILL_ACTIVE unless force=true. The worker sees the cancellation on its next status check. Approved, rejected, failed and already-cancelled tasks are left unchanged.',
    annotations: {
      title: 'Cancel task',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string' },
        reason: { type: 'string', description: 'Why the task is no longer needed.' },
        actor: { type: 'string', default: 'opencode' },
        force: {
          type: 'boolean',
          default: false,
          description:
            'Cancel even when a claimed/running worker still holds an unexpired lease. Use only after confirming the worker is gone or the user explicitly cancels.'
        }
      },
      required: ['task_id']
    },
    handler(args) {
      const input = asArgs(args);
      const result = store.cancelTask({
        task_id: readString(input, 'task_id', { required: true }),
        reason: readOptionalString(input, 'reason'),
        actor: readOptionalString(input, 'actor') ?? 'opencode',
        force: readBoolean(input, 'force')
      });
      return publicSummary({ ...result, changed: result.changed });
    }
  });

  tools.push({
    name: 'accio_review_task',
    title: 'Record independent review',
    description:
      'Record the orchestrator review after checking a submitted result against acceptance criteria. The reviewer must differ from the worker. Rejecting is a normal outcome: create a follow-up task with parent_id and the review findings. This tool is an extension beyond the core 8 tools.',
    annotations: {
      title: 'Record independent review',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string' },
        verdict: { type: 'string', enum: ['approved', 'rejected'] },
        reviewer: {
          type: 'string',
          description: 'Reviewing agent identity, for example opencode. Must differ from claimed_by.'
        },
        comment: {
          type: 'string',
          description: 'Review notes. Required when rejecting; list concrete defects and expected fixes.'
        },
        checklist: {
          type: 'object',
          description: 'Optional structured checklist, for example {"tests":true,"docs":false}.'
        },
        issues: {
          type: 'array',
          description: 'Issue list for a rejected delivery. Each item may be a string or an object.',
          items: {
            anyOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  severity: { type: 'string' },
                  requirement: { type: 'string' },
                  observed: { type: 'string' },
                  expected: { type: 'string' },
                  evidence: { type: 'string' }
                }
              }
            ]
          }
        },
        evidence: {
          type: 'array',
          description: 'Evidence supporting the verdict (paths, URLs, logs, readback values).',
          items: {
            anyOf: [{ type: 'string' }, { type: 'object' }]
          }
        },
        remediation: {
          type: 'array',
          description:
            'Executable remediation actions. Required when rejecting; use concrete code/tool/skill/plugin/MCP/CLI/GitHub actions.',
          items: {
            type: 'object',
            properties: {
              action: { type: 'string' },
              kind: {
                type: 'string',
                description: 'code | tool-call | skill | plugin | mcp | cli | github | install | other'
              },
              command: { type: 'string' },
              target: { type: 'string' },
              acceptance: { type: 'string' }
            },
            required: ['action']
          }
        },
        quality: {
          type: 'object',
          description: 'Optional quality assessment, for example {score, delivery_ok, checks}.'
        },
        review_phase: {
          type: 'string',
          enum: ['draft', 'pre_publish', 'post_publish', 'final'],
          description: 'Review phase; publish tasks require post_publish.'
        }
      },
      required: ['task_id', 'verdict', 'reviewer']
    },
    handler(args) {
      const input = asArgs(args);
      const verdict = readString(input, 'verdict', { required: true });
      const comment = readOptionalString(input, 'comment');
      if (verdict === 'rejected' && (!comment || comment.trim() === '')) {
        fail('INVALID_ARGUMENT', 'comment is required when verdict is rejected');
      }
      const result = store.reviewTask({
        task_id: readString(input, 'task_id', { required: true }),
        verdict,
        reviewer: readString(input, 'reviewer', { required: true, maxLength: 120 }),
        comment,
        checklist: readObject(input, 'checklist'),
        issues: readArray(input, 'issues'),
        evidence: readArray(input, 'evidence'),
        remediation: readArray(input, 'remediation'),
        quality: readObject(input, 'quality'),
        review_phase: readOptionalString(input, 'review_phase')
      });
      return publicSummary({ ...result, task: result.task });
    }
  });

  tools.push({
    name: 'accio_request_fallback',
    title: 'Authorize OpenCode fallback',
    description:
      'Request permission for OpenCode to complete an Accio task after a rejected/failed delivery and documented remediation attempts. The bridge refuses fallback without a rejected review, executable remediation, at least one attempted remediation and evidence. Default behavior is still Accio-first.',
    annotations: {
      title: 'Authorize OpenCode fallback',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string' },
        reason: { type: 'string', description: 'Why Accio cannot complete the task after remediation.' },
        attempted_remediations: {
          type: 'array',
          description: 'What Accio already tried; each item should include action and outcome.',
          items: {
            anyOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: {
                  action: { type: 'string' },
                  result: { type: 'string' },
                  evidence: { type: 'string' }
                }
              }
            ]
          }
        },
        evidence: {
          type: 'array',
          description: 'Evidence of the failed delivery and remediation attempts.',
          items: {
            anyOf: [{ type: 'string' }, { type: 'object' }]
          }
        },
        actor: { type: 'string', default: 'opencode' }
      },
      required: ['task_id', 'reason', 'attempted_remediations', 'evidence']
    },
    handler(args) {
      const input = asArgs(args);
      const result = store.requestFallback({
        task_id: readString(input, 'task_id', { required: true }),
        reason: readString(input, 'reason', { required: true, maxLength: 4000 }),
        attempted_remediations: readArray(input, 'attempted_remediations'),
        evidence: readArray(input, 'evidence'),
        actor: readOptionalString(input, 'actor') ?? 'opencode'
      });
      return publicSummary({ ...result, task_id: result.task.id, fallback: result.fallback });
    }
  });

  tools.push({
    name: 'accio_record_fallback_result',
    title: 'Record OpenCode fallback result',
    description:
      'Record the result OpenCode produced after an authorized fallback, then hand it back to Accio for verification. Requires a matching fallback_id and an authorized fallback; the original task status is unchanged.',
    annotations: {
      title: 'Record OpenCode fallback result',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string' },
        fallback_id: { type: 'string' },
        summary: { type: 'string', description: 'What OpenCode completed and where the evidence is.' },
        result: { type: 'string', description: 'Full markdown result and verification.' },
        artifacts: {
          type: 'array',
          items: {
            anyOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  path: { type: 'string' },
                  url: { type: 'string' },
                  description: { type: 'string' },
                  mime_type: { type: 'string' },
                  bytes: { type: 'integer' }
                }
              }
            ]
          }
        },
        delivery_metadata: {
          type: 'object',
          description:
            'Required for video_frames delivery: frame_count and frames[{index,timestamp_seconds,file}].'
        },
        publication: {
          type: 'object',
          description:
            'Required for publish/destructive tasks: tool/publish_tool, result/publish_result and readback with readback_at.'
        },
        evidence: {
          type: 'array',
          items: {
            anyOf: [{ type: 'string' }, { type: 'object' }]
          }
        },
        actor: { type: 'string', default: 'opencode' }
      },
      required: ['task_id', 'fallback_id', 'summary']
    },
    handler(args) {
      const input = asArgs(args);
      const taskId = readString(input, 'task_id', { required: true });
      const artifacts = readArtifacts(input);
      const deliveryMetadata = readObject(input, 'delivery_metadata');
      const publication = readObject(input, 'publication');
      const { task } = validateTaskDelivery(store, taskId, artifacts, deliveryMetadata);
      const validatedPublication = validatePublicationForTask(task, publication, {
        required: false
      });
      const result = store.recordFallbackResult({
        task_id: taskId,
        fallback_id: readString(input, 'fallback_id', { required: true }),
        summary: readString(input, 'summary', { required: true, maxLength: 8000 }),
        result: readOptionalString(input, 'result', MAX_RESULT_BYTES),
        artifacts,
        publication: validatedPublication,
        evidence: readArray(input, 'evidence'),
        actor: readOptionalString(input, 'actor') ?? 'opencode'
      });
      return publicSummary({ ...result, task_id: taskId, fallback: result.fallback });
    }
  });

  tools.push({
    name: 'accio_record_lesson',
    title: 'Record governance lesson',
    description:
      'After a rejected review, append a constraint and a recheckable regression check to the governance files. Links the lesson to the task and rejected-review event; idempotent for the same review.',
    annotations: {
      title: 'Record governance lesson',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string' },
        constraint: { type: 'string', description: 'The new or updated rule to prevent recurrence.' },
        regression_check: {
          description: 'A command or object with command/expected that can be rerun.',
          anyOf: [
            { type: 'string' },
            {
              type: 'object',
              properties: {
                command: { type: 'string' },
                expected: { type: 'string' }
              },
              required: ['command']
            }
          ]
        },
        event_id: { type: 'string', description: 'Optional review event id to link.' },
        notes: { type: 'string' },
        actor: { type: 'string', default: 'opencode' }
      },
      required: ['task_id', 'constraint', 'regression_check']
    },
    handler(args) {
      const input = asArgs(args);
      const taskId = readString(input, 'task_id', { required: true });
      const task = store.getTask(taskId);
      if (!task) fail('TASK_NOT_FOUND', `Task '${taskId}' does not exist`);
      const events = store.getEvents(taskId, 100);
      const rejected = [...events].reverse().find((event) => event.type === 'rejected');
      const actor = readOptionalString(input, 'actor') ?? 'opencode';
      const lesson = recordLesson({
        task,
        eventId: readOptionalString(input, 'event_id') ?? rejected?.id ?? task.review.reviewed_at,
        constraint: readString(input, 'constraint', { required: true, maxLength: 4000 }),
        regressionCheck: input.regression_check,
        notes: readOptionalString(input, 'notes'),
        actor
      });
      if (!lesson.idempotent) {
        store.appendEvent(taskId, 'governance_lesson', actor, lesson.lesson.constraint, {
          lesson_id: lesson.lesson.lesson_id,
          event_id: lesson.lesson.event_id,
          files: lesson.files,
          regression_check: lesson.lesson.regression_check
        });
      }
      return publicSummary({ task_id: taskId, ...lesson });
    }
  });

  tools.push({
    name: 'accio_automation_plan',
    title: 'Plan recurring automation',
    description:
      'Analyze existing tasks/reviews/events for a user and task pattern. Returns the stability gate, blockers, evidence and the proposed scheduled task/heartbeat/skill/plugin plan. Read-only; never creates anything.',
    annotations: {
      title: 'Plan recurring automation',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        user_id: { type: 'string' },
        pattern_key: { type: 'string' },
        schedule: {
          type: 'object',
          description: 'Optional proposed schedule; defaults to a daily 09:00 cron.'
        },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 200 }
      }
    },
    handler(args) {
      const input = asArgs(args);
      const userId = readOptionalString(input, 'user_id');
      const patternKey = readOptionalString(input, 'pattern_key');
      const limit = readInteger(input, 'limit', { min: 1, max: 200, default: 200 });
      const schedule = normalizeSchedule(input.schedule);

      const planFor = (analysis) => ({
        schedule,
        heartbeat: {
          applicable: scheduleIsRecurring(schedule),
          mode: 'auto',
          default_schedule: { kind: 'every', everyMs: 5 * 60 * 1000 }
        },
        skill: analysis.evidence.latest_skill,
        plugin: analysis.evidence.latest_plugin,
        prompt: defaultAutomationPrompt(analysis.user_id, analysis.pattern_key)
      });

      if (userId && patternKey) {
        const tasks = collectPatternTasks(store, { userId, patternKey, limit });
        const analysis = analyzePattern({ tasks, userId, patternKey });
        return publicSummary({
          ...analysis,
          automation_plan: planFor(analysis),
          options: {
            schedule,
            heartbeat: ['auto', 'required', 'disabled']
          }
        });
      }

      const candidates = discoverPatterns(store, { limit })
        .filter((analysis) => !userId || analysis.user_id === userId)
        .filter((analysis) => !patternKey || analysis.pattern_key === patternKey)
        .slice(0, 20)
        .map((analysis) => ({
          ...analysis,
          automation_plan: planFor(analysis)
        }));
      return publicSummary({ candidates, schedule });
    }
  });

  tools.push({
    name: 'accio_create_recurring_automation',
    title: 'Create recurring Accio automation',
    description:
      'After the stability gate passes (last 3 reviews approved, no fallback, no open remediation, no repeated errors), ask Accio to create the scheduled task, heartbeat (only when recurring), skill and plugin. Idempotent per user+pattern; failures are recorded, never reported as success.',
    annotations: {
      title: 'Create recurring Accio automation',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        user_id: { type: 'string' },
        pattern_key: { type: 'string' },
        schedule: {
          type: 'object',
          description: 'at / every / cron schedule passed to the Accio scheduled task.'
        },
        heartbeat: { type: 'string', enum: ['auto', 'required', 'disabled'], default: 'auto' },
        hearbeat: {
          type: 'string',
          enum: ['auto', 'required', 'disabled'],
          description: 'Alias preserving the user term `hearbeat`; same as heartbeat.'
        },
        heartbeat_schedule: {
          type: 'object',
          description: 'Optional heartbeat schedule; defaults to every 5 minutes.'
        },
        skill: {
          description: 'Skill request (string or object). Defaults to the latest task required_skill.',
          anyOf: [{ type: 'string' }, { type: 'object' }]
        },
        plugin: {
          description: 'Plugin request (string or object). Defaults to the latest task plugin metadata.',
          anyOf: [{ type: 'string' }, { type: 'object' }]
        },
        name: { type: 'string' },
        prompt: { type: 'string' },
        agent_id: { type: 'string' },
        actor: { type: 'string', default: 'opencode' }
      },
      required: ['user_id', 'pattern_key']
    },
    async handler(args) {
      const input = asArgs(args);
      const userId = requireUserId(readOptionalString(input, 'user_id'));
      const patternKey = requirePatternKey(readOptionalString(input, 'pattern_key'));
      const actor = readOptionalString(input, 'actor') ?? 'opencode';

      const existing = store.getAutomationCreation(userId, patternKey);
      const existingResponse = (record) => {
        if (record.status === 'failed' || record.status === 'partial') {
          fail(
            'AUTOMATION_CREATION_EXISTS_FAILED',
            `Existing automation creation is ${record.status}; it is not reported as success.`,
            { record, reason: 'automation_creation_exists' }
          );
        }
        return publicSummary({
          created: false,
          idempotent: true,
          record,
          reason: 'automation_creation_exists'
        });
      };
      if (existing) return existingResponse(existing);

      const tasks = collectPatternTasks(store, { userId, patternKey });
      const analysis = analyzePattern({ tasks, userId, patternKey });
      if (!analysis.eligible) {
        fail('AUTOMATION_NOT_ELIGIBLE', 'The task pattern has not met the stability gate', {
          user_id: userId,
          pattern_key: patternKey,
          blockers: analysis.blockers,
          evidence: analysis.evidence
        });
      }

      const schedule = normalizeSchedule(input.schedule);
      const heartbeatMode =
        readOptionalString(input, 'heartbeat') ??
        readOptionalString(input, 'hearbeat') ??
        'auto';
      if (!['auto', 'required', 'disabled'].includes(heartbeatMode)) {
        fail('INVALID_ARGUMENT', 'heartbeat must be auto, required or disabled');
      }
      const heartbeatApplicable = scheduleIsRecurring(schedule);
      const heartbeatSchedule =
        input.heartbeat_schedule === undefined
          ? { kind: 'every', everyMs: 5 * 60 * 1000 }
          : normalizeSchedule(input.heartbeat_schedule);
      const skill =
        normalizeNamedRequest(input.skill) ??
        (analysis.evidence.latest_skill
          ? { name: analysis.evidence.latest_skill }
          : null);
      const plugin =
        normalizeNamedRequest(input.plugin) ??
        (analysis.evidence.latest_plugin
          ? { name: analysis.evidence.latest_plugin }
          : null);
      const name = readOptionalString(input, 'name') ?? `Accio recurring ${patternKey}`;
      const prompt =
        readOptionalString(input, 'prompt') ??
        defaultAutomationPrompt(userId, patternKey);
      const agentId = readOptionalString(input, 'agent_id') ?? null;
      const request = {
        name,
        schedule,
        heartbeat: {
          mode: heartbeatMode,
          applicable: heartbeatApplicable,
          schedule: heartbeatSchedule,
          user_term: 'hearbeat'
        },
        skill,
        plugin,
        prompt,
        agent_id: agentId
      };

      const created = store.createAutomationCreation({
        user_id: userId,
        pattern_key: patternKey,
        status: 'pending',
        request,
        evidence: {
          rule: analysis.evidence.rule,
          last_reviews: analysis.evidence.last_reviews,
          latest_task_id: analysis.evidence.latest_task_id
        },
        items: [],
        actor,
        idempotency_key: `${userId}:${patternKey}`
      });
      if (!created.created) {
        return existingResponse(created.record);
      }

      const items = [];
      const attempt = async (kind, required, call, requestSummary) => {
        let result;
        try {
          result = await call();
        } catch (error) {
          result = {
            ok: false,
            code: 'ADAPTER_EXCEPTION',
            error: String(error?.message ?? error)
          };
        }
        items.push({
          kind,
          required,
          status: result.ok ? 'created' : 'failed',
          external_id: result.id ?? null,
          code: result.code ?? null,
          error: result.ok ? null : result.error ?? 'creation failed',
          request: requestSummary
        });
        return result;
      };

      await attempt(
        'scheduled_task',
        true,
        () =>
          automationAdapter.createScheduledTask({
            name,
            schedule,
            prompt,
            agent_id: agentId
          }),
        { name, schedule, prompt, agent_id: agentId }
      );

      if (heartbeatApplicable && heartbeatMode !== 'disabled') {
        await attempt(
          'heartbeat',
          heartbeatMode === 'required',
          () =>
            automationAdapter.createHeartbeat({
              name: `${name} heartbeat`,
              schedule: heartbeatSchedule,
              prompt,
              agent_id: agentId
            }),
          { name: `${name} heartbeat`, schedule: heartbeatSchedule, agent_id: agentId }
        );
      } else {
        items.push({
          kind: 'heartbeat',
          required: false,
          status: 'skipped',
          reason: heartbeatMode === 'disabled' ? 'disabled' : 'schedule_not_recurring'
        });
      }

      if (skill) {
        await attempt(
          'skill',
          true,
          () =>
            automationAdapter.createSkill({
              name: skill.name ?? skill.id ?? 'skill',
              skill,
              user_id: userId,
              pattern_key: patternKey,
              evidence: analysis.last_reviews
            }),
          { skill, user_id: userId, pattern_key: patternKey }
        );
      } else {
        items.push({
          kind: 'skill',
          required: false,
          status: 'skipped',
          reason: 'no_skill_requested'
        });
      }

      if (plugin) {
        await attempt(
          'plugin',
          true,
          () =>
            automationAdapter.createPlugin({
              name: plugin.name ?? plugin.id ?? 'plugin',
              plugin,
              user_id: userId,
              pattern_key: patternKey,
              evidence: analysis.last_reviews
            }),
          { plugin, user_id: userId, pattern_key: patternKey }
        );
      } else {
        items.push({
          kind: 'plugin',
          required: false,
          status: 'skipped',
          reason: 'no_plugin_requested'
        });
      }

      const createdItems = items.filter((item) => item.status === 'created');
      const failedItems = items.filter((item) => item.status === 'failed');
      const status =
        failedItems.length === 0 ? 'created' : createdItems.length > 0 ? 'partial' : 'failed';
      const error =
        failedItems.length === 0
          ? null
          : failedItems
              .map((item) => `${item.kind}: ${item.code ?? 'ERROR'} ${item.error ?? ''}`.trim())
              .join('; ');
      const record = store.updateAutomationCreation(created.record.id, {
        status,
        items,
        error
      });

      if (analysis.evidence.latest_task_id) {
        store.appendEvent(
          analysis.evidence.latest_task_id,
          status === 'created'
            ? 'automation_created'
            : status === 'partial'
              ? 'automation_partial'
              : 'automation_failed',
          actor,
          `Recurring automation ${status}`,
          {
            automation_id: record.id,
            user_id: userId,
            pattern_key: patternKey,
            status,
            items,
            error
          }
        );
      }

      if (status !== 'created') {
        fail(
          status === 'partial'
            ? 'AUTOMATION_CREATION_PARTIAL'
            : 'AUTOMATION_CREATION_FAILED',
          status === 'partial'
            ? 'Some Accio automation resources were created, but at least one failed.'
            : 'Accio automation creation failed. Nothing is reported as successfully created.',
          { record, items, errors: failedItems }
        );
      }

      return publicSummary({
        created: true,
        idempotent: false,
        record,
        items
      });
    }
  });

  tools.push({
    name: 'accio_list_automation_creations',
    title: 'List automation creation records',
    description:
      'Read the audit records for recurring automation creation attempts, including evidence, item-level results and errors.',
    annotations: {
      title: 'List automation creation records',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        user_id: { type: 'string' },
        pattern_key: { type: 'string' },
        status: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 20 },
        offset: { type: 'integer', minimum: 0, default: 0 }
      }
    },
    handler(args) {
      const input = asArgs(args);
      return publicSummary(
        store.listAutomationCreations({
          user_id: readOptionalString(input, 'user_id'),
          pattern_key: readOptionalString(input, 'pattern_key'),
          status: readOptionalString(input, 'status'),
          limit: readInteger(input, 'limit', { min: 1, max: 200, default: 20 }),
          offset: readInteger(input, 'offset', { min: 0, default: 0 })
        })
      );
    }
  });

  tools.push({
    name: 'accio_review_failure',
    title: 'Review a failed or blocked task',
    description:
      'Record a rejected quality review for a failed, cancelled or blocked-pending task. Does not change the task status; enables remediation, governance lessons and blocked visibility.',
    annotations: {
      title: 'Review a failed or blocked task',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string' },
        reviewer: { type: 'string', default: 'opencode' },
        comment: { type: 'string' },
        checklist: { type: 'object' },
        issues: {
          type: 'array',
          items: { anyOf: [{ type: 'string' }, { type: 'object' }] }
        },
        evidence: {
          type: 'array',
          items: { anyOf: [{ type: 'string' }, { type: 'object' }] }
        },
        remediation: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              action: { type: 'string' },
              kind: { type: 'string' },
              command: { type: 'string' },
              target: { type: 'string' },
              acceptance: { type: 'string' }
            },
            required: ['action']
          }
        },
        quality: { type: 'object' }
      },
      required: ['task_id', 'comment']
    },
    handler(args) {
      const input = asArgs(args);
      const result = store.reviewFailure({
        task_id: readString(input, 'task_id', { required: true }),
        reviewer: readOptionalString(input, 'reviewer') ?? 'opencode',
        comment: readString(input, 'comment', { required: true, maxLength: 8000 }),
        checklist: readObject(input, 'checklist'),
        issues: readArray(input, 'issues'),
        evidence: readArray(input, 'evidence'),
        remediation: readArray(input, 'remediation'),
        quality: readObject(input, 'quality')
      });
      return publicSummary({ ...result, task_id: result.task.id, task: result.task });
    }
  });

  tools.push({
    name: 'accio_record_publication_verification',
    title: 'Verify a publication',
    description:
      'After a publish task is approved/rejected, record independent publication verification with readback evidence. Rejected verification requires human reconciliation; task status is unchanged.',
    annotations: {
      title: 'Verify a publication',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string' },
        verdict: { type: 'string', enum: ['verified', 'rejected'] },
        reviewer: { type: 'string', default: 'opencode' },
        comment: { type: 'string' },
        readback: {
          type: 'object',
          description: 'Online readback, including readback_at and productDescType/isAiEdit for product tasks.'
        },
        evidence: {
          type: 'array',
          items: { anyOf: [{ type: 'string' }, { type: 'object' }] }
        }
      },
      required: ['task_id', 'verdict', 'readback']
    },
    handler(args) {
      const input = asArgs(args);
      const readback = readObject(input, 'readback');
      if (!readback) fail('INVALID_ARGUMENT', 'readback must be an object');
      const at = readback.readback_at ?? readback.readbackAt;
      if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) {
        fail('INVALID_ARGUMENT', 'readback.readback_at must be an ISO timestamp');
      }
      const result = store.verifyPublication({
        task_id: readString(input, 'task_id', { required: true }),
        verdict: readString(input, 'verdict', { required: true }),
        reviewer: readOptionalString(input, 'reviewer') ?? 'opencode',
        comment: readOptionalString(input, 'comment'),
        readback,
        evidence: readArray(input, 'evidence')
      });
      return publicSummary({ ...result, task_id: result.task.id, task: result.task });
    }
  });

  tools.push({
    name: 'accio_report_checkpoint',
    title: 'Report a process checkpoint',
    description:
      'Worker checkpoint for long or gated execution (for example JACC completeness or platform category checks). Records passed/blocked evidence and exposes blocked tasks; does not replace final review.',
    annotations: {
      title: 'Report a process checkpoint',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string' },
        claim_token: { type: 'string' },
        checkpoint: { type: 'string' },
        status: { type: 'string', enum: ['passed', 'blocked'], default: 'passed' },
        message: { type: 'string' },
        evidence: {
          type: 'array',
          items: { anyOf: [{ type: 'string' }, { type: 'object' }] }
        },
        details: { type: 'object' }
      },
      required: ['task_id', 'claim_token', 'checkpoint']
    },
    handler(args) {
      const input = asArgs(args);
      const result = store.reportCheckpoint({
        task_id: readString(input, 'task_id', { required: true }),
        claim_token: readString(input, 'claim_token', { required: true }),
        checkpoint: readString(input, 'checkpoint', { required: true, maxLength: 200 }),
        status: readOptionalString(input, 'status') ?? 'passed',
        message: readOptionalString(input, 'message', 4000),
        evidence: readArray(input, 'evidence'),
        details: readObject(input, 'details')
      });
      return publicSummary(result);
    }
  });

  tools.push({
    name: 'accio_record_external_action',
    title: 'Record an external action',
    description:
      'Audit an action performed outside the Accio worker path (for example an OpenCode CLI or CDP action). Records actor, channel, tool, time, evidence and an optional fallback_id; task status is unchanged. Publish reviews require provenance and external actions when applicable.',
    annotations: {
      title: 'Record an external action',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string' },
        actor: { type: 'string', default: 'opencode' },
        channel: {
          type: 'string',
          enum: ['bridge', 'cli', 'cdp', 'ui', 'mcp', 'other'],
          default: 'cli'
        },
        tool: { type: 'string' },
        summary: { type: 'string' },
        fallback_id: { type: 'string' },
        started_at: { type: 'string' },
        finished_at: { type: 'string' },
        evidence: {
          type: 'array',
          items: { anyOf: [{ type: 'string' }, { type: 'object' }] }
        },
        details: { type: 'object' }
      },
      required: ['task_id', 'tool', 'summary']
    },
    handler(args) {
      const input = asArgs(args);
      const result = store.recordExternalAction({
        task_id: readString(input, 'task_id', { required: true }),
        actor: readOptionalString(input, 'actor') ?? 'opencode',
        channel: readOptionalString(input, 'channel') ?? 'cli',
        tool: readString(input, 'tool', { required: true }),
        summary: readString(input, 'summary', { required: true, maxLength: 4000 }),
        fallback_id: readOptionalString(input, 'fallback_id'),
        started_at: readOptionalString(input, 'started_at'),
        finished_at: readOptionalString(input, 'finished_at'),
        evidence: readArray(input, 'evidence'),
        details: readObject(input, 'details')
      });
      return publicSummary(result);
    }
  });

  tools.push({
    name: 'accio_attach_evidence',
    title: 'Attach review evidence',
    description:
      'Attach screenshots, readbacks or other review evidence to a task without changing its status. Use the browse/browser MCP tools to capture screenshots, then attach their paths or URLs here before review.',
    annotations: {
      title: 'Attach review evidence',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string' },
        actor: { type: 'string', default: 'opencode' },
        kind: {
          type: 'string',
          enum: ['screenshot', 'readback', 'artifact', 'other'],
          default: 'other'
        },
        summary: { type: 'string' },
        evidence: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          items: { anyOf: [{ type: 'string' }, { type: 'object' }] }
        }
      },
      required: ['task_id', 'evidence']
    },
    handler(args) {
      const input = asArgs(args);
      const result = store.attachEvidence({
        task_id: readString(input, 'task_id', { required: true }),
        actor: readOptionalString(input, 'actor') ?? 'opencode',
        kind: readOptionalString(input, 'kind') ?? 'other',
        summary: readOptionalString(input, 'summary', 4000),
        evidence: readArray(input, 'evidence')
      });
      return publicSummary(result);
    }
  });

  tools.push({
    name: 'accio_capabilities',
    title: 'List bridge and Accio capabilities',
    description:
      'Read-only capability catalog: the bridge tool list plus installed Accio skills, plugins and agents found on this machine. Never invokes a tool or reads credentials.',
    annotations: {
      title: 'List bridge and Accio capabilities',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        include_installed: { type: 'boolean', default: true },
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 200 }
      }
    },
    handler(args) {
      const input = asArgs(args);
      const includeInstalled = input.include_installed !== false;
      const limit = readInteger(input, 'limit', { min: 1, max: 500, default: 200 });
      return publicSummary({
        bridge: {
          name: SERVER_NAME,
          version: VERSION,
          tool_count: tools.length,
          tools: tools.map((tool) => ({
            name: tool.name,
            title: tool.title,
            description: tool.description,
            read_only: Boolean(tool.annotations?.readOnlyHint)
          }))
        },
        accio: includeInstalled
          ? listInstalledAccioCapabilities({ limit })
          : { detected: false, skipped: true }
      });
    }
  });

  tools.push({
    name: 'accio_read_session',
    title: 'Read an Accio conversation',
    description:
      'Read-only, paginated and redacted messages from an Accio conversation JSONL file. Use it to audit the agent dialogue; it never sends messages or modifies the conversation.',
    annotations: {
      title: 'Read an Accio conversation',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        conversation_id: { type: 'string' },
        account_id: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
        offset: { type: 'integer', minimum: 0, default: 0 }
      },
      required: ['conversation_id']
    },
    handler(args) {
      const input = asArgs(args);
      const result = readAccioSession({
        conversation_id: readString(input, 'conversation_id', { required: true }),
        account_id: readOptionalString(input, 'account_id'),
        limit: readInteger(input, 'limit', { min: 1, max: 200, default: 50 }),
        offset: readInteger(input, 'offset', { min: 0, default: 0 })
      });
      return publicSummary(result);
    }
  });

  tools.push({
    name: 'accio_list_tasks',
    title: 'List tasks',
    description:
      'List tasks with filters. Useful for dashboards, auditing and finding follow-up chains. This tool is an extension beyond the core 8 tools.',
    annotations: {
      title: 'List tasks',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: {
          anyOf: [
            { type: 'string', enum: STATUSES },
            { type: 'array', items: { type: 'string', enum: STATUSES } }
          ]
        },
        worker: { type: 'string' },
        parent_id: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 20 },
        offset: { type: 'integer', minimum: 0, default: 0 }
      }
    },
    handler(args) {
      const input = asArgs(args);
      return publicSummary(
        store.listTasks({
          status: input.status,
          worker: readOptionalString(input, 'worker'),
          parent_id: readOptionalString(input, 'parent_id'),
          limit: readInteger(input, 'limit', { min: 1, max: 200, default: 20 }),
          offset: readInteger(input, 'offset', { min: 0, default: 0 })
        })
      );
    }
  });

  // ---------------------------------------------------------------------------
  // Worker tools (Accio Work)
  // ---------------------------------------------------------------------------

  tools.push({
    name: 'accio_claim_task',
    title: 'Claim a pending task',
    description:
      'Worker entry point. Atomically claim the highest-priority pending task (or a specific task_id). Returns the full task plus a claim_token and lease. If no task is pending, returns task=null: stop and wait for the next scheduled run. Never claim a second task while one is active.',
    annotations: {
      title: 'Claim a pending task',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        worker: {
          type: 'string',
          description: 'Stable worker identity, for example accio-work or accio-work@DESKTOP.'
        },
        task_id: {
          type: 'string',
          description: 'Optional specific task id. Omit to take the best pending task.'
        },
        lease_seconds: {
          type: 'integer',
          minimum: MIN_LEASE_SECONDS,
          maximum: MAX_LEASE_SECONDS,
          default: DEFAULT_LEASE_SECONDS,
          description: 'Lease duration. Expired leases return the task to the queue.'
        }
      },
      required: ['worker']
    },
    handler(args) {
      const input = asArgs(args);
      const worker = readString(input, 'worker', { required: true, maxLength: 120 });
      const leaseSeconds = readInteger(input, 'lease_seconds', {
        min: MIN_LEASE_SECONDS,
        max: MAX_LEASE_SECONDS,
        default: DEFAULT_LEASE_SECONDS
      });
      const result = store.claimTask({
        worker,
        task_id: readOptionalString(input, 'task_id'),
        lease_seconds: leaseSeconds
      });
      return publicSummary({
        ...result,
        worker,
        instruction: result.task
          ? 'Follow task.instructions. Renew with accio_report_progress, finish with accio_submit_result or accio_report_error. Keep claim_token private.'
          : 'No pending task. Do not call other bridge tools; wait for the next scheduled run.'
      });
    }
  });

  tools.push({
    name: 'accio_report_progress',
    title: 'Report progress and renew lease',
    description:
      'Worker heartbeat. Record a progress message (and optional percent) and extend the lease. Call at least once every lease window while working. Requires the claim_token returned by accio_claim_task.',
    annotations: {
      title: 'Report progress and renew lease',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string' },
        claim_token: { type: 'string' },
        message: { type: 'string', description: 'Short human-readable progress update.' },
        percent: { type: 'integer', minimum: 0, maximum: 100 },
        lease_seconds: {
          type: 'integer',
          minimum: MIN_LEASE_SECONDS,
          maximum: MAX_LEASE_SECONDS,
          default: DEFAULT_LEASE_SECONDS,
          description: 'Renew the lease by this many seconds. Defaults to the same 30-minute claim lease.'
        }
      },
      required: ['task_id', 'claim_token', 'message']
    },
    handler(args) {
      const input = asArgs(args);
      const result = store.reportProgress({
        task_id: readString(input, 'task_id', { required: true }),
        claim_token: readString(input, 'claim_token', { required: true }),
        message: readString(input, 'message', { required: true, maxLength: 4000 }),
        percent: input.percent === undefined ? undefined : readInteger(input, 'percent', { min: 0, max: 100 }),
        lease_seconds: readInteger(input, 'lease_seconds', {
          min: MIN_LEASE_SECONDS,
          max: MAX_LEASE_SECONDS,
          default: DEFAULT_LEASE_SECONDS
        })
      });
      return publicSummary(result);
    }
  });

  tools.push({
    name: 'accio_report_execution',
    title: 'Report execution items',
    description:
      'Worker progress detail. Append the actual execution items used by this task (tool, plugin, skill, mcp, cli, other), with times, status, error and a safe parameter summary. Call it during the run; accio_submit_result finalizes the report. Secrets in names, errors and params are redacted by the bridge.',
    annotations: {
      title: 'Report execution items',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string' },
        claim_token: { type: 'string' },
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: {
            type: 'object',
            properties: {
              id: {
                type: 'string',
                description: 'Optional stable id; re-reporting the same id replaces that item.'
              },
              type: {
                type: 'string',
                enum: ['tool', 'plugin', 'skill', 'mcp', 'cli', 'other']
              },
              name: { type: 'string' },
              started_at: { type: 'string' },
              finished_at: { type: 'string' },
              status: {
                type: 'string',
                enum: ['success', 'failed', 'skipped', 'unknown']
              },
              error: { type: 'string' },
              params_summary: {
                type: 'object',
                description:
                  'Only necessary parameter summaries. Token, cookie, key and credential fields are replaced with [REDACTED].'
              }
            },
            required: ['type', 'name']
          }
        }
      },
      required: ['task_id', 'claim_token', 'items']
    },
    handler(args) {
      const input = asArgs(args);
      const result = store.reportExecution({
        task_id: readString(input, 'task_id', { required: true }),
        claim_token: readString(input, 'claim_token', { required: true }),
        items: readArray(input, 'items')
      });
      return publicSummary(result);
    }
  });

  tools.push({
    name: 'accio_submit_result',
    title: 'Submit execution result',
    description:
      'Worker completion. Submit the deliverable summary, optional markdown result and artifact paths/URLs, then release the task for independent review. Requires the claim_token. After this call the task status becomes submitted.',
    annotations: {
      title: 'Submit execution result',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string' },
        claim_token: { type: 'string' },
        summary: {
          type: 'string',
          description: 'One-paragraph outcome with what changed and where the evidence is.'
        },
        result: {
          type: 'string',
          description: 'Full result as markdown: decisions, files changed, commands run, verification output.'
        },
        artifacts: {
          type: 'array',
          description:
            'Files, URLs or structured outputs. Strings are treated as paths. Objects may contain name, path, url, description, bytes.',
          items: {
            anyOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  path: { type: 'string' },
                  url: { type: 'string' },
                  description: { type: 'string' },
                  mime_type: { type: 'string' },
                  bytes: { type: 'integer' }
                }
              }
            ]
          }
        },
        delivery_metadata: {
          type: 'object',
          description:
            'Required for video_frames delivery: frame_count and frames[{index,timestamp_seconds,file}]. Raw video artifacts are forbidden.'
        },
        publication: {
          type: 'object',
          description:
            'Required for publish/destructive tasks: tool/publish_tool, result/publish_result and readback with readback_at (product tasks also require productDescType and isAiEdit).'
        },
        execution_report: {
          type: 'object',
          description:
            'Actual execution items for this task. Each item: type (tool|plugin|skill|mcp|cli|other), name, started_at, finished_at, status (success|failed|skipped|unknown), error, params_summary. Secrets are redacted by the bridge.',
          properties: {
            items: {
              type: 'array',
              maxItems: 200,
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  type: {
                    type: 'string',
                    enum: ['tool', 'plugin', 'skill', 'mcp', 'cli', 'other']
                  },
                  name: { type: 'string' },
                  started_at: { type: 'string' },
                  finished_at: { type: 'string' },
                  status: {
                    type: 'string',
                    enum: ['success', 'failed', 'skipped', 'unknown']
                  },
                  error: { type: 'string' },
                  params_summary: { type: 'object' }
                },
                required: ['type', 'name']
              }
            }
          },
          required: ['items']
        },
        executions: {
          type: 'array',
          description:
            'Alias for execution_report.items. Use only one of execution_report or executions.',
          maxItems: 200,
          items: { type: 'object' }
        }
      },
      required: ['task_id', 'claim_token', 'summary']
    },
    handler(args) {
      const input = asArgs(args);
      const taskId = readString(input, 'task_id', { required: true });
      const claimToken = readString(input, 'claim_token', { required: true });
      const summary = readString(input, 'summary', { required: true, maxLength: 8000 });
      const result = readOptionalString(input, 'result', MAX_RESULT_BYTES);
      const artifacts = readArtifacts(input);
      const deliveryMetadata = readObject(input, 'delivery_metadata');
      const publication = readObject(input, 'publication');
      const executionReport = readObject(input, 'execution_report');
      const executions = readArray(input, 'executions');
      if (executionReport && executions.length > 0) {
        fail('INVALID_ARGUMENT', 'Use only one of execution_report or executions');
      }
      let executionItems;
      if (executionReport) {
        if (!Array.isArray(executionReport.items)) {
          fail('INVALID_ARGUMENT', 'execution_report.items must be an array');
        }
        executionItems = executionReport.items;
      } else if (executions.length > 0) {
        executionItems = executions;
      }

      if (resultSize(result, summary, artifacts) > MAX_RESULT_BYTES) {
        fail('PAYLOAD_TOO_LARGE', `Result exceeds ${MAX_RESULT_BYTES} bytes`);
      }
      const { task } = validateTaskDelivery(store, taskId, artifacts, deliveryMetadata);
      const validatedPublication = validatePublicationForTask(task, publication);

      const submitted = store.submitResult({
        task_id: taskId,
        claim_token: claimToken,
        summary,
        result,
        artifacts,
        delivery_metadata: deliveryMetadata,
        publication: validatedPublication,
        execution_items: executionItems
      });

      return publicSummary({
        ...submitted,
        task_id: taskId,
        status: submitted.task.status,
        review_status: submitted.task.review.status,
        execution_report: submitted.task.execution_report
          ? {
              reported: submitted.task.execution_report.reported,
              finalized_at: submitted.task.execution_report.finalized_at ?? null,
              summary: submitted.task.execution_report.summary ?? null,
              redactions: submitted.task.execution_report.redactions ?? 0
            }
          : null
      });
    }
  });

  tools.push({
    name: 'accio_submit_late_result',
    title: 'Record a late result',
    description:
      'Record business evidence after a task was cancelled or failed, without reopening it. Use the original claim_token for worker-authenticated late submission, or actor + reason for manual reconciliation. The task status is unchanged; the same payload is idempotent.',
    annotations: {
      title: 'Record a late result',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string' },
        summary: {
          type: 'string',
          description: 'One-paragraph business outcome with what changed and where the evidence is.'
        },
        result: {
          type: 'string',
          description: 'Full evidence as markdown: business result, verification, external state.'
        },
        artifacts: {
          type: 'array',
          description:
            'Files, URLs or structured outputs. Strings are treated as paths. Objects may contain name, path, url, description, bytes.',
          items: {
            anyOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  path: { type: 'string' },
                  url: { type: 'string' },
                  description: { type: 'string' },
                  mime_type: { type: 'string' },
                  bytes: { type: 'integer' }
                }
              }
            ]
          }
        },
        delivery_metadata: {
          type: 'object',
          description:
            'Required for video_frames delivery: frame_count and frames[{index,timestamp_seconds,file}]. Raw video artifacts are forbidden.'
        },
        publication: {
          type: 'object',
          description:
            'Required for publish/destructive tasks: tool/publish_tool, result/publish_result and readback with readback_at.'
        },
        claim_token: {
          type: 'string',
          description:
            'Original claim_token, for worker-authenticated late submission after cancellation.'
        },
        actor: {
          type: 'string',
          description:
            'Manual reconciliation identity. Required when claim_token is omitted.'
        },
        reason: {
          type: 'string',
          description:
            'Why the late result is being recorded. Required for manual reconciliation.'
        }
      },
      required: ['task_id', 'summary']
    },
    handler(args) {
      const input = asArgs(args);
      const taskId = readString(input, 'task_id', { required: true });
      const summary = readString(input, 'summary', { required: true, maxLength: 8000 });
      const result = readOptionalString(input, 'result', MAX_RESULT_BYTES);
      const artifacts = readArtifacts(input);
      const deliveryMetadata = readObject(input, 'delivery_metadata');
      const publication = readObject(input, 'publication');

      if (resultSize(result, summary, artifacts) > MAX_RESULT_BYTES) {
        fail('PAYLOAD_TOO_LARGE', `Result exceeds ${MAX_RESULT_BYTES} bytes`);
      }
      const { task } = validateTaskDelivery(store, taskId, artifacts, deliveryMetadata);
      const validatedPublication = validatePublicationForTask(task, publication, {
        required: false
      });

      const late = store.submitLateResult({
        task_id: taskId,
        summary,
        result,
        artifacts,
        delivery_metadata: deliveryMetadata,
        publication: validatedPublication,
        claim_token: readOptionalString(input, 'claim_token'),
        actor: readOptionalString(input, 'actor'),
        reason: readOptionalString(input, 'reason')
      });

      return publicSummary({
        ...late,
        task_id: taskId,
        status: late.task.status,
        late_result: late.task.late_result
      });
    }
  });

  tools.push({
    name: 'accio_report_error',
    title: 'Report execution error',
    description:
      'Worker failure path. Report a blocking error. retryable=true returns the task to the pending queue for another attempt; retryable=false marks it failed. Requires the claim_token.',
    annotations: {
      title: 'Report execution error',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id: { type: 'string' },
        claim_token: { type: 'string' },
        error: { type: 'string', description: 'What failed and what was attempted.' },
        retryable: {
          type: 'boolean',
          default: false,
          description: 'true puts the task back in the pending queue.'
        },
        details: {
          type: 'object',
          description: 'Optional structured diagnostics, for example exit codes or log paths.'
        }
      },
      required: ['task_id', 'claim_token', 'error']
    },
    handler(args) {
      const input = asArgs(args);
      const error = readString(input, 'error', { required: true, maxLength: 8000 });
      const details = readObject(input, 'details');
      const result = store.reportError({
        task_id: readString(input, 'task_id', { required: true }),
        claim_token: readString(input, 'claim_token', { required: true }),
        error: details ? `${error}\n\n${JSON.stringify(details)}` : error,
        retryable: readBoolean(input, 'retryable')
      });
      return publicSummary({ ...result, task_id: result.task.id });
    }
  });

  // ---------------------------------------------------------------------------
  // Diagnostics
  // ---------------------------------------------------------------------------

  tools.push({
    name: 'accio_health',
    title: 'Bridge health check',
    description:
      'Return bridge version, database path and size, task counts and runtime information. Use it to verify that both OpenCode and Accio Work are connected to the same database.',
    annotations: {
      title: 'Bridge health check',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    handler() {
      const dbStat = (() => {
        try {
          return fs.statSync(store.dbPath);
        } catch {
          return null;
        }
      })();
      return publicSummary({
        status: 'ok',
        db_path: store.dbPath,
        db_size_bytes: dbStat ? Number(dbStat.size) : null,
        counts: store.counts(),
        pid: process.pid,
        node: process.version,
        platform: process.platform,
        uptime_seconds: Math.round(process.uptime()),
        server_time: toIso(Date.now()),
        capabilities: {
          long_poll_max_seconds: 110,
          default_lease_seconds: DEFAULT_LEASE_SECONDS,
          max_result_bytes: MAX_RESULT_BYTES
        }
      });
    }
  });

  return tools;
}
