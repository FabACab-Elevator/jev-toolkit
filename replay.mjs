#!/usr/bin/env node
/**
 * Replay harness: score backends against a person's labels on one lane.
 *
 *   node replay.mjs danny-relevance --labels labels/danny-relevance.jsonl --backends jev,haiku,gemini
 *
 * Labels file: one JSON object per line, { "text": "...", "label": "keep", "split"?: "tune"|"holdout" }.
 * Rows without a split are assigned by a hash of the text, about half each, so
 * the same item always lands on the same side. Only the holdout half is scored
 * (pass --all to include tune rows); reword questions on the tune half only.
 *
 * Unanswered rows count against agreement, so a flaky backend can't look better
 * by skipping hard items.
 *
 * For each backend it prints: holdout rows, agreement with the labels and its
 * 95% Wilson interval, critical misses, unanswered rows, option-name
 * invariance (choice questions only), a Brier score where the lane gives label
 * probabilities, median latency, cost, and PASS / FAIL / TOO FEW against the
 * lane's bar. The bar is set in the lane file before any run.
 *
 * Then, because each vendor's 0.9 means something different, it compares
 * backends by confidence, two ways: a reliability table per backend (rows,
 * accuracy and mean confidence in each confidence band, and the expected
 * calibration error), and coverage at the bar (the share of rows a backend
 * could decide on its own, above its own confidence threshold, while holding
 * the lane's agreement bar and critical-miss limit). Last, a paired McNemar
 * test for each pair of backends on the same rows.
 *
 * The data gate applies: a backend that may not see the lane's text is skipped
 * and the table says why. Results (hashes, never text) go to replays/.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { decide, dataGate, BACKENDS } from './backends.mjs';
import { logDir, sha256, itemSha } from './decision-log.mjs';
import { loadLane, prepareFor } from './lanes/index.mjs';


export function splitOf(row) {
  if (row.split === 'tune' || row.split === 'holdout') return row.split;
  return parseInt(sha256(row.text).slice(-1), 16) % 2 === 0 ? 'tune' : 'holdout';
}

/** 95% Wilson score interval for k successes in n trials. */
export function wilson(k, n, z = 1.96) {
  if (!n) return [0, 0];
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, (c - m) / d), Math.min(1, (c + m) / d)];
}

/**
 * Rename every choice option to a neutral letter (A, B, C...) with the meaning
 * kept in the definition. Returns the new questions and a map back to the real
 * names. Jev follows option names more than definitions (arXiv 2609.26758), so
 * a verdict that flips under this rename is leaning on the name.
 */
export function neutralizeChoices(questions) {
  const out = {};
  const back = {};
  let changed = false;
  for (const [key, q] of Object.entries(questions)) {
    if (q.type !== 'choice') {
      out[key] = q;
      continue;
    }
    changed = true;
    const criteria = {};
    back[key] = {};
    Object.entries(q.criteria).forEach(([opt, def], i) => {
      const letter = String.fromCharCode(65 + i);
      criteria[letter] = `${def}`;
      back[key][letter] = opt;
    });
    out[key] = { ...q, criteria };
  }
  return { questions: out, back, changed };
}

export function restoreChoices(answers, back) {
  if (!answers) return answers;
  const out = { ...answers };
  for (const [key, map] of Object.entries(back)) {
    const a = answers[key];
    if (!a) continue;
    const probabilities = {};
    for (const [letter, p] of Object.entries(a.probabilities || {})) probabilities[map[letter] ?? letter] = p;
    out[key] = { ...a, choice: map[a.choice] ?? a.choice, probabilities };
  }
  return out;
}

async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Score one backend on rows. Pure apart from the decide() calls.
 */
