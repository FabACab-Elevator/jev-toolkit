/**
 * Ainsley Hayes — assign one unclustered vault page to a cluster/theme (propose-only).
 * Input: page path + title + first part of the body, or JSON {"text": "...", "options": {"key": "label/summary", ...}}
 * to use the live audit's cluster list. Verdict = option key, or "unsure".
 *
 * NOTE: Kevan approved (in Ainsley's chat, 2026-10-24) sending vault page excerpts and one-line cluster
 * summaries to TypeSafe/Jev for this use case. Shadow / log-only; Ainsley's own audit lanes stay local.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { choice, noul, pYes, picked, confidenceOf, r2, clip } from '../../lib/helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 2026-10-24 shadow tuning: conf 0.6 -> 0.55 (58% unsure at 0.6; replay at 0.55: 49%).
export const T = { conf: 0.55 };

export default {
  id: 'ainsley-cluster',
  bot: 'Ainsley Hayes',
  description: 'Unclustered vault page -> cluster key | unsure',
  prepare(input) {
    let options = input.options && typeof input.options === 'object' ? { ...input.options } : JSON.parse(fs.readFileSync(path.join(HERE, 'clusters.json'), 'utf8'));
    delete options._doc;
    if (!options.no_fit) options.no_fit = 'None of these clusters fits.';
    const state = { vault_page: clip(input.text, 6000) };
    const questions = {
      cluster: choice('Which cluster in Kevan\'s knowledge vault does this page belong to?', options),
      stub_or_noise: noul('The page has essentially no content: an empty template, a title only, or a placeholder. A short page with a clear topic is NOT a stub.'),
    };
    return { state, questions };
  },
  decide(a) {
    if (!a) return { verdict: 'unsure', reasons: ['jev unavailable'] };
    const c = picked(a, 'cluster');
    const conf = r2(confidenceOf(a, 'cluster'));
    const stub = r2(pYes(a, 'stub_or_noise'));
    const sig = { cluster: c, conf, stub_or_noise: stub };
    if (stub >= 0.7) return { verdict: 'unsure', reasons: [`stub/noise (${stub})`], signals: sig };
    if (conf < T.conf) return { verdict: 'unsure', reasons: [`low confidence: ${c} @ ${conf}`], signals: sig };
    return { verdict: c, reasons: [`${c} @ ${conf}`], signals: sig };
  },
};
