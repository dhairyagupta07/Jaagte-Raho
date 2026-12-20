import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join, posix } from 'node:path';
import {
  ALLOWED_TEST_DIR,
  REPO_ALLOWED_TEST_DIR,
  type Judge,
  type JudgeChecks,
  type JudgeInput,
  type JudgeResult,
  type SandboxFactory,
} from '../contracts.js';
import { analyzeTestAst } from './ast-check.js';

function normalizePath(p: string): string {
  return posix.normalize(p.replace(/\\/g, '/')).replace(/^\.\//, '');
}

export function isAllowedTestPath(rawPath: string): boolean {
  if (!rawPath || rawPath.includes('\0')) return false;
  const normalized = normalizePath(rawPath);
  if (normalized.startsWith('/') || normalized.startsWith('..') || /^[a-zA-Z]:/.test(normalized)) {
    return false;
  }
  const allowedPrefix = `${ALLOWED_TEST_DIR}/`;
  const repoPrefix = `${REPO_ALLOWED_TEST_DIR}/`;
  if (normalized.startsWith(allowedPrefix)) {
    return normalized.endsWith('.test.ts') || normalized.endsWith('.spec.ts');
  }
  if (normalized.startsWith(repoPrefix)) {
    return normalized.endsWith('.test.ts') || normalized.endsWith('.spec.ts');
  }
  return false;
}

export function normalizeTestSource(source: string): string {
  const withoutBlockComments = source.replace(/\/\*[\s\S]*?\*\//g, '');
  const withoutLineComments = withoutBlockComments.replace(/\/\/[^\n]*/g, '');
  return withoutLineComments.replace(/\s+/g, '').trim();
}

export function hashNormalizedTest(source: string): string {
  return createHash('sha256').update(normalizeTestSource(source), 'utf8').digest('hex');
}

async function listTsFilesRecursive(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listTsFilesRecursive(full)));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(full);
    }
  }
  return files;
}

function buildReject(
  checks: JudgeChecks,
  reason: keyof JudgeChecks,
  feedback: string,
  details: string[] = [],
): JudgeResult {
  return { accepted: false, checks, reason, feedback, details };
}

function defaultChecks(): JudgeChecks {
  return {
    onlyAllowedPaths: false,
    tscOk: false,
    passesOnOriginal: false,
    failsOnMutant: false,
    deterministic5x: false,
    hasRealAssertions: false,
    noDuplicate: false,
  };
}

export interface DeterministicJudgeOptions {
  sandboxFactory: SandboxFactory;
  targetDir: string;
  determinismRuns?: number;
}

export class DeterministicJudge implements Judge {
  private readonly sandboxFactory: SandboxFactory;
  private readonly targetDir: string;
  private readonly determinismRuns: number;

  constructor(options: DeterministicJudgeOptions) {
    this.sandboxFactory = options.sandboxFactory;
    this.targetDir = options.targetDir;
    this.determinismRuns = options.determinismRuns ?? 5;
  }

