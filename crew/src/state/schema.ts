import type {
  AgentRole,
  ArenaEvent,
  EventType,
  JudgeChecks,
  JudgeResult,
  RoundPhase,
  RoundState,
  RunState,
  RunStatus,
} from '../contracts.js';

export class StateValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StateValidationError';
  }
}

const RUN_STATUSES = new Set<RunStatus>(['running', 'paused', 'done', 'killed']);
const ROUND_PHASES = new Set<RoundPhase>([
  'PLANNED',
  'MUTANT_READY',
  'MUTANT_SURVIVES',
  'TEST_DRAFTED',
  'JUDGED',
  'COMMITTED',
  'NEEDS_HUMAN',
  'DONE',
]);
const AGENT_ROLES = new Set<AgentRole>([
  'saboteur',
  'guardian',
  'judge',
  'reporter',
  'orchestrator',
]);
const EVENT_TYPES = new Set<EventType>([
  'run_started',
  'run_paused',
  'run_done',
  'round_started',
  'mutant_planted',
  'mutant_discarded',
  'test_drafted',
  'accepted',
  'rejected',
  'needs_human',
  'committed',
  'resumed',
  'budget_stop',
  'stop_requested',
  'security_violation',
  'heartbeat',
  'sonar_check',
  'error',
]);
const JUDGE_CHECK_KEYS: Array<keyof JudgeChecks> = [
  'onlyAllowedPaths',
  'tscOk',
  'passesOnOriginal',
  'failsOnMutant',
  'deterministic5x',
  'hasRealAssertions',
  'noDuplicate',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expectString(obj: Record<string, unknown>, key: string, ctx: string): string {
  const val = obj[key];
  if (typeof val !== 'string') {
    throw new StateValidationError(`${ctx}: expected string at "${key}"`);
  }
  return val;
}

function expectNumber(obj: Record<string, unknown>, key: string, ctx: string): number {
  const val = obj[key];
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new StateValidationError(`${ctx}: expected finite number at "${key}"`);
  }
  return val;
}

function expectBoolean(obj: Record<string, unknown>, key: string, ctx: string): boolean {
  const val = obj[key];
  if (typeof val !== 'boolean') {
    throw new StateValidationError(`${ctx}: expected boolean at "${key}"`);
  }
  return val;
}

function expectRecord(
  obj: Record<string, unknown>,
  key: string,
  ctx: string,
): Record<string, unknown> {
  const val = obj[key];
  if (!isRecord(val)) {
    throw new StateValidationError(`${ctx}: expected object at "${key}"`);
  }
  return val;
}

export function validateRunState(value: unknown, ctx = 'run.json'): RunState {
  if (!isRecord(value)) {
    throw new StateValidationError(`${ctx}: expected root object`);
  }
  const runId = expectString(value, 'runId', ctx);
  const startedAt = expectString(value, 'startedAt', ctx);
  const status = expectString(value, 'status', ctx) as RunStatus;
  if (!RUN_STATUSES.has(status)) {
    throw new StateValidationError(`${ctx}: invalid status "${status}"`);
  }

  const cfg = expectRecord(value, 'config', ctx);
  const baseline = expectRecord(value, 'baseline', ctx);
  const counters = expectRecord(value, 'counters', ctx);

  return {
    runId,
    startedAt,
    status,
    config: {
      roundIntervalSec: expectNumber(cfg, 'roundIntervalSec', `${ctx}.config`),
      maxRounds: expectNumber(cfg, 'maxRounds', `${ctx}.config`),
      budgetUsd: expectNumber(cfg, 'budgetUsd', `${ctx}.config`),
      difficulty: expectNumber(cfg, 'difficulty', `${ctx}.config`),
    },
    baseline: {
      mutationScore: expectNumber(baseline, 'mutationScore', `${ctx}.baseline`),
      measuredAt: expectString(baseline, 'measuredAt', `${ctx}.baseline`),
    },
    counters: {
      rounds: expectNumber(counters, 'rounds', `${ctx}.counters`),
      accepted: expectNumber(counters, 'accepted', `${ctx}.counters`),
      rejected: expectNumber(counters, 'rejected', `${ctx}.counters`),
      needsHuman: expectNumber(counters, 'needsHuman', `${ctx}.counters`),
      spentUsd: expectNumber(counters, 'spentUsd', `${ctx}.counters`),
    },
    lastCompletedRound: expectNumber(value, 'lastCompletedRound', ctx),
  };
}

