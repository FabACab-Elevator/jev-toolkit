#!/usr/bin/env node
/**
 * Label logged items for a lane, one keypress-and-enter at a time.
 *
 *   node label.mjs danny-relevance            label new rows from text-log/danny-relevance.jsonl
 *   node label.mjs danny-relevance --limit 150
 *
 * Shows each item's text (never the model's verdict, so the label is yours),
 * asks for a label, and appends { at, data, sha256, text, label } to
 * labels/<lane>.jsonl. Rows already labeled are skipped, so you can stop and
 * come back. Type a whole label or a letter that starts only one label; Enter
 * on its own skips an item; q quits. Labels on non-public lanes are purged with
 * the text log; public-lane labels are kept as the evaluation set.
 *
 * Needs text logging on for the lane (JEV_LOG_TEXT); labels/ stays on this
 * machine (gitignored). Feed the file to replay.mjs.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { appendJsonl, logDir } from './decision-log.mjs';
import { loadLane } from './lanes/index.mjs';

/**
 * Make captured text inert for the terminal: control characters (escape
 * sequences, carriage returns, backspaces) and bidi overrides are shown as
 * visible \\x.. or \\u{....} codes, so a post can't hide, move or rewrite
 * what the labeler sees. Newlines and tabs stay.
 */
export function inertText(text) {
  return String(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, (c) => {
    const n = c.codePointAt(0);
    return n <= 0xff ? `\\x${n.toString(16).padStart(2, '0')}` : `\\u{${n.toString(16)}}`;
  });
}

export function pendingRows(textRows, labeledShas) {
  const seen = new Set(labeledShas);
  const out = [];
  for (const r of textRows) {
    if (seen.has(r.sha256)) continue;
    seen.add(r.sha256);
    out.push(r);
  }
  return out;
}

/** An exact label, its number in the list (1-based), or a single letter that starts exactly one label. */
export function labelFromKey(key, labels) {
  const k = String(key).trim().toLowerCase();
  if (!k) return null;
  if (labels.includes(k)) return k;
  if (/^\d+$/.test(k)) return labels[Number(k) - 1] ?? null;
  if (k.length !== 1) return null;
  const hits = labels.filter((l) => l[0] === k);
  return hits.length === 1 ? hits[0] : null;
}

const readJsonl = (file) =>
  fs.existsSync(file)
    ? fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];

async function main() {
  const args = process.argv.slice(2);
  const name = args[0];
  if (!name) {
    console.error('usage: node label.mjs <lane> [--limit N]');
    process.exit(2);
  }
  const li = args.indexOf('--limit');
  const limit = li >= 0 ? Number(args[li + 1]) : Infinity;
  if (!(limit > 0)) {
    console.error('--limit needs a number above 0');
    process.exit(2);
  }
  const lane = await loadLane(name);
  const dir = logDir();
  const textFile = path.join(dir, 'text-log', `${lane.name}.jsonl`);
  const labelFile = path.join(dir, 'labels', `${lane.name}.jsonl`);
  const todo = pendingRows(readJsonl(textFile), readJsonl(labelFile).map((r) => r.sha256)).slice(0, limit);
  if (!todo.length) {
    console.log(`Nothing to label in ${textFile}. Is JEV_LOG_TEXT on for ${lane.name}?`);
    return;
  }
  const keys = lane.labels.map((l, i) => `${i + 1}=${l}`).join(' ');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let done = 0;
  for (const row of todo) {
    // The verdict can depend on these fields (CR candidates, a cluster menu), so show their values.
    const extra = row.input ? `\n${inertText(JSON.stringify(row.input, null, 2))}` : '';
    console.log(`\n--- ${done + 1}/${todo.length} ---\n${inertText(row.text)}${extra}\n`);
    const ans = await rl.question(`${keys}  (enter skips, q quits) > `);
    if (ans.trim().toLowerCase() === 'q') break;
    const label = labelFromKey(ans, lane.labels);
    if (!label) {
      if (ans.trim()) console.log(`  "${ans.trim()}" isn't a label; skipped.`);
      continue;
    }
    const at = new Date().toISOString();
    appendJsonl(labelFile, { at, data: lane.data ?? 'private', sha256: row.sha256, text: row.text, ...(row.input ? { input: row.input } : {}), label });
    done++;
  }
  rl.close();
  console.log(`\n${done} labeled; file: ${labelFile}`);
}

if (import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1] || '.')).href) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}