export async function scoreBackend({ lane, backend, rows, env = process.env, fetchImpl, anthropic, invariance = true, concurrency = 4 }) {
  const gate = dataGate(backend, lane.data, env);
  if (!gate.allowed) return { backend, skipped: gate.reason };
  if (!rows.length) return { backend, skipped: 'no rows to score' };

  // Each row gets its own state and questions (a box lane builds them from the item).
  const prepared = rows.map((row) => prepareFor(lane, { ...(row.input ?? {}), text: row.text }));
  const neutral = prepared.map((p) => (invariance ? neutralizeChoices(p.questions) : { changed: false }));
  const ask = (pick) => (row, i) => {
    const questions = pick(i);
    if (!questions) return null;
    return decide({ backend, dataClass: lane.data, state: prepared[i].state, questions, tag: `replay:${lane.name}`, env, fetchImpl, anthropic, timeoutMs: 10000 });
  };

  const base = await pool(rows, concurrency, ask((i) => prepared[i].questions));
  const renamed = neutral.some((x) => x.changed)
    ? await pool(rows, concurrency, ask((i) => (neutral[i].changed ? neutral[i].questions : null)))
    : null;

  let answered = 0;
  let agree = 0;
  let critical = 0;
  let flips = 0;
  let flipN = 0;
  let brierSum = 0;
  let brierN = 0;
  let cost = 0;
  const latencies = [];
  const confusion = {};
  const perRow = [];

  rows.forEach((row, i) => {
    const r = base[i];
    const predicted = r ? lane.verdict(r.answers, prepared[i].ctx) : null;
    const isCritical = Boolean(r && lane.criticalMiss?.(row.label, predicted));
    perRow.push({
      sha256: itemSha(row.text, row.input),
      label: row.label,
      predicted,
      confidence: r ? rowConfidence(lane, r.answers, prepared[i].ctx, predicted) : null,
      critical: isCritical,
    });
    if (!r) return;
    answered++;
    cost += r.costUsd || 0;
    latencies.push(r.latencyMs || 0);
    if (predicted === row.label) agree++;
    if (isCritical) critical++;
    confusion[row.label] ??= {};
    confusion[row.label][predicted] = (confusion[row.label][predicted] || 0) + 1;
    if (lane.labelProbabilities) {
      const probs = lane.labelProbabilities(r.answers);
      if (probs) {
        brierSum += lane.labels.reduce((s, l) => s + ((probs[l] ?? 0) - (l === row.label ? 1 : 0)) ** 2, 0);
        brierN++;
      }
    }
    if (renamed?.[i]) {
      flipN++;
      if (lane.verdict(restoreChoices(renamed[i].answers, neutral[i].back), prepared[i].ctx) !== predicted) flips++;
      cost += renamed[i].costUsd || 0;
    }
  });

  latencies.sort((a, b) => a - b);
  const n = rows.length;
  const bar = lane.bar || {};
  const agreement = n ? agree / n : 0;
  const tuneRows = rows.filter((row) => splitOf(row) === 'tune').length;
  let status;
  if (n > 0 && !answered) status = 'NO ANSWERS (check the key or server; JEV_DEBUG=1 shows why)';
  else if (n - tuneRows === 0 || n - tuneRows < (bar.minHoldout ?? 0)) status = 'TOO FEW';
  else if (agreement >= (bar.minAgreement ?? 0) && critical <= (bar.maxCriticalMisses ?? Infinity)) {
    // Tune rows are where the questions were reworded, so they can't vouch for a PASS.
    status = tuneRows ? 'NOT QUALIFYING (tune rows included; drop --all)' : 'PASS';
  } else status = 'FAIL';

  return {
    backend,
    model: base.find(Boolean)?.model ?? null,
    n,
    answered,
    unanswered: n - answered,
    tuneRows,
    agreement,
    ci95: wilson(agree, n),
    criticalMisses: critical,
    invarianceFlipRate: flipN ? flips / flipN : null,
    brier: brierN ? brierSum / brierN : null,
    latencyP50Ms: latencies[Math.floor(latencies.length / 2)] ?? null,
    costUsd: cost,
    confusion,
    status,
    calibration: calibrationBands(perRow),
    coverage: coverageAtBar(perRow, bar),
    rows: perRow,
  };
}

/**
 * The backend's confidence in its own verdict for one row: the lane's
 * `confidence(answers, ctx, verdict)` if it has one, else the probability the
 * lane's `labelProbabilities` gives the verdict. Null when the lane offers neither.
 */
export function rowConfidence(lane, answers, ctx, predicted) {
  if (lane.confidence) {
    const c = lane.confidence(answers, ctx, predicted);
    return typeof c === 'number' && Number.isFinite(c) ? Math.min(1, Math.max(0, c)) : null;
  }
  const probs = lane.labelProbabilities?.(answers);
  if (!probs || predicted == null) return null;
  const c = Number(probs[predicted]);
  return Number.isFinite(c) ? Math.min(1, Math.max(0, c)) : null;
}

export const BANDS = [
  [0, 0.5],
  [0.5, 0.6],
  [0.6, 0.7],
  [0.7, 0.8],
  [0.8, 0.9],
  [0.9, 0.95],
  [0.95, 1],
];

/**
 * Reliability table over answered rows that have a confidence: per band, the
 * rows, the share right, the mean confidence and the gap; plus the expected
 * calibration error (row-weighted mean of |accuracy - confidence|). The top
 * band includes 1.0.
 */
