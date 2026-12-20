import type {
  ArenaEvent,
  FileMutationSummary,
  ReportInput,
  ReportOutput,
  RoundState,
} from '../contracts.js';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function pct(score: number | undefined): string {
  if (score === undefined || !Number.isFinite(score)) return '—';
  return `${(score * 100).toFixed(1)}%`;
}

function formatDuration(startedAt: string | undefined, endedAt: string | undefined): string {
  if (!startedAt || !endedAt) return '—';
  const ms = new Date(endedAt).getTime() - new Date(startedAt).getTime();
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const totalMin = Math.floor(ms / 60_000);
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;
}

function findLandmine(rounds: RoundState[]): RoundState | undefined {
  return rounds.find((r) => {
    const text = `${r.file} ${r.mutant?.description ?? ''} ${r.test?.path ?? ''}`.toLowerCase();
    return (
      (text.includes('clamp') || text.includes('stack') || text.includes('landmine')) &&
      r.judge?.accepted === true
    );
  });
}

function buildPerModuleBarsSvg(
  beforeFiles: Record<string, FileMutationSummary>,
  afterFiles: Record<string, FileMutationSummary>,
): string {
  const modules = [...new Set([...Object.keys(beforeFiles), ...Object.keys(afterFiles)])].sort();
  if (modules.length === 0) {
    return '<p class="muted">No per-module mutation data recorded yet.</p>';
  }

  const rowHeight = 40;
  const labelWidth = 148;
  const barAreaWidth = 340;
  const valueWidth = 98;
  const width = labelWidth + barAreaWidth + valueWidth;
  const height = modules.length * rowHeight + 28;

  const rows = modules
    .map((mod, idx) => {
      const y = idx * rowHeight + 18;
      const b = beforeFiles[mod]?.score ?? 0;
      const a = afterFiles[mod]?.score ?? b;
      const bW = Math.max(2, Math.round(b * barAreaWidth));
      const aW = Math.max(2, Math.round(a * barAreaWidth));
      const delta = a - b;
      const deltaStr =
        Object.keys(afterFiles).length === 0
          ? `${(b * 100).toFixed(0)}%`
          : `${(b * 100).toFixed(0)}% → ${(a * 100).toFixed(0)}%${delta > 0.001 ? ` (+${(delta * 100).toFixed(0)})` : ''}`;
      return `
      <g transform="translate(0,${y})">
        <text x="0" y="13" fill="#e5e7eb" font-size="12" font-family="ui-monospace,SFMono-Regular,Menlo,monospace">${escapeHtml(mod)}</text>
        <rect x="${labelWidth}" y="2" width="${barAreaWidth}" height="7" rx="3.5" fill="#1f2937"/>
        <rect x="${labelWidth}" y="2" width="${bW}" height="7" rx="3.5" fill="#64748b"/>
        <rect x="${labelWidth}" y="13" width="${barAreaWidth}" height="9" rx="4.5" fill="#1f2937"/>
        <rect x="${labelWidth}" y="13" width="${aW}" height="9" rx="4.5" fill="${a >= 0.8 ? '#10b981' : a >= 0.6 ? '#f59e0b' : '#f97316'}"/>
        <text x="${labelWidth + barAreaWidth + 10}" y="17" fill="#cbd5e1" font-size="11" font-family="ui-monospace,SFMono-Regular,Menlo,monospace">${escapeHtml(deltaStr)}</text>
      </g>`;
    })
    .join('\n');

  return `<svg viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="Per-module mutation score before and after">
    <text x="${labelWidth}" y="10" fill="#94a3b8" font-size="10" font-family="system-ui,sans-serif">TOP BAR: BEFORE · BOTTOM BAR: AFTER</text>
    ${rows}
  </svg>`;
}

function rejectedAttempts(rounds: RoundState[], events: ArenaEvent[]): Array<{ round: number | null; reason: string; detail: string }> {
  const fromEvents = events
    .filter((e) => e.type === 'rejected' || e.type === 'security_violation')
    .map((e) => ({
      round: e.round,
      reason: e.type === 'security_violation' ? 'security_violation' : String(e.data?.reason ?? 'judge_rejected'),
      detail: e.msg,
    }));
  if (fromEvents.length > 0) return fromEvents;

  return rounds
    .filter((r) => r.judge && !r.judge.accepted)
    .map((r) => ({
      round: r.round,
      reason: r.judge?.reason ?? 'rejected',
      detail: r.judge?.feedback ?? 'Rejected by Judge',
    }));
}

