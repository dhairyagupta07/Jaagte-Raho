import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type {
  CommandResult,
  PatchResult,
  Sandbox,
  SandboxFactory,
  TestRunResult,
} from '../contracts.js';

const SANDBOX_PREFIX = 'jr-arena-';
const EXCLUDED_TOP_LEVEL = new Set([
  'node_modules',
  '.stryker-tmp',
  'coverage',
  'reports',
  '.git',
]);
const EXCLUDED_REL_PATHS = new Set(['tests/chowkidar', 'tests/arena']);

function toPosix(p: string): string {
  return p.split(sep).join('/');
}

function sanitizeId(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48);
  return cleaned.length > 0 ? cleaned : 'sandbox';
}

function assertInsideRoot(rootDir: string, relPath: string): string {
  const normalizedRoot = resolve(rootDir);
  const fullPath = resolve(normalizedRoot, relPath);
  const rel = relative(normalizedRoot, fullPath);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Sandbox path escapes root: "${relPath}"`);
  }
  return fullPath;
}

function killProcessTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    killer.unref();
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Process already exited.
    }
  }
}

export async function runProcess(
  command: string,
  args: string[],
  options: { cwd: string; timeoutMs: number; input?: string },
): Promise<CommandResult> {
  return new Promise<CommandResult>((resolvePromise) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
    }, options.timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        ok: !timedOut && exitCode === 0,
        exitCode,
        stdout,
        stderr,
        timedOut,
      });
    };

    child.on('error', (err) => {
      stderr += err.message;
      finish(-1);
    });
    child.on('close', (code) => finish(code));

    if (options.input !== undefined) {
      child.stdin.write(options.input, 'utf8');
    }
    child.stdin.end();
  });
}

async function copyTargetTree(srcRoot: string, dstRoot: string): Promise<void> {
  await fs.mkdir(dstRoot, { recursive: true });
  await fs.cp(srcRoot, dstRoot, {
    recursive: true,
    filter: (sourcePath) => {
      const rel = toPosix(relative(srcRoot, sourcePath));
      if (!rel) return true;
      const top = rel.split('/')[0];
      if (EXCLUDED_TOP_LEVEL.has(top)) return false;
      for (const excl of EXCLUDED_REL_PATHS) {
        if (rel === excl || rel.startsWith(`${excl}/`)) return false;
      }
      return true;
    },
  });
  await fs.mkdir(join(dstRoot, 'tests', 'chowkidar'), { recursive: true });
}

interface VitestJsonReport {
  numPassedTests?: number;
  numFailedTests?: number;
  testResults?: Array<{
    name?: string;
    status?: string;
    assertionResults?: Array<{
      fullName?: string;
      title?: string;
      status?: string;
    }>;
  }>;
}

function parseVitestJson(raw: string): Omit<TestRunResult, 'durationMs' | 'timedOut' | 'rawOutput'> {
  try {
    const parsed = JSON.parse(raw) as VitestJsonReport;
    const failedTestNames: string[] = [];
    for (const suite of parsed.testResults ?? []) {
      const suiteFailed = suite.status === 'failed';
      let foundAssertionFailure = false;
      for (const assertion of suite.assertionResults ?? []) {
        if (assertion.status === 'failed') {
          foundAssertionFailure = true;
          failedTestNames.push(assertion.fullName ?? assertion.title ?? suite.name ?? 'unknown test');
        }
      }
      if (suiteFailed && !foundAssertionFailure) {
        failedTestNames.push(suite.name ?? 'failed test suite');
      }
    }
    const numPassedTests = parsed.numPassedTests ?? 0;
    const numFailedTests = parsed.numFailedTests ?? failedTestNames.length;
    return {
      ok: numFailedTests === 0 && failedTestNames.length === 0,
      numPassedTests,
      numFailedTests,
      failedTestNames,
    };
  } catch {
    return {
      ok: false,
      numPassedTests: 0,
      numFailedTests: 0,
      failedTestNames: ['<unparseable vitest output>'],
    };
  }
}

export class LocalSandbox implements Sandbox {
  readonly id: string;
  readonly dir: string;
  private readonly targetNodeModules: string;
  private readonly allowedPrefix: string;
  private destroyed = false;

  constructor(id: string, dir: string, targetNodeModules: string, allowedPrefix: string) {
    this.id = id;
    this.dir = resolve(dir);
    this.targetNodeModules = resolve(targetNodeModules);
    this.allowedPrefix = resolve(allowedPrefix);
  }

  async applyPatch(patch: string): Promise<PatchResult> {
    if (!patch.trim()) {
      return { ok: false, error: 'Patch is empty' };
    }
    const patchFile = join(this.dir, `.jr-patch-${randomBytes(6).toString('hex')}.patch`);
    await fs.writeFile(patchFile, patch, 'utf8');
    try {
      const baseFlags = ['--whitespace=nowarn'];
      let check = await runProcess('git', ['apply', '--check', ...baseFlags, patchFile], {
        cwd: this.dir,
        timeoutMs: 15_000,
      });
      let applyFlags = baseFlags;
      if (!check.ok) {
        // Retry ignoring line-ending / trailing-whitespace differences (e.g. LF patch vs CRLF file).
        const relaxedFlags = ['--whitespace=nowarn', '--ignore-whitespace'];
        const relaxedCheck = await runProcess('git', ['apply', '--check', ...relaxedFlags, patchFile], {
          cwd: this.dir,
          timeoutMs: 15_000,
        });
        if (!relaxedCheck.ok) {
          return {
            ok: false,
            error: (check.stderr || check.stdout || 'git apply --check failed').trim(),
          };
        }
        check = relaxedCheck;
        applyFlags = relaxedFlags;
      }
      const apply = await runProcess('git', ['apply', ...applyFlags, patchFile], {
        cwd: this.dir,
        timeoutMs: 15_000,
      });
      if (!apply.ok) {
        return {
          ok: false,
          error: (apply.stderr || apply.stdout || 'git apply failed').trim(),
        };
      }
      return { ok: true };
    } finally {
      await fs.unlink(patchFile).catch(() => {});
    }
  }

  async writeFile(relativePath: string, content: string): Promise<void> {
    const fullPath = assertInsideRoot(this.dir, relativePath);
    await fs.mkdir(dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, content, 'utf8');
  }

  async readFile(relativePath: string): Promise<string> {
    const fullPath = assertInsideRoot(this.dir, relativePath);
    return fs.readFile(fullPath, 'utf8');
  }

  async removeFile(relativePath: string): Promise<void> {
    const fullPath = assertInsideRoot(this.dir, relativePath);
    await fs.rm(fullPath, { force: true });
  }

  async runTypecheck(timeoutMs = 30_000): Promise<CommandResult> {
    const tscBin = join(this.targetNodeModules, 'typescript', 'bin', 'tsc');
    return runProcess(process.execPath, [tscBin, '--noEmit'], {
      cwd: this.dir,
      timeoutMs,
    });
  }

  async runTests(testFiles?: string[], timeoutMs = 30_000): Promise<TestRunResult> {
    const start = Date.now();
    const vitestBin = join(this.targetNodeModules, 'vitest', 'vitest.mjs');
    const reportPath = join(this.dir, `.jr-vitest-${randomBytes(6).toString('hex')}.json`);
    const args = [vitestBin, 'run', '--reporter=json', `--outputFile=${reportPath}`];
    if (testFiles && testFiles.length > 0) {
      args.push(...testFiles);
    }

    try {
      const res = await runProcess(process.execPath, args, {
        cwd: this.dir,
        timeoutMs,
      });
      const durationMs = Date.now() - start;
      if (res.timedOut) {
        return {
          ok: false,
          numPassedTests: 0,
          numFailedTests: 0,
          failedTestNames: ['<timeout>'],
          durationMs,
          timedOut: true,
          rawOutput: `${res.stdout}\n${res.stderr}`.trim(),
        };
      }
      const reportRaw = await fs.readFile(reportPath, 'utf8').catch(() => '');
      if (!reportRaw) {
        return {
          ok: false,
          numPassedTests: 0,
          numFailedTests: res.ok ? 0 : 1,
          failedTestNames: res.ok ? [] : ['<no vitest json output>'],
          durationMs,
          timedOut: false,
          rawOutput: `${res.stdout}\n${res.stderr}`.trim(),
        };
      }
      const parsed = parseVitestJson(reportRaw);
      return {
        ...parsed,
        ok: res.ok && parsed.ok,
        durationMs,
        timedOut: false,
        rawOutput: `${res.stdout}\n${res.stderr}`.trim(),
      };
    } finally {
      await fs.unlink(reportPath).catch(() => {});
    }
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;

    const resolvedDir = resolve(this.dir);
    const parentPrefix = this.allowedPrefix;
    if (!resolvedDir.startsWith(parentPrefix) || resolvedDir === parentPrefix) {
      throw new Error(`Refusing to destroy directory outside sandbox prefix: ${resolvedDir}`);
    }

    // Unlink symlink/junction first so rm never follows into real target/node_modules.
    const nodeModulesPath = join(resolvedDir, 'node_modules');
    await fs.unlink(nodeModulesPath).catch(() => {});
    await fs.rm(resolvedDir, { recursive: true, force: true });
  }
}

export class LocalSandboxFactory implements SandboxFactory {
  readonly targetDir: string;
  readonly baseTempDir: string;

  constructor(targetDir: string, baseTempDir: string = tmpdir()) {
    this.targetDir = resolve(targetDir);
    this.baseTempDir = resolve(baseTempDir);
  }

  async create(id: string): Promise<Sandbox> {
    const targetNodeModules = join(this.targetDir, 'node_modules');
    await fs.access(targetNodeModules);

    const unique = `${SANDBOX_PREFIX}${sanitizeId(id)}-${randomBytes(4).toString('hex')}`;
    const sandboxDir = join(this.baseTempDir, unique);
    await copyTargetTree(this.targetDir, sandboxDir);

    const symlinkType = process.platform === 'win32' ? 'junction' : 'dir';
    try {
      await fs.symlink(targetNodeModules, join(sandboxDir, 'node_modules'), symlinkType);
    } catch (err) {
      await fs.rm(sandboxDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }

    return new LocalSandbox(id, sandboxDir, targetNodeModules, join(this.baseTempDir, SANDBOX_PREFIX));
  }
}
