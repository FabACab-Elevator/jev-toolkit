/**
 * danny-relevance: keep / maybe / drop on one public capture (an X post or link with its
 * headline and summary). Used by Danny's AI news sweep and by Sam's triage (tag sam-triage).
 *
 * Wording and thresholds are the box's live lane, use-cases/danny-relevance/usecase.mjs
 * (maybe moved from 1.3 to 1.5 in the 2026-10-24 shadow tuning).
 */
import { fromUseCase } from './index.mjs';
import { T } from '../use-cases/danny-relevance/usecase.mjs';
import { r2, scoreOf } from '../lib/helpers.mjs';

/**
 * Rough label probabilities for the Brier line: P(level >= 2) as keep, P(level 1) as maybe,
 * P(level 0) as drop. It ignores the hype and security adjustments, so read it as a
 * calibration check on the relevance score only.
 */
function labelProbabilities(answers) {
  const p = answers?.relevance?.probabilities;
  if (!p) return null;
  const at = (i) => Number(p[i] ?? p[String(i)] ?? 0);
  return { keep: at(2) + at(3), maybe: at(1), drop: at(0) };
}

export default await fromUseCase('danny-relevance', {
  data: 'public',
  labels: ['keep', 'maybe', 'drop'],

  labelProbabilities,

  /**
   * Confidence in the lane's own verdict, for the replay's bands and coverage: the label
   * probability of that verdict, but only when the relevance score alone gives the same
   * verdict. When the hype or security answer moved it, there's no probability for the
   * moved verdict, so the row has none and sits outside the bands (the table counts it).
   */
  confidence(answers, _ctx, verdict) {
    const probs = labelProbabilities(answers);
    // Same rounding as the live verdict (usecase.mjs decide), so a score at a cutoff reads the same.
    const s = r2(scoreOf(answers, 'relevance'));
    if (!probs || s == null) return null;
    const fromRelevance = s >= T.keep ? 'keep' : s >= T.maybe ? 'maybe' : 'drop';
    return fromRelevance === verdict ? probs[verdict] : null;
  },

  /** A miss that costs Kevan something: the model drops an item he kept. */
  criticalMiss: (label, predicted) => label === 'keep' && predicted === 'drop',

  /** The switch test from the vault (2026-11-21), set before any run. */
  bar: { minAgreement: 0.95, maxCriticalMisses: 0, minHoldout: 100 },
});
