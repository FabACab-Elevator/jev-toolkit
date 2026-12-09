/**
 * Decision log for lanes run through ask.mjs and replay.mjs.
 *
 * Every decision goes to decisions/<lane>.jsonl with the input's sha256 and
 * length, never the text. The text is kept only when the lane is switched on
 * with JEV_LOG_TEXT, in a separate file (text-log/<lane>.jsonl) on this machine,
 * so a person can label it later. Rows join on sha256. Text older than
 * JEV_TEXT_RETENTION_DAYS (default 30) is removed by `node ask.mjs --purge-text`,
 * and so are labels (which hold text) on any lane that isn't public.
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

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 10_000;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Run fn while holding <file>.lock, a directory made with mkdir (atomic on
 * every local filesystem). Appends and the purge's rewrite both take it, so a
 * row can't land between the purge's last read and its rename. A lock older
 * than 30 s is treated as left behind by a crashed process and removed.
 */
export function withFileLock(file, fn) {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const start = Date.now();
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.rmSync(lock, { recursive: true, force: true });
      } catch {
        /* lock went away between checks; retry */
      }
      if (Date.now() - start > LOCK_WAIT_MS) throw new Error(`timed out waiting for ${lock}`);
      pause(20);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

/** Append one JSON row under the file's lock. Throws on failure. */
export function appendJsonl(file, row) {
  withFileLock(file, () => fs.appendFileSync(file, `${JSON.stringify(row)}\n`));
}

function append(file, row) {
  try {
    appendJsonl(file, row);
  } catch {
    /* logging must never break a decision */
  }
}

/**
 * The item's fields beyond its text (ainsley's menu, survey marks, CR candidates), or null.
 * A lane that builds its questions from them can't be replayed without them.
 */
export function inputExtras(input) {
  if (!input || typeof input !== 'object') return null;
  const { text, ...rest } = input;
  return Object.keys(rest).length ? rest : null;
}

/** Item identity: the text's sha256, or of text plus extras when there are any. */
export function itemSha(text, extras) {
  if (!extras) return sha256(text);
  const sorted = Object.fromEntries(Object.keys(extras).sort().map((k) => [k, extras[k]]));
  return sha256(JSON.stringify({ text: String(text), extras: sorted }));
}

/** Log one decision; keeps the text (and any extra input fields) only when the lane's flag is on. */
export function logDecision({ lane, text, input, backend, result, verdict, at = new Date().toISOString(), env = process.env }) {
  const extras = inputExtras(input);
  const hash = itemSha(text, extras);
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
    append(path.join(dir, 'text-log', `${lane}.jsonl`), { at, lane, sha256: hash, text: String(text), ...(extras ? { input: extras } : {}) });
  }
  return hash;
}

/** Retention in days from --days or JEV_TEXT_RETENTION_DAYS; throws on a bad value. */
export function retentionDays(days, env = process.env) {
  const raw = days ?? env.JEV_TEXT_RETENTION_DAYS ?? TEXT_RETENTION_DAYS_DEFAULT;
  const n = typeof raw === 'string' && raw.trim() === '' ? NaN : Number(raw);
  if (!Number.isFinite(n) || n < 1) throw new Error(`retention must be a whole number of days, 1 or more (got "${raw}")`);
  return n;
}

/**
 * Rewrite one JSONL file keeping rows `keepRow` accepts. Holds the file's lock
 * (the same one every append takes) from the read through the rename, so a
 * live ask.mjs or label.mjs append either lands before the read or waits until
 * the new file is in place. Writes a temp file and renames it over the original.
 */
function rewriteJsonl(file, keepRow) {
  return withFileLock(file, () => {
    const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const keep = rows.filter((line) => {
      try {
        return keepRow(JSON.parse(line));
      } catch {
        return false;
      }
    });
    const tmp = `${file}.purge-${process.pid}`;
    fs.writeFileSync(tmp, keep.length ? `${keep.join('\n')}\n` : '');
    fs.renameSync(tmp, file);
    return { kept: keep.length, removed: rows.length - keep.length };
  });
}

/**
 * Drop logged text older than the retention window, and labels on non-public
 * lanes past the same window. Public-lane labels are the kept evaluation set
 * and stay. Throws on a bad retention value rather than purging everything.
 * @returns {{ kept: number, removed: number }}
 */
export function purgeTextLog({ env = process.env, now = Date.now(), days } = {}) {
  const cutoff = now - retentionDays(days, env) * 86_400_000;
  const recent = (row) => Date.parse(row.at) >= cutoff;
  const total = { kept: 0, removed: 0 };
  const sweep = (sub, keepRow) => {
    const dir = path.join(logDir(env), sub);
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl'))) {
      const r = rewriteJsonl(path.join(dir, name), keepRow);
      total.kept += r.kept;
      total.removed += r.removed;
    }
  };
  sweep('text-log', recent);
  sweep('labels', (row) => row.data === 'public' || recent(row));
  return total;
}
