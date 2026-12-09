import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const JEV_HOME = process.env.JEV_HOME || path.join(os.homedir(), 'jev');
export const { choice, score, noul, pYes, picked, confidenceOf } = await import(
  pathToFileURL(path.join(JEV_HOME, 'jev-toolkit', 'client.mjs')).href
);
export const r2 = (x) => (typeof x === 'number' ? Math.round(x * 100) / 100 : null);
/** Expected score value from a Score answer (falls back to the argmax level). */
export const scoreOf = (answers, key) => {
  const a = answers?.[key];
  return typeof a?.score === 'number' ? a.score : null;
};
export const clip = (s, n = 12000) => (s.length > n ? `${s.slice(0, n)}\n…[truncated]` : s);
