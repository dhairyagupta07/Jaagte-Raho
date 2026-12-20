/**
 * Shared contracts between Person A (Foundation & Verifier) and Person B (Agents & Orchestrator).
 * Source of truth: PLAN.md §7 (data contracts), §8 (Judge rules), §9 (guardrails), §10 (durability).
 */

/** Directory inside `target/` where Guardian is allowed to add new test files. */
export const ALLOWED_TEST_DIR = 'tests/chowkidar';

/** Path relative to repository root. */
export const REPO_ALLOWED_TEST_DIR = `target/${ALLOWED_TEST_DIR}`;

export type RunStatus = 'running' | 'paused' | 'done' | 'killed';

export interface RunConfig {
  roundIntervalSec: number;
  maxRounds: number;
  budgetUsd: number;
  difficulty: number;
}

export interface BaselineInfo {
  mutationScore: number;
  measuredAt: string;
}

export interface RunCounters {
  rounds: number;
  accepted: number;
  rejected: number;
  needsHuman: number;
  spentUsd: number;
}

export interface RunState {
  runId: string;
  startedAt: string;
  status: RunStatus;
  config: RunConfig;
  baseline: BaselineInfo;
  counters: RunCounters;
  lastCompletedRound: number;
}

export type RoundPhase =
  | 'PLANNED'
  | 'MUTANT_READY'
  | 'MUTANT_SURVIVES'
  | 'TEST_DRAFTED'
  | 'JUDGED'
  | 'COMMITTED'
  | 'NEEDS_HUMAN'
  | 'DONE';

export interface MutantInfo {
  id: string;
  description: string;
  patchPath: string;
  survivesExistingSuite: boolean;
}

export interface TestInfo {
  path: string;
  sha256: string;
}

export interface JudgeChecks {
  onlyAllowedPaths: boolean;
  tscOk: boolean;
  passesOnOriginal: boolean;
  failsOnMutant: boolean;
  deterministic5x: boolean;
  hasRealAssertions: boolean;
  noDuplicate: boolean;
}

export interface JudgeResult {
  accepted: boolean;
  checks: JudgeChecks;
  /** Primary failure reason code (null when accepted). */
  reason: keyof JudgeChecks | null;
  /** Detailed human- and LLM-readable feedback explaining what failed and why. */
  feedback: string;
  /** Optional diagnostics (e.g. failing check details, compiler output, test failures). */
  details?: string[];
}

export interface RoundState {
  round: number;
  phase: RoundPhase;
  attempt: number;
  file: string;
  mutant: MutantInfo | null;
  test: TestInfo | null;
  judge: JudgeResult | null;
  commit: string | null;
  costUsd: number;
  startedAt: string;
  updatedAt: string;
}

export type AgentRole = 'saboteur' | 'guardian' | 'judge' | 'reporter' | 'orchestrator';

export type EventType =
  | 'run_started'
  | 'run_paused'
  | 'run_done'
  | 'round_started'
  | 'mutant_planted'
  | 'mutant_discarded'
  | 'test_drafted'
  | 'accepted'
  | 'rejected'
  | 'needs_human'
  | 'committed'
  | 'resumed'
  | 'budget_stop'
  | 'stop_requested'
  | 'security_violation'
  | 'heartbeat'
  | 'sonar_check'
  | 'error';

export interface ArenaEvent {
  ts: string;
  round: number | null;
  agent: AgentRole;
  type: EventType;
  msg: string;
  data?: Record<string, unknown>;
}

/** Persistent, crash-safe state store backed by `state/`. */
export interface StateStore {
  readonly stateDir: string;
  loadRun(): Promise<RunState | null>;
  saveRun(run: RunState): Promise<void>;
  loadRound(round: number): Promise<RoundState | null>;
  saveRound(round: RoundState): Promise<void>;
  listRounds(): Promise<RoundState[]>;
  findResumableRound(): Promise<RoundState | null>;
  appendEvent(event: ArenaEvent): Promise<void>;
  readEvents(limit?: number): Promise<ArenaEvent[]>;
  requestStop(reason?: string): Promise<void>;
  clearStop(): Promise<void>;
  isStopRequested(): Promise<boolean>;
}

export interface PatchResult {
  ok: boolean;
  error?: string;
}

export interface TestRunResult {
  ok: boolean;
  numPassedTests: number;
  numFailedTests: number;
  failedTestNames: string[];
  durationMs: number;
  timedOut: boolean;
  rawOutput: string;
}

export interface CommandResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Isolated copy of `target/` in a temporary directory. */
export interface Sandbox {
  readonly id: string;
  readonly dir: string;
  applyPatch(patch: string): Promise<PatchResult>;
  writeFile(relativePath: string, content: string): Promise<void>;
  readFile(relativePath: string): Promise<string>;
  removeFile(relativePath: string): Promise<void>;
  runTypecheck(timeoutMs?: number): Promise<CommandResult>;
  runTests(testFiles?: string[], timeoutMs?: number): Promise<TestRunResult>;
  destroy(): Promise<void>;
}

export interface SandboxFactory {
  create(id: string): Promise<Sandbox>;
}

export interface JudgeInput {
  /** Path of the drafted test file relative to `target/` (e.g. `tests/chowkidar/coupons.minSpend.test.ts`). */
  testRelPath: string;
  /** Source code of the drafted test file. */
  testContent: string;
  /** Unified diff patch representing the mutant against `target/`. */
  mutantPatch: string;
  /** Target source file under test relative to `target/` (e.g. `src/coupons.ts`). */
  targetFile?: string;
  /** Optional list of modified/added paths reported by git status/diff in the Guardian worktree. */
  changedPaths?: string[];
  /** Existing test directory to check duplicates against (defaults to `<targetDir>/tests/chowkidar`). */
  existingTestsDir?: string;
  /** Timeout per vitest execution in milliseconds. */
  testTimeoutMs?: number;
}

export interface Judge {
  evaluate(input: JudgeInput): Promise<JudgeResult>;
}

export interface FileMutationSummary {
  killed: number;
  survived: number;
  noCoverage: number;
  timeout: number;
  total: number;
  score: number;
}

export interface MutationSummary {
  measuredAt: string;
  mutationScore: number;
  killed: number;
  timeout: number;
  survived: number;
  noCoverage: number;
  total: number;
  perFile: Record<string, FileMutationSummary>;
}

export interface MutationReportFile {
  summary: MutationSummary;
  report?: {
    files?: Record<
      string,
      {
        mutants?: Array<{
          id?: string;
          mutatorName?: string;
          replacement?: string;
          status?: string;
          location?: {
            start?: { line?: number; column?: number };
            end?: { line?: number; column?: number };
          };
        }>;
      }
    >;
  };
}

export interface MutationScorer {
  run(options?: { outPath?: string; timeoutMs?: number }): Promise<MutationSummary>;
}

export interface SonarStatus {
  status: 'OK' | 'WARN' | 'ERROR' | 'NONE' | 'UNKNOWN';
  url?: string;
  newIssues?: number;
}

export interface ReportInput {
  run: RunState | null;
  rounds: RoundState[];
  events: ArenaEvent[];
  before: MutationReportFile | null;
  after: MutationReportFile | null;
  sonar?: SonarStatus;
}

export interface ReportOutput {
  html: string;
  markdown: string;
}
