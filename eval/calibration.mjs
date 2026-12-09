#!/usr/bin/env node
/**
 * Compare calibrations on calibration-test sessions (cross-replay: every calibration is applied
 * to every session).
 *
 *   node eval/calibration.mjs                 # calibration-test logs in eval/logs/
 *   node eval/calibration.mjs a.json b.json   # specific logs
 *
 * Writes eval/results/calibration.csv (each calibration × session), calibration_targets.csv
 * (each calibration × target), calibration.svg (chart) and calibration.json. Needs Node 23.6+.
 */
import { readFileSync, readdirSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configFor, modeOf, scoreCues, compare, group, chartSvg } from './calibration.ts';

const here = dirname(fileURLToPath(import.meta.url));
const logDir = join(here, 'logs');
const outDir = join(here, 'results');

let files = process.argv.slice(2);
if (!files.length && existsSync(logDir)) {
  files = readdirSync(logDir).filter((f) => f.endsWith('.json')).map((f) => join(logDir, f));
}
const logs = files
  .map((f) => ({ file: basename(f, '.json'), log: JSON.parse(readFileSync(f, 'utf8')) }))
  .filter((l) => l.log.kind === 'calibration');
if (!logs.length) {
  console.error(`No calibration-test logs found. Put the downloaded gazepause-calibration-*.json files in ${logDir}`);
  process.exit(1);
}

// Each session brings its calibration. Name them by mode (+ a number if a mode repeats).
const counts = {};
const cals = logs.map((l) => {
  const mode = modeOf(l.log.calibration);
  counts[mode] = (counts[mode] ?? 0) + 1;
  return { mode, n: counts[mode], file: l.file, cal: l.log.calibration, cfg: configFor(l.log.calibration) };
});
for (const c of cals) c.label = counts[c.mode] > 1 ? `${c.mode} #${c.n}` : c.mode;

const f1 = (v) => (Number.isFinite(v) ? v.toFixed(1) : '–');
const pct = (v) => (Number.isFinite(v) ? `${Math.round(v * 100)}%` : '–');

console.log('\nCalibrations (from the sessions they were active in)');
console.log('  name             yaw ±   up    down   eye gain yaw / pitch   measured L / R / U / D');
for (const c of cals) {
  const g = c.cfg;
  const m = c.cal?.measured;
  const gains = `${f1(g.eyeYawGain)} / ${f1(g.eyePitchGain)}${c.cal?.eyeGains ? ' (fitted)' : ' (default)'}`;
  console.log(
    `  ${c.label.padEnd(15)} ${f1(g.yawLimit).padStart(5)} ${f1(g.pitchUpLimit).padStart(5)} ${f1(g.pitchDownLimit).padStart(6)}   ${gains.padEnd(22)} ` +
      (m ? `${f1(m.left)} / ${f1(m.right)} / ${f1(m.up)} / ${f1(m.down)}` : '–'),
  );
}

console.log('\nSessions');
for (const [i, l] of logs.entries()) {
  const targets = l.log.cues.filter((c) => c.kind === 'target').length;
  const sec = (l.log.endedAt - l.log.startedAt) / 1000;
  console.log(`  ${l.file}: ${targets} targets, ${(sec / 60).toFixed(1)} min, ${l.log.frames.length} frames, recorded with ${cals[i].label}` + (l.log.complete ? '' : '  [stopped early]'));
}

// ---- cross-replay ----
const pairRows = [];
const pooled = [];
const targetRows = [];
for (const c of cals) {
  const all = [];
  for (const [i, l] of logs.entries()) {
    const res = scoreCues(l.log, c.cfg);
    all.push(...res);
    const cmp = compare(res);
    pairRows.push({ calibration: c.label, session: l.file, own: cals[i] === c, ...flat(cmp) });
  }
  pooled.push({ label: c.label, mode: c.mode, c: compare(all) });
  const keys = [...new Set(all.map((r) => `${r.onScreen ? 'on' : 'off'}|${r.style}|${r.target}`))];
  for (const k of keys) {
    const [where, style, target] = k.split('|');
    const g = group(all.filter((r) => `${r.onScreen ? 'on' : 'off'}|${r.style}|${r.target}` === k));
    targetRows.push({ calibration: c.label, where, style, target, hitRate: round(g.hitRate), clearance: round(g.clearance) });
  }
}

function flat(cmp) {
  const o = {};
  for (const k of ['eyes', 'head', 'off']) {
    o[`${k}Hit`] = round(cmp[k].hitRate);
    o[`${k}Clear`] = round(cmp[k].clearance);
    o[`${k}Worst`] = round(cmp[k].worstClearance);
  }
  return o;
}
function round(v) {
  return Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null;
}

const head = '  calibration      on screen: eyes   head        off screen      (hit rate · median clearance · worst)';
console.log('\nAll sessions pooled');
console.log(head);
for (const p of pooled) {
  const cell = (g) => `${pct(g.hitRate).padStart(4)} ${f1(g.clearance).padStart(5)}° ${f1(g.worstClearance).padStart(5)}°`;
  console.log(`  ${p.label.padEnd(15)}  ${cell(p.c.eyes)}  ${cell(p.c.head)}  ${cell(p.c.off)}`);
}

console.log('\nEach calibration on each session (* = its own session)');
for (const r of pairRows) {
  console.log(
    `  ${r.calibration.padEnd(15)} on ${r.session}${r.own ? ' *' : '  '}  eyes ${pct(r.eyesHit)}  head ${pct(r.headHit)}  off ${pct(r.offHit)}`,
  );
}

console.log('\nTargets with misclassified frames');
const bad = targetRows.filter((r) => r.hitRate !== null && r.hitRate < 1).sort((a, b) => a.hitRate - b.hitRate);
if (!bad.length) console.log('  none');
for (const r of bad) {
  console.log(`  ${r.calibration.padEnd(15)} ${r.where.padEnd(3)} ${r.style.padEnd(7)} ${r.target.padEnd(20)} ${pct(r.hitRate).padStart(4)}  clearance ${f1(r.clearance)}°`);
}

mkdirSync(outDir, { recursive: true });
const csv = (rows) => {
  const cols = Object.keys(rows[0]);
  return [cols.join(','), ...rows.map((r) => cols.map((c) => r[c] ?? '').join(','))].join('\n') + '\n';
};
writeFileSync(join(outDir, 'calibration.csv'), csv(pairRows));
writeFileSync(join(outDir, 'calibration_targets.csv'), csv(targetRows));
writeFileSync(join(outDir, 'calibration.svg'), chartSvg(pooled));
writeFileSync(
  join(outDir, 'calibration.json'),
  JSON.stringify(
    {
      logs: logs.map((l) => l.file),
      calibrations: cals.map((c) => ({ label: c.label, file: c.file, config: c.cfg, measured: c.cal?.measured ?? null, eyeGains: c.cal?.eyeGains ?? null })),
      pooled: pooled.map((p) => ({ label: p.label, ...flat(p.c) })),
    },
    null,
    2,
  ) + '\n',
);
console.log(`\nWrote eval/results/calibration.csv, calibration_targets.csv, calibration.svg, calibration.json\n`);
