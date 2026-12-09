/**
 * SolidCraft change requests: score code-generated candidate design changes from a FabACab "Project Change Request".
 * Input JSON: {"text": "<CR 'What updates are needing to be made?' text>", "candidates": [{"key": "c0", "describe": "set the cab inside width (back wall B) to 80 inches"}, ...]}
 * Output: scores {key: P(yes)}. PROPOSE-ONLY: the caller (intake_core/cr.py) stores these as pending proposals that a
 * drafter must confirm one by one before any build uses them (Kevan 2026-10-23).
 */
import { noul, pYes, r2, clip } from '../../lib/helpers.mjs';

export default {
  id: 'solidcraft-cr',
  bot: 'SolidCraft intake',
  description: 'CR text + candidate changes -> P(the CR asks for this change) per candidate',
  prepare(input) {
    const cands = Array.isArray(input.candidates) ? input.candidates.slice(0, 12) : [];
    const state = {
      context: 'An elevator-cab interior project (FabACab). A sales rep submitted this change request against the drawings. Walls: A = left side, B = back, C = right side; depth = side-wall length; width = back-wall length.',
      change_request_text: clip(String(input.text || ''), 4000),
    };
    const questions = {};
    for (const c of cands) questions[c.key] = noul(`The change request text explicitly asks to ${c.describe}. Say yes only if the text itself requests exactly this; a number that refers to something else (a panel width, a price, a date, an address) is no.`);
    return { state, questions, ctx: { keys: cands.map((c) => c.key) } };
  },
  decide(a, ctx) {
    if (!a) return { verdict: 'human', scores: {}, reasons: ['jev unavailable'] };
    const scores = {};
    for (const k of ctx.keys) scores[k] = r2(pYes(a, k));
    // Cutoff 0.5 unchanged (2026-10-24). BORDERLINE: one shadow input scored 0.59-0.61 across repeat runs; proposals stay
    // pending for a drafter, never applied. Revisit with more CRs before any tuning.
    const n = Object.values(scores).filter((p) => p >= 0.5).length;
    return { verdict: n ? 'proposals' : 'none', scores, reasons: [`${n} of ${ctx.keys.length} candidates >= 0.5`] };
  },
};
