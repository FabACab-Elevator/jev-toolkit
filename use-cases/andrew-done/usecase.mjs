/**
 * Andrew Macintosh — "proven done?" check on a Mini deploy / fix RESULT block.
 * Input: the RESULT text (stdin), optionally JSON {"goal": "...", "text": "<result block>"}.
 * Verdict: ready | fix | human.  Code checks exact markers first; Jev judges coverage + proof.
 */
import { score, noul, pYes, confidenceOf, scoreOf, r2, clip } from '../../lib/helpers.mjs';

export const T = { goalMet: 1.6, goalConf: 0.6, proof: 0.6, unverified: 0.5, failure: 0.5 };

const FAIL_RE = /\b(?<!0 )(?:failed|failure|error|traceback|rolled[ -]?back|rollback (?:ran|done|performed)|timed? ?out|degraded|exit(?: code)? [1-9]\d*)\b/i;
const UNTESTED_RE = /\b(?:not[- ]tested|untested|not[- ]verified|unverified|skipped|not[- ]checked|not[- ]deployed|pending|todo|could not (?:check|verify|reach))\b/i;

export default {
  id: 'andrew-done',
  bot: 'Andrew Macintosh',
  description: 'Is this Mini deploy/fix result proven done? ready | fix | human',
  prepare(input) {
    const text = clip(input.text);
    const goal = input.goal ? String(input.goal) : null;
    const lines = text.split('\n');
    const failHits = lines.filter((l) => FAIL_RE.test(l) && !/\b0 (?:failed|errors?)\b/i.test(l)).slice(0, 5);
    const untestedHits = lines.filter((l) => UNTESTED_RE.test(l)).slice(0, 5);
    const state = { goal: goal ?? '(not given — infer the intended change from the result header)', result: text };
    const questions = {
      goal_met: score(
        'Compare `goal` with `result` (a deploy or fix receipt from a Mac mini server). How completely does the result show the intended change is live and working?',
        [
          'Not met: the change is not live, failed, or the receipt contradicts the goal.',
          'Partly met: some steps ran but at least one required step or check is missing, skipped or failed.',
          'Met: every required step ran and the receipt shows the change live and working.',
        ],
      ),
      proof_present: noul(
        'The `result` contains direct evidence the change works (command output, HTTP status codes, test counts, commit hashes, timings or checks that passed), not just a statement that it is done.',
      ),
      unverified_claim: noul(
        'The `result` claims success or "deployed" for something it also says was not tested, not checked, skipped, or left for later.',
      ),
      failure_or_rollback: noul('The `result` reports that something actually ran and FAILED: an error, a failed check, a timeout, or a rollback. A step that was simply not tested yet or left for someone else is NOT a failure.'),
      needs_kevan: noul('The `result` says something is waiting on Kevan (a paste, login, approval or manual step) before it is finished.'),
    };
    return { state, questions, ctx: { failHits, untestedHits } };
  },
  decide(a, { failHits, untestedHits }) {
    const code = { fail_markers: failHits, untested_markers: untestedHits };
    if (!a) return { verdict: 'human', reasons: ['jev unavailable — review by hand'], code };
    const goal = scoreOf(a, 'goal_met');
    const conf = confidenceOf(a, 'goal_met');
    const sig = {
      goal_met: r2(goal), goal_conf: r2(conf), proof_present: r2(pYes(a, 'proof_present')),
      unverified_claim: r2(pYes(a, 'unverified_claim')), failure_or_rollback: r2(pYes(a, 'failure_or_rollback')),
      needs_kevan: r2(pYes(a, 'needs_kevan')),
    };
    const reasons = [];
    if (failHits.length || sig.failure_or_rollback >= T.failure) {
      reasons.push(failHits.length ? `failure marker: ${failHits[0].trim().slice(0, 120)}` : `failure/rollback (${sig.failure_or_rollback})`);
      return { verdict: 'fix', reasons, signals: sig, code };
    }
    if (sig.needs_kevan >= 0.5) reasons.push(`waiting on Kevan (${sig.needs_kevan})`);
    if (untestedHits.length) reasons.push(`untested marker: ${untestedHits[0].trim().slice(0, 120)}`);
    if (sig.unverified_claim >= T.unverified) reasons.push(`claims done but part is unverified (${sig.unverified_claim})`);
    if (conf < T.goalConf) reasons.push(`goal_met uncertain (confidence ${sig.goal_conf})`);
    if (reasons.length) return { verdict: 'human', reasons, signals: sig, code };
    if (goal === null || goal < T.goalMet) return { verdict: 'fix', reasons: [`goal not fully met (${sig.goal_met} of 2)`], signals: sig, code };
    if (sig.proof_present < T.proof) return { verdict: 'human', reasons: [`no direct proof in the receipt (${sig.proof_present})`], signals: sig, code };
    return { verdict: 'ready', reasons: ['goal met with proof in the receipt'], signals: sig, code };
  },
};
