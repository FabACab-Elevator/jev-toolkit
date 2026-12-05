/**
 * Decision log for lanes run through ask.mjs and replay.mjs.
 *
 * Every decision goes to decisions/<lane>.jsonl with the input's sha256 and
 * length, never the text. The text is kept only when the lane is switched on
 * with JEV_LOG_TEXT, in a separate file (text-log/<lane>.jsonl) on this machine,
 * so a person can label it later. Rows join on sha256. Text older than
 * JEV_TEXT_RETENTION_DAYS (default 30) is removed by `node ask.mjs --purge-text`.
 *
 *   JEV_LOG_TEXT=1                          keep text for every lane
 *   JEV_LOG_TEXT=danny-relevance,joey-relevance   only these lanes
 *   JEV_LOG_DIR                             base folder (default: this repo)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const TEXT_RETENTION_DAYS_DEFAULT = 30;

export const sha256 = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');

export function logDir(env = process.env) {
  return env.JEV_LOG_DIR || HERE;
}

export function textLoggingOn(lane, env = process.env) {
  const v = (env.JEV_LOG_TEXT || '').trim();
  if (!v || v === '0') return false;
  if (v === '1') return true;
  return v.split(',').map((s) => s.trim()).includes(lane);
}

function append(file, row) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
  } catch {
    /* logging must never break a decision */
  }
}

/** Log one decision; keeps the text only when the lane's flag is on. */
export function logDecision({ lane, text, backend, result, verdict, at = new Date().toISOString(), env = process.env }) {
  const hash = sha256(text);
  const dir = logDir(env);
  append(path.join(dir, 'decisions', `${lane}.jsonl`), {
    at,
    lane,
    backend,
    model: result?.model ?? null,
    sha256: hash,
    length: String(text).length,
    verdict,
    answers: result?.answers ?? null,
    latencyMs: result?.latencyMs ?? null,
    costUsd: result?.costUsd ?? null,
    error: result ? undefined : 'no answer (gated, unconfigured or failed)',
  });
  if (textLoggingOn(lane, env)) {
    append(path.join(dir, 'text-log', `${lane}.jsonl`), { at, lane, sha256: hash, text: String(text) });
  }
  return hash;
}

/**
 * Drop text rows older than the retention window. Rewrites each file in place.
 * @returns {{ kept: number, removed: number }}
 */
export function purgeTextLog({ env = process.env, now = Date.now(), days } = {}) {
  const keepDays = Number(days ?? env.JEV_TEXT_RETENTION_DAYS ?? TEXT_RETENTION_DAYS_DEFAULT);
  const cutoff = now - keepDays * 86_400_000;
  const dir = path.join(logDir(env), 'text-log');
  let kept = 0;
  let removed = 0;
  if (!fs.existsSync(dir)) return { kept, removed };
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl'))) {
    const file = path.join(dir, name);
    const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const keep = rows.filter((line) => {
      try {
        return Date.parse(JSON.parse(line).at) >= cutoff;
      } catch {
        return false;
      }
    });
    kept += keep.length;
    removed += rows.length - keep.length;
    fs.writeFileSync(file, keep.length ? `${keep.join('\n')}\n` : '');
  }
  return { kept, removed };
}
