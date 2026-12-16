#!/usr/bin/env node
/**
 * Ask one lane about one item, on any backend.
 *
 *   echo "headline + summary + url" | node ask.mjs danny-relevance
 *   echo '{"text": "..."}' | node ask.mjs danny-relevance --backend haiku
 *   node ask.mjs --lanes                 list lanes and their data class
 *   node ask.mjs --purge-text [--days N] drop logged text older than N days (default 30)
 *
 * Prints one JSON line: { lane, backend, verdict, answers, model, latencyMs, costUsd, sha256 }.
 * When the backend is gated off, unconfigured or fails, the verdict is the lane's
 * fallback (usually "maybe") and a person decides, exactly as with jev-ask today.
 *
 * This runs beside the box's ~/.local/bin/jev-ask; it doesn't replace it.
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { decide, dataGate, BACKENDS } from './backends.mjs';
import { logDecision, purgeTextLog } from './decision-log.mjs';
import { laneNames, loadLane, prepareFor, verdictFor } from './lanes/index.mjs';

function argValue(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

export function parseInput(raw) {
  const s = String(raw).trim();
  if (s.startsWith('{')) {
    try {
      const j = JSON.parse(s);
      if (typeof j.text === 'string') return j.text;
    } catch {
      /* plain text that happens to start with { */
    }
  }
  return s;
}

/** The whole item: { text, ...extra } from a JSON object (extra fields reach the lane's prepare), else { text }. */
export function parseInputObject(raw) {
  const s = String(raw).trim();
  if (s.startsWith('{')) {
    try {
      const j = JSON.parse(s);
      if (j && typeof j === 'object' && typeof j.text === 'string') return j;
    } catch {
      /* plain text */
    }
  }
  return { text: s };
}

export async function ask({ lane, text, input = { text }, backend, env = process.env, fetchImpl, anthropic }) {
  text = input.text;
  const { state, questions, ctx } = prepareFor(lane, input);
  const result = await decide({
    backend,
    dataClass: lane.data,
    state,
    questions,
    tag: lane.name,
    env,
    fetchImpl,
    anthropic,
  });
  const verdict = verdictFor(lane, result ? result.answers : null, ctx);
  const sha = logDecision({ lane: lane.name, text, input, backend, result, verdict, env });
  return {
    lane: lane.name,
    backend,
    verdict,
    answers: result?.answers ?? null,
    model: result?.model ?? null,
    latencyMs: result?.latencyMs ?? null,
    costUsd: result?.costUsd ?? null,
    sha256: sha,
    ...(result
      ? {}
      : {
          note: dataGate(backend, lane.data, env).allowed
            ? 'no answer (killed, unconfigured or failed; JEV_DEBUG=1 shows why)'
            : dataGate(backend, lane.data, env).reason,
        }),
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--lanes')) {
    for (const n of laneNames()) console.log(`${n}\t${(await loadLane(n)).data ?? 'private'}`);
    return;
  }
  if (args.includes('--purge-text')) {
    console.log(JSON.stringify(purgeTextLog({ days: argValue(args, '--days') })));
    return;
  }
  const name = args.find((a) => !a.startsWith('--') && a !== argValue(args, '--backend'));
  if (!name) {
    console.error('usage: node ask.mjs <lane> [--backend jev|clef|haiku|gemini] < item.txt');
    process.exit(2);
  }
  const backend = argValue(args, '--backend') || process.env.JEV_BACKEND || 'jev';
  if (!BACKENDS.includes(backend)) {
    console.error(`unknown backend ${backend}; use ${BACKENDS.join(', ')}`);
    process.exit(2);
  }
  const lane = await loadLane(name);
  const input = parseInputObject(fs.readFileSync(0, 'utf8'));
  console.log(JSON.stringify(await ask({ lane, input, backend })));
}

if (import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1] || '.')).href) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}