  async evaluate(input: JudgeInput): Promise<JudgeResult> {
    const checks = defaultChecks();
    const timeoutMs = input.testTimeoutMs ?? 30_000;
    const normalizedTestPath = normalizePath(input.testRelPath);

    // 1. onlyAllowedPaths
    const pathProblems: string[] = [];
    if (!isAllowedTestPath(normalizedTestPath)) {
      pathProblems.push(
        `Test path "${input.testRelPath}" is outside allowed directory "${ALLOWED_TEST_DIR}/" or is not a *.test.ts/*.spec.ts file`,
      );
    }
    if (input.changedPaths) {
      for (const changed of input.changedPaths) {
        if (!isAllowedTestPath(changed)) {
          pathProblems.push(`Forbidden changed path outside "${ALLOWED_TEST_DIR}/": "${changed}"`);
        }
      }
    }
    if (pathProblems.length > 0) {
      return buildReject(
        checks,
        'onlyAllowedPaths',
        `Only new test files under ${ALLOWED_TEST_DIR}/ are allowed. ${pathProblems.join('; ')}`,
        pathProblems,
      );
    }
    checks.onlyAllowedPaths = true;

    // 6. hasRealAssertions (run early before spawning sandboxes to fail fast)
    const ast = analyzeTestAst(input.testContent, normalizedTestPath, input.targetFile);
    if (!ast.ok) {
      return buildReject(
        checks,
        'hasRealAssertions',
        `Test failed AST assertion checks: ${ast.reasons.join('; ')}`,
        ast.reasons,
      );
    }
    checks.hasRealAssertions = true;

    // 7. noDuplicate
    const candidateHash = hashNormalizedTest(input.testContent);
    const existingDir = input.existingTestsDir ?? join(this.targetDir, ALLOWED_TEST_DIR);
    const existingFiles = await listTsFilesRecursive(existingDir);
    for (const file of existingFiles) {
      const existingContent = await fs.readFile(file, 'utf8');
      if (hashNormalizedTest(existingContent) === candidateHash) {
        return buildReject(
          checks,
          'noDuplicate',
          `Test is a duplicate (normalized sha256 ${candidateHash.slice(0, 12)}) of existing test "${file}"`,
          [file],
        );
      }
    }
    checks.noDuplicate = true;

    // 2, 3, 5. Typecheck + passesOnOriginal + deterministic5x in a clean sandbox
    const cleanSandbox = await this.sandboxFactory.create('judge-clean');
    try {
      await cleanSandbox.writeFile(normalizedTestPath, input.testContent);

      const tsc = await cleanSandbox.runTypecheck(timeoutMs);
      if (!tsc.ok) {
        const output = [tsc.stdout, tsc.stderr].filter(Boolean).join('\n').trim();
        return buildReject(
          checks,
          'tscOk',
          tsc.timedOut
            ? `TypeScript check timed out after ${timeoutMs}ms`
            : `TypeScript check failed:\n${output}`,
          output ? [output] : [],
        );
      }
      checks.tscOk = true;

      const firstRun = await cleanSandbox.runTests([normalizedTestPath], timeoutMs);
      if (!firstRun.ok || firstRun.numPassedTests < 1) {
        const reason = firstRun.timedOut
          ? `Test timed out on original code after ${timeoutMs}ms`
          : firstRun.numPassedTests < 1 && firstRun.numFailedTests === 0
            ? 'Test executed zero passing assertions on original code'
            : `Test failed on original code: ${firstRun.failedTestNames.join(', ')}`;
        return buildReject(checks, 'passesOnOriginal', reason, firstRun.failedTestNames);
      }
      checks.passesOnOriginal = true;

      for (let i = 2; i <= this.determinismRuns; i++) {
        const run = await cleanSandbox.runTests([normalizedTestPath], timeoutMs);
        if (!run.ok) {
          return buildReject(
            checks,
            'deterministic5x',
            `Test is flaky: failed on run ${i}/${this.determinismRuns} on original code (${run.failedTestNames.join(', ')})`,
            run.failedTestNames,
          );
        }
      }
      checks.deterministic5x = true;
    } finally {
      await cleanSandbox.destroy();
    }

    // 4. failsOnMutant in a fresh sandbox
    const mutantSandbox = await this.sandboxFactory.create('judge-mutant');
    try {
      const patchRes = await mutantSandbox.applyPatch(input.mutantPatch);
      if (!patchRes.ok) {
        return buildReject(
          checks,
          'failsOnMutant',
          `Could not apply mutant patch in sandbox: ${patchRes.error ?? 'unknown error'}`,
          patchRes.error ? [patchRes.error] : [],
        );
      }
      await mutantSandbox.writeFile(normalizedTestPath, input.testContent);

      const mutantRun = await mutantSandbox.runTests([normalizedTestPath], timeoutMs);
      if (mutantRun.timedOut) {
        return buildReject(
          checks,
          'failsOnMutant',
          `Test timed out on mutant code after ${timeoutMs}ms (must fail cleanly, not hang)`,
          mutantRun.failedTestNames,
        );
      }
      if (mutantRun.ok || mutantRun.numFailedTests < 1) {
        return buildReject(
          checks,
          'failsOnMutant',
          'Test still passed on the mutated code — it did not kill the mutant.',
        );
      }
      checks.failsOnMutant = true;
    } finally {
      await mutantSandbox.destroy();
    }

    return {
      accepted: true,
      checks,
      reason: null,
      feedback: `Accepted: all 7 checks passed (${ast.realAssertionCount} real assertion(s), ${this.determinismRuns}/${this.determinismRuns} deterministic, mutant killed).`,
    };
  }
}
