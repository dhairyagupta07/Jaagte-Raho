import { promises as fs } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type {
  FileMutationSummary,
  MutationReportFile,
  MutationScorer,
  MutationSummary,
} from '../contracts.js';
import { runProcess } from '../sandbox/sandbox.js';

interface StrykerJson {
  files?: Record<
    string,
    {
      mutants?: Array<{
        status?: string;
      }>;
    }
  >;
}

/** Computes overall and per-file mutation scores from a Stryker JSON report. */
export function summarizeStrykerReport(report: StrykerJson, measuredAt = new Date().toISOString()): MutationSummary {
  const perFile: Record<string, FileMutationSummary> = {};
  let killed = 0;
  let survived = 0;
  let noCoverage = 0;
  let timeout = 0;
  let total = 0;

  for (const [file, data] of Object.entries(report.files ?? {})) {
    const s: FileMutationSummary = {
      killed: 0,
      survived: 0,
      noCoverage: 0,
      timeout: 0,
      total: 0,
      score: 0,
    };
    for (const m of data.mutants ?? []) {
      s.total++;
      if (m.status === 'Killed') s.killed++;
      else if (m.status === 'Survived') s.survived++;
      else if (m.status === 'NoCoverage') s.noCoverage++;
      else if (m.status === 'Timeout') s.timeout++;
    }
    const detected = s.killed + s.timeout;
    const valid = detected + s.survived + s.noCoverage;
    s.score = valid > 0 ? detected / valid : 0;
    perFile[file.replace(/\\/g, '/')] = s;

    killed += s.killed;
    survived += s.survived;
    noCoverage += s.noCoverage;
    timeout += s.timeout;
    total += s.total;
  }

  const valid = killed + timeout + survived + noCoverage;
  return {
    measuredAt,
    mutationScore: valid > 0 ? (killed + timeout) / valid : 0,
    killed,
    timeout,
    survived,
    noCoverage,
    total,
    perFile,
  };
}

export class StrykerMutationScorer implements MutationScorer {
  readonly targetDir: string;
  readonly strykerReportPath: string;
  readonly defaultOutPath: string;

  constructor(options: { targetDir: string; defaultOutPath?: string }) {
    this.targetDir = resolve(options.targetDir);
    this.strykerReportPath = join(this.targetDir, 'reports', 'mutation', 'mutation.json');
    this.defaultOutPath = options.defaultOutPath
      ? resolve(options.defaultOutPath)
      : resolve(this.targetDir, '../reports/mutation-before.json');
  }

  async run(options?: { outPath?: string; timeoutMs?: number }): Promise<MutationSummary> {
    const timeoutMs = options?.timeoutMs ?? 5 * 60_000;
    const outPath = options?.outPath ? resolve(options.outPath) : this.defaultOutPath;
    const strykerBin = join(this.targetDir, 'node_modules', '@stryker-mutator', 'core', 'bin', 'stryker.js');

    const res = await runProcess(process.execPath, [strykerBin, 'run'], {
      cwd: this.targetDir,
      timeoutMs,
    });
    if (res.timedOut) {
      throw new Error(`Stryker timed out after ${timeoutMs}ms`);
    }
    if (!res.ok) {
      const detail = [res.stderr, res.stdout].filter(Boolean).join('\n').trim();
      throw new Error(`Stryker failed (exit ${res.exitCode}): ${detail}`);
    }

    const raw = await fs.readFile(this.strykerReportPath, 'utf8');
    const report = JSON.parse(raw) as MutationReportFile['report'];
    const summary = summarizeStrykerReport(report ?? {});

    await fs.mkdir(dirname(outPath), { recursive: true });
    await fs.writeFile(outPath, `${JSON.stringify({ summary, report }, null, 2)}\n`, 'utf8');
    return summary;
  }
}
