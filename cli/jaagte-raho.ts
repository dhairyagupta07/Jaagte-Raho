import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { MutationReportFile, SonarStatus } from '../crew/src/contracts.js';
import { StrykerMutationScorer } from '../crew/src/mutation/index.js';
import { generateMorningReport } from '../crew/src/report/index.js';
import { FileStateStore } from '../crew/src/state/index.js';

function getRepoRoot(): string {
  // Works both from ts source (`cli/`) and compiled output (`crew/dist/cli/`).
  const dir = import.meta.dirname;
  if (dir.replace(/\\/g, '/').endsWith('/crew/dist/cli')) {
    return resolve(dir, '../../..');
  }
  return resolve(dir, '..');
}

async function readJsonOptional<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function parseFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function parseFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : undefined;
}

async function cmdStatus(stateDir: string): Promise<void> {
  const store = new FileStateStore(stateDir);
  const run = await store.loadRun();
  const stopRequested = await store.isStopRequested();
  const events = await store.readEvents(10);
  const resumable = await store.findResumableRound();

  if (!run) {
    console.log(`No run state found in ${stateDir}`);
    if (stopRequested) console.log('STOP file: PRESENT');
    return;
  }

  console.log(`Run ID:     ${run.runId}`);
  console.log(`Status:     ${run.status}${stopRequested ? ' (STOP requested)' : ''}`);
  console.log(`Started:    ${run.startedAt}`);
  console.log(`Baseline:   ${(run.baseline.mutationScore * 100).toFixed(1)}%`);
  console.log(
    `Counters:   rounds=${run.counters.rounds} accepted=${run.counters.accepted} rejected=${run.counters.rejected} needsHuman=${run.counters.needsHuman} spent=$${run.counters.spentUsd.toFixed(2)}`,
  );
  console.log(`Last done:  round ${run.lastCompletedRound}`);
  if (resumable) {
    console.log(`Resumable:  round ${resumable.round} (phase ${resumable.phase})`);
  }
  console.log('');
  console.log('Recent events:');
  if (events.length === 0) {
    console.log('  (none)');
  } else {
    for (const ev of events) {
      const roundTag = ev.round !== null ? `#${ev.round}` : '--';
      console.log(`  [${ev.ts}] ${roundTag} ${ev.agent}/${ev.type}: ${ev.msg}`);
    }
  }
}

async function cmdStop(stateDir: string, reason?: string): Promise<void> {
  const store = new FileStateStore(stateDir);
  await store.requestStop(reason ?? 'CLI stop requested');
  await store.appendEvent({
    ts: new Date().toISOString(),
    round: null,
    agent: 'orchestrator',
    type: 'stop_requested',
    msg: reason ?? 'Stop requested via CLI',
  });
  console.log(`STOP file written at ${join(stateDir, 'STOP')}`);
}

async function cmdReport(repoRoot: string, stateDir: string): Promise<void> {
  const store = new FileStateStore(stateDir);
  const run = await store.loadRun();
  const rounds = await store.listRounds();
  const events = await store.readEvents();

  const reportsDir = join(repoRoot, 'reports');
  const before = await readJsonOptional<MutationReportFile>(join(reportsDir, 'mutation-before.json'));
  const after = await readJsonOptional<MutationReportFile>(join(reportsDir, 'mutation-after.json'));
  const sonar = await readJsonOptional<SonarStatus>(join(reportsDir, 'sonar-status.json'));

  const output = generateMorningReport({
    run,
    rounds,
    events,
    before,
    after,
    sonar: sonar ?? undefined,
  });

  const htmlPath = join(reportsDir, 'morning-report.html');
  const mdPath = join(reportsDir, 'morning-report.md');
  await fs.mkdir(dirname(htmlPath), { recursive: true });
  await fs.writeFile(htmlPath, output.html, 'utf8');
  await fs.writeFile(mdPath, output.markdown, 'utf8');
  console.log(`Morning report written:\n  ${htmlPath}\n  ${mdPath}`);
}

async function cmdBaseline(repoRoot: string, args: string[]): Promise<void> {
  const after = parseFlag(args, '--after');
  const targetDir = join(repoRoot, 'target');
  const outPath = join(repoRoot, 'reports', after ? 'mutation-after.json' : 'mutation-before.json');
  const scorer = new StrykerMutationScorer({ targetDir, defaultOutPath: outPath });
  console.log(`Running Stryker mutation scan in ${targetDir}...`);
  const summary = await scorer.run({ outPath });
  console.log(
    `Mutation score: ${(summary.mutationScore * 100).toFixed(1)}% (${summary.killed} killed, ${summary.timeout} timeout, ${summary.survived} survived, ${summary.noCoverage} no coverage) → ${outPath}`,
  );
}

async function cmdPlugTest(repoRoot: string, args: string[]): Promise<void> {
  const scriptPath = join(repoRoot, 'scripts', 'plug-test.sh');
  const runs = parseFlagValue(args, '--runs') ?? '10';
  const runner = parseFlagValue(args, '--runner');
  const scriptArgs = [scriptPath, '--runs', runs];
  if (runner) {
    scriptArgs.push('--runner', runner);
  }
  const code = await new Promise<number>((resolvePromise) => {
    const child = spawn('bash', scriptArgs, { stdio: 'inherit', cwd: repoRoot });
    child.on('error', (err) => {
      console.error(`Failed to launch bash: ${err.message}`);
      resolvePromise(1);
    });
    child.on('close', (c) => resolvePromise(c ?? 1));
  });
  process.exitCode = code;
}

function printHelp(): void {
  console.log(`Jaagte Raho CLI

Usage:
  jaagte-raho status [--state-dir <dir>]
  jaagte-raho stop [--reason <text>] [--state-dir <dir>]
  jaagte-raho report [--state-dir <dir>]
  jaagte-raho baseline [--after]
  jaagte-raho plug-test [--runs N] [--runner "<cmd>"]
  jaagte-raho start                          (wired by Person B's orchestrator)
`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  const repoRoot = getRepoRoot();
  const stateDir = resolve(parseFlagValue(args, '--state-dir') ?? join(repoRoot, 'state'));

  switch (command) {
    case 'status':
      await cmdStatus(stateDir);
      break;
    case 'stop':
      await cmdStop(stateDir, parseFlagValue(args, '--reason'));
      break;
    case 'report':
      await cmdReport(repoRoot, stateDir);
      break;
    case 'baseline':
      await cmdBaseline(repoRoot, args);
      break;
    case 'plug-test':
      await cmdPlugTest(repoRoot, args);
      break;
    case 'start':
      console.error(
        'The "start" command is owned by Person B (crew orchestrator). Wire it into cli/jaagte-raho.ts.',
      );
      process.exitCode = 1;
      break;
    default:
      printHelp();
      if (command && command !== '--help' && command !== '-h') {
        process.exitCode = 1;
      }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
