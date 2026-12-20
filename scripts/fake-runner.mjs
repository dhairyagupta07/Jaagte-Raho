// Standalone fake round runner for validating scripts/plug-test.sh independently of the LLM orchestrator.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
function getArg(name, fallback) {
  const idx = args.indexOf(name);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
}

const stateDir = path.resolve(getArg('--state-dir', 'state'));
const totalRounds = Number(getArg('--rounds', '5'));
const stepDelayMs = Number(getArg('--step-ms', '80'));

const runPath = path.join(stateDir, 'run.json');
const roundsDir = path.join(stateDir, 'rounds');
const eventsPath = path.join(stateDir, 'events.ndjson');
const artifactsDir = path.join(stateDir, 'artifacts');

const PHASES = [
  'PLANNED',
  'MUTANT_READY',
  'MUTANT_SURVIVES',
  'TEST_DRAFTED',
  'JUDGED',
  'COMMITTED',
  'DONE',
];

function atomicWrite(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  let lastErr;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  try { fs.unlinkSync(tmp); } catch {}
  throw lastErr;
}

function appendEvent(ev) {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.appendFileSync(eventsPath, `${JSON.stringify(ev)}\n`, 'utf8');
}

function roundFile(n) {
  return path.join(roundsDir, `${String(n).padStart(4, '0')}.json`);
}

function loadRound(n) {
  const p = roundFile(n);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function saveRound(r) {
  atomicWrite(roundFile(r.round), `${JSON.stringify(r, null, 2)}\n`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadOrInitRun() {
  if (fs.existsSync(runPath)) {
    return JSON.parse(fs.readFileSync(runPath, 'utf8'));
  }
  const run = {
    runId: `fake-${Date.now()}`,
    startedAt: new Date().toISOString(),
    status: 'running',
    config: { roundIntervalSec: 0, maxRounds: totalRounds, budgetUsd: 1, difficulty: 1 },
    baseline: { mutationScore: 0.415, measuredAt: new Date().toISOString() },
    counters: { rounds: 0, accepted: 0, rejected: 0, needsHuman: 0, spentUsd: 0 },
    lastCompletedRound: 0,
  };
  atomicWrite(runPath, `${JSON.stringify(run, null, 2)}\n`);
  appendEvent({
    ts: new Date().toISOString(),
    round: null,
    agent: 'orchestrator',
    type: 'run_started',
    msg: 'Fake runner started',
  });
  return run;
}

function findResumable() {
  if (!fs.existsSync(roundsDir)) return null;
  const files = fs
    .readdirSync(roundsDir)
    .filter((f) => /^\d+\.json$/.test(f))
    .sort();
  for (const f of files) {
    const r = JSON.parse(fs.readFileSync(path.join(roundsDir, f), 'utf8'));
    if (r.phase !== 'DONE' && r.phase !== 'NEEDS_HUMAN') return r;
  }
  return null;
}

async function runSingleRound(roundNum, existing, run) {
  let state = existing;
  if (!state) {
    const now = new Date().toISOString();
    state = {
      round: roundNum,
      phase: 'PLANNED',
      attempt: 1,
      file: 'src/shipping.ts',
      mutant: null,
      test: null,
      judge: null,
      commit: null,
      costUsd: 0.01,
      startedAt: now,
      updatedAt: now,
    };
    saveRound(state);
    appendEvent({
      ts: now,
      round: roundNum,
      agent: 'orchestrator',
      type: 'round_started',
      msg: `Round ${roundNum} planned`,
    });
  } else {
    appendEvent({
      ts: new Date().toISOString(),
      round: roundNum,
      agent: 'orchestrator',
      type: 'resumed',
      msg: `Resumed round ${roundNum} from phase ${state.phase}`,
      data: { fromRound: roundNum, fromPhase: state.phase },
    });
  }

  let idx = PHASES.indexOf(state.phase);
  while (idx < PHASES.length - 1) {
    await sleep(stepDelayMs);
    const nextPhase = PHASES[idx + 1];
    state.phase = nextPhase;
    state.updatedAt = new Date().toISOString();

    if (nextPhase === 'MUTANT_READY') {
      state.mutant = {
        id: `m${roundNum}`,
        description: `Fake mutant for round ${roundNum}`,
        patchPath: `state/mutants/m${roundNum}.patch`,
        survivesExistingSuite: false,
      };
    } else if (nextPhase === 'MUTANT_SURVIVES') {
      state.mutant.survivesExistingSuite = true;
    } else if (nextPhase === 'TEST_DRAFTED') {
      fs.mkdirSync(artifactsDir, { recursive: true });
      const artifactPath = path.join(artifactsDir, `round-${roundNum}.test.ts`);
      const content = `// fake artifact for round ${roundNum}\nexport const round = ${roundNum};\n`;
      if (!fs.existsSync(artifactPath)) {
        atomicWrite(artifactPath, content);
      }
      const sha256 = createHash('sha256').update(content).digest('hex');
      state.test = { path: `tests/chowkidar/fake-${roundNum}.test.ts`, sha256 };
    } else if (nextPhase === 'JUDGED') {
      state.judge = {
        accepted: true,
        checks: {
          onlyAllowedPaths: true,
          tscOk: true,
          passesOnOriginal: true,
          failsOnMutant: true,
          deterministic5x: true,
          hasRealAssertions: true,
          noDuplicate: true,
        },
        reason: null,
        feedback: 'Fake judge accepted',
      };
    } else if (nextPhase === 'COMMITTED') {
      state.commit = `fake-${roundNum}`;
    } else if (nextPhase === 'DONE') {
      run.counters.rounds = Math.max(run.counters.rounds, roundNum);
      run.counters.accepted++;
      run.lastCompletedRound = Math.max(run.lastCompletedRound, roundNum);
      atomicWrite(runPath, `${JSON.stringify(run, null, 2)}\n`);
    }

    saveRound(state);
    appendEvent({
      ts: state.updatedAt,
      round: roundNum,
      agent: 'orchestrator',
      type: nextPhase === 'DONE' ? 'committed' : 'heartbeat',
      msg: `Round ${roundNum} → ${nextPhase}`,
      data: { phase: nextPhase },
    });
    idx++;
  }
}

async function main() {
  const run = loadOrInitRun();
  const resumable = findResumable();
  if (resumable) {
    await runSingleRound(resumable.round, resumable, run);
  }

  for (let r = 1; r <= totalRounds; r++) {
    const existing = loadRound(r);
    if (existing && (existing.phase === 'DONE' || existing.phase === 'NEEDS_HUMAN')) {
      continue;
    }
    await runSingleRound(r, existing, run);
  }

  run.status = 'done';
  atomicWrite(runPath, `${JSON.stringify(run, null, 2)}\n`);
  appendEvent({
    ts: new Date().toISOString(),
    round: null,
    agent: 'orchestrator',
    type: 'run_done',
    msg: 'Fake runner finished',
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