function validateJudgeResult(value: unknown, ctx: string): JudgeResult {
  if (!isRecord(value)) {
    throw new StateValidationError(`${ctx}: expected object`);
  }
  const accepted = expectBoolean(value, 'accepted', ctx);
  const checksRaw = expectRecord(value, 'checks', ctx);
  const checks: JudgeChecks = {
    onlyAllowedPaths: expectBoolean(checksRaw, 'onlyAllowedPaths', `${ctx}.checks`),
    tscOk: expectBoolean(checksRaw, 'tscOk', `${ctx}.checks`),
    passesOnOriginal: expectBoolean(checksRaw, 'passesOnOriginal', `${ctx}.checks`),
    failsOnMutant: expectBoolean(checksRaw, 'failsOnMutant', `${ctx}.checks`),
    deterministic5x: expectBoolean(checksRaw, 'deterministic5x', `${ctx}.checks`),
    hasRealAssertions: expectBoolean(checksRaw, 'hasRealAssertions', `${ctx}.checks`),
    noDuplicate: expectBoolean(checksRaw, 'noDuplicate', `${ctx}.checks`),
  };
  const reasonRaw = value.reason;
  if (
    reasonRaw !== null &&
    (typeof reasonRaw !== 'string' || !JUDGE_CHECK_KEYS.includes(reasonRaw as keyof JudgeChecks))
  ) {
    throw new StateValidationError(`${ctx}: invalid reason "${String(reasonRaw)}"`);
  }
  const feedback = expectString(value, 'feedback', ctx);
  const details = value.details;
  if (details !== undefined && (!Array.isArray(details) || !details.every((d) => typeof d === 'string'))) {
    throw new StateValidationError(`${ctx}: details must be string[]`);
  }
  return {
    accepted,
    checks,
    reason: reasonRaw as keyof JudgeChecks | null,
    feedback,
    ...(details !== undefined ? { details } : {}),
  };
}

export function validateRoundState(value: unknown, ctx = 'round.json'): RoundState {
  if (!isRecord(value)) {
    throw new StateValidationError(`${ctx}: expected root object`);
  }
  const round = expectNumber(value, 'round', ctx);
  if (!Number.isInteger(round) || round < 1) {
    throw new StateValidationError(`${ctx}: round must be a positive integer`);
  }
  const phase = expectString(value, 'phase', ctx) as RoundPhase;
  if (!ROUND_PHASES.has(phase)) {
    throw new StateValidationError(`${ctx}: invalid phase "${phase}"`);
  }
  const attempt = expectNumber(value, 'attempt', ctx);
  const file = expectString(value, 'file', ctx);

  let mutant: RoundState['mutant'] = null;
  if (value.mutant !== null && value.mutant !== undefined) {
    const m = expectRecord(value, 'mutant', ctx);
    mutant = {
      id: expectString(m, 'id', `${ctx}.mutant`),
      description: expectString(m, 'description', `${ctx}.mutant`),
      patchPath: expectString(m, 'patchPath', `${ctx}.mutant`),
      survivesExistingSuite: expectBoolean(m, 'survivesExistingSuite', `${ctx}.mutant`),
    };
  }

  let test: RoundState['test'] = null;
  if (value.test !== null && value.test !== undefined) {
    const t = expectRecord(value, 'test', ctx);
    test = {
      path: expectString(t, 'path', `${ctx}.test`),
      sha256: expectString(t, 'sha256', `${ctx}.test`),
    };
  }

  let judge: RoundState['judge'] = null;
  if (value.judge !== null && value.judge !== undefined) {
    judge = validateJudgeResult(value.judge, `${ctx}.judge`);
  }

  const commitRaw = value.commit;
  if (commitRaw !== null && commitRaw !== undefined && typeof commitRaw !== 'string') {
    throw new StateValidationError(`${ctx}: commit must be string or null`);
  }

  return {
    round,
    phase,
    attempt,
    file,
    mutant,
    test,
    judge,
    commit: (commitRaw ?? null) as string | null,
    costUsd: expectNumber(value, 'costUsd', ctx),
    startedAt: expectString(value, 'startedAt', ctx),
    updatedAt: expectString(value, 'updatedAt', ctx),
  };
}

export function validateEvent(value: unknown, ctx = 'events.ndjson'): ArenaEvent {
  if (!isRecord(value)) {
    throw new StateValidationError(`${ctx}: expected object`);
  }
  const ts = expectString(value, 'ts', ctx);
  const roundRaw = value.round;
  if (roundRaw !== null && (typeof roundRaw !== 'number' || !Number.isFinite(roundRaw))) {
    throw new StateValidationError(`${ctx}: round must be number or null`);
  }
  const agent = expectString(value, 'agent', ctx) as AgentRole;
  if (!AGENT_ROLES.has(agent)) {
    throw new StateValidationError(`${ctx}: invalid agent "${agent}"`);
  }
  const type = expectString(value, 'type', ctx) as EventType;
  if (!EVENT_TYPES.has(type)) {
    throw new StateValidationError(`${ctx}: invalid event type "${type}"`);
  }
  const msg = expectString(value, 'msg', ctx);
  if (value.data !== undefined && !isRecord(value.data)) {
    throw new StateValidationError(`${ctx}: data must be an object`);
  }
  return {
    ts,
    round: roundRaw as number | null,
    agent,
    type,
    msg,
    ...(value.data !== undefined ? { data: value.data } : {}),
  };
}
