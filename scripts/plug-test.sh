#!/usr/bin/env bash
set -euo pipefail

# Pull-the-plug resilience test harness (PLAN.md §10 / R6).
# Usage:
#   bash scripts/plug-test.sh [--runs 10] [--rounds 5] [--step-ms 80] [--runner "node scripts/fake-runner.mjs"]

RUNS=10
ROUNDS=5
STEP_MS=80
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNNER_CMD=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --runs) RUNS="$2"; shift 2 ;;
    --rounds) ROUNDS="$2"; shift 2 ;;
    --step-ms) STEP_MS="$2"; shift 2 ;;
    --runner) RUNNER_CMD="$2"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [[ -z "$RUNNER_CMD" ]]; then
  RUNNER_CMD="node $SCRIPT_DIR/fake-runner.mjs"
fi

echo "Running pull-the-plug test ($RUNS iterations, $ROUNDS rounds each)..."
PASS=0

for i in $(seq 1 "$RUNS"); do
  TMP_STATE="$(mktemp -d "${TMPDIR:-/tmp}/jr-plug-test-XXXXXX")"
  trap 'rm -rf "$TMP_STATE"' EXIT

  # 1. Start runner in background
  $RUNNER_CMD --state-dir "$TMP_STATE" --rounds "$ROUNDS" --step-ms "$STEP_MS" &
  PID=$!

  # 2. Wait until round >= 2 exists, then add a small random delay and kill -9 mid-phase
  WAITED=0
  while [[ ! -f "$TMP_STATE/rounds/0002.json" && $WAITED -lt 100 ]]; do
    sleep 0.05
    WAITED=$((WAITED + 1))
  done

  if [[ ! -f "$TMP_STATE/rounds/0002.json" ]]; then
    kill -9 "$PID" 2>/dev/null || true
    echo "FAIL [$i/$RUNS]: runner never reached round 2" >&2
    rm -rf "$TMP_STATE"
    exit 1
  fi

  # Random extra delay (50ms..450ms) so kills land across random phases
  RAND_DELAY="$(node -e "console.log(((Math.random() * 0.4) + 0.05).toFixed(3))")"
  sleep "$RAND_DELAY"
  kill -9 "$PID" 2>/dev/null || true
  wait "$PID" 2>/dev/null || true

  # 3. Snapshot completed rounds & artifact hashes before resume
  SNAPSHOT_FILE="$TMP_STATE/snapshot.json"
  node -e "
    const fs = require('node:fs');
    const path = require('node:path');
    const crypto = require('node:crypto');
    const stateDir = process.argv[1];
    const roundsDir = path.join(stateDir, 'rounds');
    const artDir = path.join(stateDir, 'artifacts');
    const hashFile = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    const completed = {};
    let interrupted = null;
    if (fs.existsSync(roundsDir)) {
      for (const f of fs.readdirSync(roundsDir).filter((x) => /^\d+\.json$/.test(x)).sort()) {
        const p = path.join(roundsDir, f);
        const raw = fs.readFileSync(p, 'utf8');
        const data = JSON.parse(raw);
        if (data.phase === 'DONE' || data.phase === 'NEEDS_HUMAN') {
          completed[f] = hashFile(p);
        } else if (!interrupted) {
          interrupted = { round: data.round, phase: data.phase };
        }
      }
    }
    const artifacts = {};
    if (fs.existsSync(artDir)) {
      for (const f of fs.readdirSync(artDir).sort()) {
        artifacts[f] = hashFile(path.join(artDir, f));
      }
    }
    fs.writeFileSync(process.argv[2], JSON.stringify({ completed, artifacts, interrupted }, null, 2));
  " "$TMP_STATE" "$SNAPSHOT_FILE"

  # 4. Restart runner against the same state directory
  $RUNNER_CMD --state-dir "$TMP_STATE" --rounds "$ROUNDS" --step-ms "$STEP_MS"

  # 5. Assert resume invariants
  node -e "
    const fs = require('node:fs');
    const path = require('node:path');
    const crypto = require('node:crypto');
    const stateDir = process.argv[1];
    const snap = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
    const expectedRounds = Number(process.argv[3]);
    const hashFile = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

    // Every round file must parse cleanly and reach DONE/NEEDS_HUMAN
    const roundsDir = path.join(stateDir, 'rounds');
    const files = fs.readdirSync(roundsDir).filter((x) => /^\d+\.json$/.test(x)).sort();
    if (files.length !== expectedRounds) {
      throw new Error('Expected ' + expectedRounds + ' rounds, got ' + files.length);
    }
    for (const f of files) {
      const r = JSON.parse(fs.readFileSync(path.join(roundsDir, f), 'utf8'));
      if (r.phase !== 'DONE' && r.phase !== 'NEEDS_HUMAN') {
        throw new Error('Round ' + f + ' stuck in phase ' + r.phase);
      }
    }

    // Completed round hashes must be unchanged
    for (const [f, oldHash] of Object.entries(snap.completed)) {
      const newHash = hashFile(path.join(roundsDir, f));
      if (newHash !== oldHash) {
        throw new Error('Completed round ' + f + ' was modified after resume!');
      }
    }

    // Artifact hashes must be unchanged
    const artDir = path.join(stateDir, 'artifacts');
    for (const [f, oldHash] of Object.entries(snap.artifacts)) {
      const newHash = hashFile(path.join(artDir, f));
      if (newHash !== oldHash) {
        throw new Error('Artifact ' + f + ' was modified after resume!');
      }
    }

    // Events must parse and include a resumed event when a round was interrupted
    const eventsRaw = fs.readFileSync(path.join(stateDir, 'events.ndjson'), 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
    const events = eventsRaw.map((l) => JSON.parse(l));
    const resumed = events.find((e) => e.type === 'resumed');
    if (snap.interrupted && !resumed) {
      throw new Error('Interrupted round ' + snap.interrupted.round + ' (' + snap.interrupted.phase + ') had no resumed event!');
    }
    if (snap.interrupted && resumed) {
      if (resumed.data?.fromRound !== snap.interrupted.round || resumed.data?.fromPhase !== snap.interrupted.phase) {
        throw new Error('Resume mismatch: expected round ' + snap.interrupted.round + '/' + snap.interrupted.phase + ', got ' + JSON.stringify(resumed.data));
      }
    }

    // Round counter must match expectedRounds (did not reset to 1)
    const run = JSON.parse(fs.readFileSync(path.join(stateDir, 'run.json'), 'utf8'));
    if (run.lastCompletedRound !== expectedRounds) {
      throw new Error('Expected lastCompletedRound=' + expectedRounds + ', got ' + run.lastCompletedRound);
    }
    const detail = snap.interrupted
      ? 'resumed round ' + snap.interrupted.round + ' from ' + snap.interrupted.phase
      : 'no in-flight round at kill instant';
    console.log('PASS [' + process.argv[4] + '/' + process.argv[5] + ']: ' + detail + ', ' + Object.keys(snap.completed).length + ' completed unchanged');
  " "$TMP_STATE" "$SNAPSHOT_FILE" "$ROUNDS" "$i" "$RUNS"

  rm -rf "$TMP_STATE"
  trap - EXIT
  PASS=$((PASS + 1))
done

echo "All $PASS/$RUNS pull-the-plug checks PASSED."
