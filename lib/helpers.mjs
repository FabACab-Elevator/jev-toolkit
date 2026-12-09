// In this repo the client sits one folder up. On the box it was $JEV_HOME/jev-toolkit/client.mjs,
// which is this same file once the repo is the box's ~/jev/jev-toolkit checkout.
export { choice, score, noul, pYes, picked, confidenceOf } from '../client.mjs';
export const r2 = (x) => (typeof x === 'number' ? Math.round(x * 100) / 100 : null);
/** Expected score value from a Score answer (falls back to the argmax level). */
export const scoreOf = (answers, key) => {
  const a = answers?.[key];
  return typeof a?.score === 'number' ? a.score : null;
};
export const clip = (s, n = 12000) => (s.length > n ? `${s.slice(0, n)}\n…[truncated]` : s);
