#!/usr/bin/env node
/**
 * jev-ask <use-case> [--no-log] [--log-dir DIR] [--tag TAG] [--bot-call VERDICT] [--caller NAME]
 *   Reads situation text on stdin (plain text, or JSON {"text": "...", ...extra fields}).
 *   Prints one JSON object: { use_case, mode:"shadow", verdict, ... }.
 *
 *   --bot-call VERDICT  (or env JEV_BOT_CALL) the calling bot's OWN verdict, in the same vocabulary as the
 *                       use case's verdict (e.g. keep|maybe|drop). Logged next to Jev's as bot_call + agree.
 *                       Never sent to Jev. Optional; rows without it are unchanged (2026-10-24).
 *   --caller NAME       (or env JEV_CALLER) which bot made the call, for shared use cases like leo-route.
 *
 * SHADOW ONLY: this tool never acts. It returns a judgment and appends a log row to
 * ~/jev/shadow-logs/<use-case>.jsonl (answers, verdict, latency, cost, input sha256 + length;
 * never the input text itself). Callers must not change behavior based on it during shadow week.
 *
 * Text for labeling (2026-12-15): when JEV_LOG_TEXT names a PUBLIC lane (lanes/<name>.mjs data: 'public'),
 * the item's text also goes to text-log/<lane>.jsonl under JEV_LOG_DIR (default: this repo), keyed the
 * way label.mjs and replay.mjs expect, with the bot's own call beside it. A private lane never writes
 * text here, whatever JEV_LOG_TEXT says. `node ask.mjs --purge-text` drops it after 30 days.
 *
 * Uses this repo's client.mjs: pinned model, retries,
 * JEV_ENABLED=0 kill switch, null on failure -> verdict falls back to "human".
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { systemOne } from '../client.mjs';
import { appendJsonl, inputExtras, itemSha, logDir as textLogBase, textLoggingOn } from '../decision-log.mjs';
import { loadLane } from '../lanes/index.mjs';

// Lane use cases come from this repo (use-cases/). Shadow logs stay in $JEV_HOME/shadow-logs,
// where the box has kept them since October.
const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const USE_CASES = path.join(REPO, 'use-cases');
const JEV_HOME = process.env.JEV_HOME || path.join(os.homedir(), 'jev');

function usage(code = 2) {
  const dir = USE_CASES;
  const list = fs.existsSync(dir) ? fs.readdirSync(dir).filter((d) => fs.existsSync(path.join(dir, d, 'usecase.mjs'))) : [];
  process.stderr.write(`usage: jev-ask <use-case> [--no-log] [--log-dir DIR] [--tag TAG] [--bot-call VERDICT] [--caller NAME] < situation.txt\nuse cases: ${list.join(', ')}\n`);
  process.exit(code);
}

const args = process.argv.slice(2);
if (!args.length || args[0] === '-h' || args[0] === '--help') usage(args.length ? 0 : 2);
const useCase = args[0];
const noLog = args.includes('--no-log');
const li = args.indexOf('--log-dir');
const logDir = li > -1 ? args[li + 1] : path.join(JEV_HOME, 'shadow-logs');
const ti = args.indexOf('--tag');
const runTag = ti > -1 ? args[ti + 1] : 'shadow';
const bi = args.indexOf('--bot-call');
const botCallRaw = bi > -1 ? args[bi + 1] : process.env.JEV_BOT_CALL;
const botCall = typeof botCallRaw === 'string' && botCallRaw.trim() ? botCallRaw.trim() : null;
const ci = args.indexOf('--caller');
const callerRaw = ci > -1 ? args[ci + 1] : process.env.JEV_CALLER;
const caller = typeof callerRaw === 'string' && callerRaw.trim() ? callerRaw.trim() : null;
const norm = (x) => String(x).trim().toLowerCase().replace(/\s+/g, ' ');

const ucFile = path.join(USE_CASES, useCase, 'usecase.mjs');
if (!/^[a-z0-9-]+$/.test(useCase) || !fs.existsSync(ucFile)) {
  process.stderr.write(`unknown use case: ${useCase}\n`);
  usage();
}
const uc = (await import(pathToFileURL(ucFile).href)).default;

const raw = fs.readFileSync(0, 'utf8');
if (!raw.trim()) {
  process.stderr.write('no situation text on stdin\n');
  process.exit(2);
}
let input = { text: raw };
const trimmed = raw.trim();
if (trimmed.startsWith('{')) {
  try {
    const j = JSON.parse(trimmed);
    if (j && typeof j === 'object') input = { ...j, text: String(j.text ?? j.result ?? j.situation ?? '') };
  } catch { /* plain text */ }
}

const { state, questions, ctx = {} } = uc.prepare(input);
const jev = await systemOne({
  tag: useCase,
  state,
  questions,
  timeoutMs: Number(process.env.JEV_TIMEOUT_MS || 4000),
  logPath: null, // our own shadow log below (adds verdict + input hash)
});

const answers = jev?.answers ?? null;
const decision = uc.decide(answers, { ...ctx, input });
const out = {
  use_case: useCase,
  bot: uc.bot,
  mode: 'shadow',
  verdict: decision.verdict,
  ...decision,
  model: jev?.model ?? null,
  latency_ms: jev?.latencyMs ?? null,
  cost_usd: jev ? Number(jev.costUsd.toFixed(8)) : null,
  input_tokens: jev?.inputTokens ?? null,
  jev_available: Boolean(jev),
  answers: answers ?? undefined,
};
if (botCall !== null) { out.bot_call = botCall; out.agree = norm(botCall) === norm(out.verdict); }
if (caller !== null) out.caller = caller;

if (!noLog) {
  try {
    // Owner-only: a row can carry receipt lines (andrew-done's code signals) and answers about private items.
    fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
    const row = {
      at: new Date().toISOString(),
      run: runTag,
      use_case: useCase,
      input_sha256: crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16),
      input_chars: raw.length,
      verdict: out.verdict,
      decision,
      model: out.model,
      latency_ms: out.latency_ms,
      cost_usd: out.cost_usd,
      input_tokens: out.input_tokens,
      jev_available: out.jev_available,
      answers,
    };
    if (botCall !== null) { row.bot_call = botCall; row.agree = out.agree; }
    if (caller !== null) row.caller = caller;
    const logFile = path.join(logDir, `${useCase}.jsonl`);
    fs.appendFileSync(logFile, `${JSON.stringify(row)}\n`, { mode: 0o600 });
    fs.chmodSync(logFile, 0o600); // tighten a file the box created before this change
  } catch { /* logging never breaks a judgment */ }
  await logTextForLabeling();
}

/** Keep the text of a public lane's item for labeling (see the header). Never for a private lane. */
async function logTextForLabeling() {
  try {
    if (!textLoggingOn(useCase)) return;
    let lane;
    try { lane = await loadLane(useCase); } catch { return; } // no lane definition = private
    if (lane?.data !== 'public') return;
    const extras = inputExtras(input);
    const row = { at: new Date().toISOString(), lane: useCase, sha256: itemSha(input.text, extras), text: String(input.text) };
    if (extras) row.input = extras;
    if (botCall !== null) row.bot_call = botCall;
    if (caller !== null) row.caller = caller;
    row.model_verdict = out.verdict;
    appendJsonl(path.join(textLogBase(), 'text-log', `${useCase}.jsonl`), row);
  } catch { /* logging never breaks a judgment */ }
}

process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