export function generateMorningReport(input: ReportInput): ReportOutput {
  const { run, rounds, events, before, after, sonar } = input;
  const acceptedRounds = rounds.filter((r) => r.judge?.accepted === true);
  const needsHumanRounds = rounds.filter((r) => r.phase === 'NEEDS_HUMAN');
  const rejections = rejectedAttempts(rounds, events);
  const resumes = events.filter((e) => e.type === 'resumed').length;
  const heartbeats = events.filter((e) => e.type === 'heartbeat').length;
  const securityViolations = events.filter((e) => e.type === 'security_violation').length;
  const landmine = findLandmine(rounds);

  const beforeScore = before?.summary.mutationScore ?? run?.baseline.mutationScore;
  const afterScore = after?.summary.mutationScore;
  const firstEventTs = run?.startedAt ?? events[0]?.ts;
  const lastEventTs = events[events.length - 1]?.ts ?? rounds[rounds.length - 1]?.updatedAt;
  const duration = formatDuration(firstEventTs, lastEventTs);
  const totalCost =
    run?.counters.spentUsd ?? rounds.reduce((sum, r) => sum + (r.costUsd || 0), 0);

  const testsAddedCount = acceptedRounds.length;
  const needsHumanCount = needsHumanRounds.length;
  const saboteurWins = needsHumanCount;
  const guardianWins = testsAddedCount;
  const difficulty = run?.config.difficulty ?? 1;

  const sonarLabel = sonar?.status ?? 'UNKNOWN';
  const sonarIssues = sonar?.newIssues ?? 0;

  const headline = `Mutation score ${pct(beforeScore)} → ${pct(afterScore)} · ${testsAddedCount} test${testsAddedCount === 1 ? '' : 's'} added · ${needsHumanCount} need a human · run ${duration} · $${totalCost.toFixed(2)}`;

  const beforeFiles = before?.summary.perFile ?? {};
  const afterFiles = after?.summary.perFile ?? {};
  const undoCmd = 'git rm -rf target/tests/chowkidar && git commit -m "revert: remove agent-generated chowkidar tests"';

  const testsAddedRowsHtml =
    acceptedRounds.length > 0
      ? acceptedRounds
          .map(
            (r) => `<tr>
          <td class="mono">#${r.round}</td>
          <td class="mono">${escapeHtml(r.file)}</td>
          <td>${escapeHtml(r.mutant?.description ?? 'Mutant killed')}</td>
          <td class="mono">${escapeHtml(r.test?.path ?? '—')}</td>
        </tr>`,
          )
          .join('\n')
      : '<tr><td colspan="4" class="muted">No tests accepted in this run yet.</td></tr>';

  const needsHumanHtml =
    needsHumanRounds.length > 0
      ? needsHumanRounds
          .map(
            (r) => `<li><strong>Round #${r.round}</strong> (<span class="mono">${escapeHtml(r.file)}</span>): ${escapeHtml(r.mutant?.description ?? 'Unresolved mutant')} — <em>${escapeHtml(r.judge?.feedback ?? 'Exceeded retry limit')}</em></li>`,
          )
          .join('\n')
      : '<li class="muted">None — every attempted mutant was resolved.</li>';

  const rejectionsHtml =
    rejections.length > 0
      ? rejections
          .map(
            (rj) => `<li><strong>${rj.round !== null ? `Round #${rj.round}` : 'System'}</strong> · <code>${escapeHtml(rj.reason)}</code> — ${escapeHtml(rj.detail)}</li>`,
          )
          .join('\n')
      : '<li class="muted">No rejected attempts recorded.</li>';

  const landmineHtml = landmine
    ? `<section class="card landmine">
      <h2>2. Landmine Caught</h2>
      <p><strong>Round #${landmine.round}</strong> caught the planted stacking/clamp landmine in <code>${escapeHtml(landmine.file)}</code>: ${escapeHtml(landmine.mutant?.description ?? 'clampNonNegative guard removed')}</p>
      <p class="muted">Pinned by <code>${escapeHtml(landmine.test?.path ?? '—')}</code></p>
    </section>`
    : `<section class="card">
      <h2>2. Landmine Call-Out</h2>
      <p class="muted">The planted stacking + <code>clampNonNegative</code> landmine in <code>src/cart.ts</code> was not yet caught in this run.</p>
    </section>`;

  const sonarBadgeClass =
    sonarLabel === 'OK' ? 'ok' : sonarLabel === 'ERROR' ? 'bad' : 'warn';

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Jaagte Raho — Morning Report</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b1020;
      --panel: #11182c;
      --border: #23304e;
      --text: #e5e7eb;
      --muted: #94a3b8;
      --accent: #f59e0b;
      --ok: #10b981;
      --bad: #ef4444;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px 16px 48px;
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: radial-gradient(circle at top right, #182342, var(--bg) 52%);
      color: var(--text);
      line-height: 1.5;
    }
    main { max-width: 920px; margin: 0 auto; display: grid; gap: 16px; }
    header.hero {
      background: linear-gradient(135deg, #16213e, #0f172a);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 22px;
    }
    .kicker { color: var(--accent); font-size: 12px; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase; }
    h1 { margin: 6px 0 8px; font-size: 26px; line-height: 1.2; }
    h2 { margin: 0 0 10px; font-size: 17px; color: #f8fafc; }
    .headline { margin: 0; color: #cbd5e1; font-size: 15px; }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 18px;
    }
    .landmine { border-color: rgba(245, 158, 11, 0.7); background: rgba(245, 158, 11, 0.08); }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
    .stat { background: #0f1629; border: 1px solid var(--border); border-radius: 10px; padding: 12px; }
    .stat .label { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; }
    .stat .val { font-size: 22px; font-weight: 700; margin-top: 2px; }
    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { padding: 8px 10px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
    th { color: var(--muted); font-weight: 600; font-size: 12px; }
    .mono, code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
    pre {
      margin: 8px 0 0;
      padding: 12px;
      border-radius: 10px;
      background: #0a0f1c;
      border: 1px solid var(--border);
      overflow-x: auto;
      font-size: 12px;
    }
    .badge {
      display: inline-block;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 700;
    }
    .badge.ok { background: rgba(16, 185, 129, 0.16); color: #34d399; }
    .badge.warn { background: rgba(245, 158, 11, 0.16); color: #fbbf24; }
    .badge.bad { background: rgba(239, 68, 68, 0.16); color: #f87171; }
    ul { margin: 0; padding-left: 18px; display: grid; gap: 6px; }
    .muted { color: var(--muted); }
    a { color: #60a5fa; }
    footer { text-align: center; color: var(--muted); font-size: 12px; padding-top: 6px; }
  </style>
</head>
<body>
  <main>
    <header class="hero">
      <div class="kicker">Jaagte Raho · Morning Report</div>
      <h1>1. Overnight Watch Summary</h1>
      <p class="headline">${escapeHtml(headline)}</p>
    </header>

    ${landmineHtml}

    <section class="card">
      <h2>3. Scoreboard (Saboteur vs Guardian)</h2>
      <div class="grid">
        <div class="stat"><div class="label">Guardian Wins</div><div class="val" style="color: var(--ok)">${guardianWins}</div></div>
        <div class="stat"><div class="label">Saboteur Wins</div><div class="val" style="color: var(--accent)">${saboteurWins}</div></div>
        <div class="stat"><div class="label">Rounds Seen</div><div class="val">${rounds.length}</div></div>
        <div class="stat"><div class="label">Difficulty</div><div class="val">L${difficulty}</div></div>
      </div>
    </section>

    <section class="card">
      <h2>4. Mutation Score by Module (Before vs After)</h2>
      ${buildPerModuleBarsSvg(beforeFiles, afterFiles)}
    </section>

    <section class="card">
      <h2>5. Tests Added (${testsAddedCount})</h2>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Round</th><th>Module</th><th>Bug Caught (Plain English)</th><th>Test File</th></tr></thead>
          <tbody>${testsAddedRowsHtml}</tbody>
        </table>
      </div>
    </section>

    <section class="card">
      <h2>6. Needs a Human (${needsHumanCount})</h2>
      <ul>${needsHumanHtml}</ul>
    </section>

    <section class="card">
      <h2>7. Rejected Attempts (${rejections.length})</h2>
      <ul>${rejectionsHtml}</ul>
    </section>

    <section class="card">
      <h2>8. SonarQube Cloud Status</h2>
      <p>
        <span class="badge ${sonarBadgeClass}">Gate: ${escapeHtml(sonarLabel)}</span>
        &nbsp; New issues: <strong>${sonarIssues}</strong>
        ${sonar?.url ? ` · <a href="${escapeHtml(sonar.url)}" target="_blank" rel="noreferrer">Open SonarQube project</a>` : ''}
      </p>
    </section>

    <section class="card">
      <h2>9. Run Health</h2>
      <div class="grid">
        <div class="stat"><div class="label">Status</div><div class="val">${escapeHtml(run?.status ?? 'unknown')}</div></div>
        <div class="stat"><div class="label">Uptime</div><div class="val">${escapeHtml(duration)}</div></div>
        <div class="stat"><div class="label">Resumes</div><div class="val">${resumes}</div></div>
        <div class="stat"><div class="label">Heartbeats</div><div class="val">${heartbeats}</div></div>
        <div class="stat"><div class="label">Security Alerts</div><div class="val">${securityViolations}</div></div>
        <div class="stat"><div class="label">Spent</div><div class="val">$${totalCost.toFixed(2)}</div></div>
      </div>
    </section>

    <section class="card">
      <h2>10. How to Undo</h2>
      <p class="muted">All accepted tests live exclusively under <code>target/tests/chowkidar/</code>. Revert them in one command:</p>
      <pre><code>${escapeHtml(undoCmd)}</code></pre>
    </section>

    <footer>Generated deterministically from <code>state/</code> and <code>reports/mutation-*.json</code> · Run ID: ${escapeHtml(run?.runId ?? 'n/a')}</footer>
  </main>
</body>
</html>
`;

  const moduleMdLines = [...new Set([...Object.keys(beforeFiles), ...Object.keys(afterFiles)])]
    .sort()
    .map((m) => `| \`${m}\` | ${pct(beforeFiles[m]?.score)} | ${pct(afterFiles[m]?.score)} |`);

  const markdown = [
    '# Jaagte Raho — Morning Report',
    '',
    '## 1. Headline',
    headline,
    '',
    '## 2. Landmine Call-Out',
    landmine
      ? `Caught in round #${landmine.round} (\`${landmine.file}\`): ${landmine.mutant?.description ?? 'clampNonNegative guard removed'}`
      : 'Planted stacking/clamp landmine in `src/cart.ts` not yet caught.',
    '',
    '## 3. Scoreboard',
    `- Guardian wins (accepted tests): ${guardianWins}`,
    `- Saboteur wins (needs human): ${saboteurWins}`,
    `- Difficulty reached: L${difficulty}`,
    '',
    '## 4. Per-Module Mutation Score',
    '| Module | Before | After |',
    '|---|---|---|',
    ...(moduleMdLines.length > 0 ? moduleMdLines : ['| — | — | — |']),
    '',
    `## 5. Tests Added (${testsAddedCount})`,
    ...(acceptedRounds.length > 0
      ? acceptedRounds.map(
          (r) => `- Round #${r.round} (\`${r.file}\`): ${r.mutant?.description ?? 'Mutant killed'} — \`${r.test?.path ?? '—'}\``,
        )
      : ['- None yet.']),
    '',
    `## 6. Needs a Human (${needsHumanCount})`,
    ...(needsHumanRounds.length > 0
      ? needsHumanRounds.map(
          (r) => `- Round #${r.round} (\`${r.file}\`): ${r.mutant?.description ?? 'Unresolved'} (${r.judge?.feedback ?? 'retry cap reached'})`,
        )
      : ['- None.']),
    '',
    `## 7. Rejected Attempts (${rejections.length})`,
    ...(rejections.length > 0
      ? rejections.map((rj) => `- ${rj.round !== null ? `Round #${rj.round}` : 'System'} \`${rj.reason}\`: ${rj.detail}`)
      : ['- None.']),
    '',
    '## 8. Sonar Status',
    `- Gate: **${sonarLabel}** · New issues: ${sonarIssues}${sonar?.url ? ` · ${sonar.url}` : ''}`,
    '',
    '## 9. Run Health',
    `- Status: ${run?.status ?? 'unknown'} · Uptime: ${duration} · Resumes: ${resumes} · Heartbeats: ${heartbeats} · Security alerts: ${securityViolations} · Cost: $${totalCost.toFixed(2)}`,
    '',
    '## 10. How to Undo',
    '```bash',
    undoCmd,
    '```',
    '',
  ].join('\n');

  return { html, markdown };
}