export function calibrationBands(perRow) {
  const answered = perRow.filter((r) => r.predicted != null);
  const scored = answered.filter((r) => r.confidence != null);
  if (!scored.length) return null;
  const bands = BANDS.map(([lo, hi], i) => {
    const inBand = scored.filter((r) => r.confidence >= lo && (r.confidence < hi || (i === BANDS.length - 1 && r.confidence <= hi)));
    const n = inBand.length;
    const accuracy = n ? inBand.filter((r) => r.predicted === r.label).length / n : null;
    const meanConfidence = n ? inBand.reduce((s, r) => s + r.confidence, 0) / n : null;
    return { lo, hi, n, accuracy, meanConfidence, gap: n ? accuracy - meanConfidence : null };
  });
  const ece = bands.reduce((s, b) => s + (b.n ? (b.n / scored.length) * Math.abs(b.gap) : 0), 0);
  return { rows: scored.length, withoutConfidence: answered.length - scored.length, ece, bands };
}

/**
 * Coverage at the lane's bar: rank answered rows by confidence, highest first,
 * and find the largest set above one threshold (ties go in or out together)
 * whose agreement meets bar.minAgreement and whose critical misses stay within
 * bar.maxCriticalMisses. Coverage is that set's share of all rows, unanswered
 * included, so it reads as "how much of this lane the backend could decide on
 * its own at the bar".
 */
export function coverageAtBar(perRow, bar = {}) {
  const n = perRow.length;
  const scored = perRow.filter((r) => r.predicted != null && r.confidence != null).sort((a, b) => b.confidence - a.confidence);
  if (!n || !scored.length) return null;
  const target = bar.minAgreement ?? 0;
  const maxCritical = bar.maxCriticalMisses ?? Infinity;
  let agree = 0;
  let critical = 0;
  let best = { covered: 0, threshold: null, agreement: null };
  for (let i = 0; i < scored.length; i++) {
    const r = scored[i];
    if (r.predicted === r.label) agree++;
    if (r.critical) critical++;
    const groupEnds = i === scored.length - 1 || scored[i + 1].confidence !== r.confidence;
    if (!groupEnds) continue;
    const k = i + 1;
    if (agree / k >= target && critical <= maxCritical) best = { covered: k, threshold: r.confidence, agreement: agree / k };
  }
  return { ...best, rows: n, coverage: best.covered / n, target };
}

/**
 * Exact two-sided McNemar test on rows both backends answered, matched by
 * position. Rows either backend left unanswered are counted apart (`skipped`),
 * so a backend's timeouts don't read as a quality gap; the main table's
 * agreement already counts them against it.
 */
export function mcnemar(rowsA, rowsB) {
  let b = 0;
  let c = 0;
  let skipped = 0;
  const n = Math.min(rowsA.length, rowsB.length);
  for (let i = 0; i < n; i++) {
    if (rowsA[i].predicted == null || rowsB[i].predicted == null) {
      skipped++;
      continue;
    }
    const a = rowsA[i].predicted === rowsA[i].label;
    const bb = rowsB[i].predicted === rowsB[i].label;
    if (a && !bb) b++;
    else if (!a && bb) c++;
  }
  const m = b + c;
  if (!m) return { onlyA: 0, onlyB: 0, skipped, p: 1 };
  const k = Math.min(b, c);
  let tail = 0;
  let term = 0.5 ** m; // C(m,0) / 2^m
  for (let j = 0; j <= k; j++) {
    if (j > 0) term = (term * (m - j + 1)) / j;
    tail += term;
  }
  return { onlyA: b, onlyB: c, skipped, p: Math.min(1, 2 * tail) };
}

const pct = (x) => (x == null ? 'n/a' : `${(x * 100).toFixed(1)}%`);

export function formatTable(lane, results) {
  const lines = [
    `Lane ${lane.name} (${lane.data ?? 'private'}), bar: agreement >= ${pct(lane.bar?.minAgreement)}, critical misses <= ${lane.bar?.maxCriticalMisses ?? 'any'}, holdout >= ${lane.bar?.minHoldout ?? 0}`,
    '',
    '| Backend | Rows | Agreement (95% CI) | Critical misses | Unanswered | Name-swap flips | Brier | p50 latency | Cost | Bar |',
    '|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const r of results) {
    if (r.skipped) {
      lines.push(`| ${r.backend} | skipped: ${r.skipped} | | | | | | | | |`);
      continue;
    }
    lines.push(
      `| ${r.backend} | ${r.n} | ${pct(r.agreement)} (${pct(r.ci95[0])}–${pct(r.ci95[1])}) | ${r.criticalMisses} | ${r.unanswered} | ${
        r.invarianceFlipRate == null ? 'n/a (no choice questions)' : pct(r.invarianceFlipRate)
      } | ${r.brier == null ? 'n/a' : r.brier.toFixed(3)} | ${r.latencyP50Ms ?? 'n/a'} ms | $${r.costUsd.toFixed(5)} | ${r.status} |`,
    );
  }
  return lines.join('\n');
}

