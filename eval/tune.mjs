#!/usr/bin/env node
/**
 * Tune T, B and D from recorded sessions (M6).
 *
 *   node eval/tune.mjs                 # all logs in eval/logs/
 *   node eval/tune.mjs a.json b.json   # specific logs
 *
 * Writes eval/results/tuning.csv (every T × D setting) and eval/results/tuning.svg (chart),
 * and prints the recommended values. Needs Node 23.6+ (runs the TypeScript directly).
 */
import { readFileSync, readdirSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sweep, choose, chartSvg } from './analyze.ts';

const here = dirname(fileURLToPath(import.meta.url));
const logDir = join(here, 'logs');
const outDir = join(here, 'results');

let files = process.argv.slice(2);
if (!files.length) {
  files = existsSync(logDir)
    ? readdirSync(logDir).filter((f) => f.endsWith('.json')).map((f) => join(logDir, f))
    : [];
}
if (!files.length) {
  console.error(`No logs found. Put the downloaded gazepause-*.json files in ${logDir}`);
  process.exit(1);
}

// Calibration-test logs are analysed by eval/calibration.mjs instead.
const logs = files
  .map((f) => ({ file: basename(f), log: JSON.parse(readFileSync(f, 'utf8')) }))
  .filter((l) => l.log.kind !== 'calibration');
if (!logs.length) {
  console.error('No scripted or free sessions found.');
  process.exit(1);
}

console.log('\nSessions');
for (const { file, log } of logs) {
  const sec = (log.endedAt - log.startedAt) / 1000;
  const fps = log.frames.length / sec;
  const cues = log.cues.reduce((m, c) => ((m[c.kind] = (m[c.kind] ?? 0) + 1), m), {});
  const cueText = Object.entries(cues).map(([k, n]) => `${n} ${k}`).join(', ') || 'no cues';
  const flags = [!log.complete && 'stopped early', fps < 8 && `low frame rate`].filter(Boolean).join(', ');
  console.log(
    `  ${file}: ${log.kind}, ${(sec / 60).toFixed(1)} min, ${log.frames.length} frames (${fps.toFixed(1)} fps), ${cueText}` +
      (flags ? `  [${flags}]` : ''),
  );
}

const rows = sweep(logs.map((l) => l.log));
const choice = choose(rows);

const fmt = (v, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '–');
console.log('\nSweep (false = glance + watching in scripted sessions; corner and free pauses shown apart)');
console.log('   T     D   false (gl/wa)  missed  acc.resume  B needed p95  resume lag  corner  free');
for (const r of rows) {
  const mark = r.T === choice.T && r.D === choice.D ? '  ◀' : '';
  console.log(
    `  ${r.T.toFixed(1).padStart(3)}  ${r.D.toFixed(1)}   ${String(r.falsePauses).padStart(3)} (${r.falseGlance}/${r.falseWatching})`.padEnd(29) +
      `${r.missed}/${r.awayEvents}`.padStart(6) +
      String(r.accidentalResumes).padStart(10) +
      `${fmt(r.bNeededP95)} s`.padStart(14) +
      `${fmt(r.resumeLatency)} s`.padStart(12) +
      String(r.cornerPauses).padStart(8) +
      String(r.freePauses).padStart(6) +
      mark,
  );
}

console.log(`\nRecommended:  T = ${choice.T} s   B = ${choice.B} s   D = ${choice.D} s   (rewind T + B = ${(choice.T + choice.B).toFixed(1)} s)`);
for (const n of choice.notes) console.log(`  note: ${n}`);

mkdirSync(outDir, { recursive: true });
const cols = Object.keys(rows[0]);
writeFileSync(join(outDir, 'tuning.csv'), [cols.join(','), ...rows.map((r) => cols.map((c) => r[c]).join(','))].join('\n') + '\n');
writeFileSync(join(outDir, 'tuning.svg'), chartSvg(rows, choice.D, choice.T));
writeFileSync(join(outDir, 'choice.json'), JSON.stringify({ ...choice, logs: logs.map((l) => l.file) }, null, 2) + '\n');
console.log(`\nWrote ${join('eval', 'results')}/tuning.csv, tuning.svg, choice.json\n`);
