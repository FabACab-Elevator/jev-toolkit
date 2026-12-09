/**
 * Leo McGarry / dr eggbot / Grok Bot — score a sweep / status result:
 * closed_with_proof | claimed (says done, no proof) | proposal (plan or offer only) | blocked.
 * Input: one bot's sweep report or status item text.
 */
import { choice, noul, pYes, picked, confidenceOf, r2, clip } from '../../lib/helpers.mjs';

export const T = { conf: 0.6, proofForClosed: 0.6 };
const PROOF_RE = /\b[0-9a-f]{7,40}\b|https?:\/\/\S+|\/(?:workspace|home|Users)\/\S+|\b(?:HTTP\s?)?[2-5]\d\d\b(?= ?(?:OK|status|response))|\b\d+ (?:passed|tests? passed)\b/i;

export default {
  id: 'leo-sweep',
  bot: 'Leo McGarry / dr eggbot / Grok Bot',
  description: 'Sweep result: closed_with_proof | claimed | proposal | blocked',
  prepare(input) {
    const text = clip(input.text);
    const state = { report: text };
    const questions = {
      status: choice('What is the real status of the work described in `report`?', {
        closed_with_proof: 'The work is finished AND the report cites checkable evidence: a file path, link, commit, test count, timestamped output, or something a second person verified.',
        claimed: 'The report says the work is done or fixed but gives no checkable evidence.',
        proposal: 'The report is a plan, recommendation, draft or offer ("I\'d do", "want me to", "here\'s what I propose"); nothing was actually changed.',
        blocked: 'The work is waiting on someone else (Kevan, another bot, a login or approval) or failed.',
      }),
      evidence_checkable: noul('The `report` includes evidence a reviewer could check independently (path, link, commit hash, output, count, or receipt).'),
      waiting_on_kevan: noul('The `report` says something is waiting on Kevan.'),
    };
    return { state, questions, ctx: { proofHit: PROOF_RE.test(text) } };
  },
  decide(a, { proofHit }) {
    if (!a) return { verdict: 'claimed', reasons: ['jev unavailable — treat as unproven'] };
    let status = picked(a, 'status');
    const conf = r2(confidenceOf(a, 'status'));
    const sig = { status, conf, evidence_checkable: r2(pYes(a, 'evidence_checkable')), waiting_on_kevan: r2(pYes(a, 'waiting_on_kevan')), code_proof_pattern: proofHit };
    const reasons = [`${status} @ ${conf}`];
    if (status === 'closed_with_proof' && !(proofHit || sig.evidence_checkable >= T.proofForClosed)) {
      status = 'claimed';
      reasons.push('downgraded: no checkable evidence found');
    }
    return { verdict: status, uncertain: conf < T.conf, reasons, signals: sig };
  },
};