const num = (x, d = 3) => (x == null ? 'n/a' : x.toFixed(d));

/** Reliability table and coverage at the bar, one block per backend. */
export function formatCalibration(lane, results) {
  const lines = [`Confidence bands and coverage at the bar (agreement >= ${pct(lane.bar?.minAgreement)}, critical misses <= ${lane.bar?.maxCriticalMisses ?? 'any'})`];
  for (const r of results) {
    if (r.skipped) continue;
    lines.push('', `${r.backend}:`);
    if (!r.calibration) {
      lines.push(r.answered ? '  no confidence (the lane gives no labelProbabilities or confidence, or none fit its verdicts)' : '  no answered rows');
      continue;
    }
    const without = r.calibration.withoutConfidence ? ` (${r.calibration.withoutConfidence} answered rows have no confidence and sit outside the bands)` : '';
    lines.push(`  ECE ${num(r.calibration.ece)} over ${r.calibration.rows} rows${without}`, '', '  | Band | Rows | Right | Mean confidence | Gap |', '  |---|---|---|---|---|');
    for (const b of r.calibration.bands) {
      lines.push(`  | ${b.lo.toFixed(2)}–${b.hi.toFixed(2)} | ${b.n} | ${pct(b.accuracy)} | ${pct(b.meanConfidence)} | ${b.gap == null ? 'n/a' : `${b.gap >= 0 ? '+' : ''}${(b.gap * 100).toFixed(1)} pts`} |`);
    }
    const c = r.coverage;
    lines.push(
      '',
      c && c.covered
        ? `  Coverage at the bar: ${pct(c.coverage)} (${c.covered} of ${c.rows} rows) at confidence >= ${num(c.threshold)}, agreement ${pct(c.agreement)}`
        : '  Coverage at the bar: 0% (no confidence threshold holds the bar)',
    );
  }
  return lines.join('\n');
}

/** McNemar for each pair of scored backends. */
export function formatPaired(results) {
  const scored = results.filter((r) => !r.skipped);
  if (scored.length < 2) return '';
  const lines = ['Paired (rows both answered): rows only one backend got right, and the exact McNemar p', '', '| A | B | Only A right | Only B right | Left out (unanswered) | p |', '|---|---|---|---|---|---|'];
  for (let i = 0; i < scored.length; i++) {
    for (let j = i + 1; j < scored.length; j++) {
      const m = mcnemar(scored[i].rows, scored[j].rows);
      lines.push(`| ${scored[i].backend} | ${scored[j].backend} | ${m.onlyA} | ${m.onlyB} | ${m.skipped} | ${m.p.toFixed(3)} |`);
    }
  }
  return lines.join('\n');
}

export function readLabels(file, lane) {
  const rows = fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l, i) => {
      const r = JSON.parse(l);
      if (typeof r.text !== 'string' || !lane.labels.includes(r.label)) {
        throw new Error(`${file} line ${i + 1}: needs "text" and a label in ${lane.labels.join('/')}`);
      }
      return r;
    });
  return rows;
}

async function main() {
  const args = process.argv.slice(2);
  const val = (f) => {
    const i = args.indexOf(f);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const name = args[0];
  const labelsFile = val('--labels');
  if (!name || name.startsWith('--') || !labelsFile) {
    console.error('usage: node replay.mjs <lane> --labels <file.jsonl> [--backends jev,clef,haiku,gemini] [--all] [--no-invariance]');
    process.exit(2);
  }
  const lane = await loadLane(name);
  const backends = (val('--backends') || 'jev').split(',').map((s) => s.trim());
  for (const b of backends) if (!BACKENDS.includes(b)) throw new Error(`unknown backend ${b}`);
  const all = readLabels(labelsFile, lane);
  const rows = args.includes('--all') ? all : all.filter((r) => splitOf(r) === 'holdout');
  console.error(`${all.length} labeled rows, scoring ${rows.length} (${args.includes('--all') ? 'all' : 'holdout'})`);

  const results = [];
  for (const backend of backends) {
    results.push(await scoreBackend({ lane, backend, rows, invariance: !args.includes('--no-invariance') }));
  }
  console.log(formatTable(lane, results));
  console.log(`\n${formatCalibration(lane, results)}`);
  const paired = formatPaired(results);
  if (paired) console.log(`\n${paired}`);

  const outDir = path.join(logDir(), 'replays');
  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, `${lane.name}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(out, JSON.stringify({ lane: lane.name, bar: lane.bar, labelsFile: path.basename(labelsFile), results }, null, 2));
  console.error(`saved ${out}`);
}

if (import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1] || '.')).href) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}
