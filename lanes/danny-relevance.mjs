/**
 * danny-relevance: keep / maybe / drop on one public capture (an X post or link with its
 * headline and summary). Used by Danny's AI news sweep and by Sam's triage (tag sam-triage).
 *
 * Wording and thresholds are the box's live lane, use-cases/danny-relevance/usecase.mjs
 * (maybe moved from 1.3 to 1.5 in the 2026-10-24 shadow tuning).
 */
import { fromUseCase } from './index.mjs';

export default await fromUseCase('danny-relevance', {
  data: 'public',
  labels: ['keep', 'maybe', 'drop'],

  /**
   * Rough label probabilities for the Brier line: P(level >= 2) as keep, P(level 1) as maybe,
   * P(level 0) as drop. It ignores the hype and security adjustments, so read it as a
   * calibration check on the relevance score only.
   */
  labelProbabilities(answers) {
    const p = answers?.relevance?.probabilities;
    if (!p) return null;
    const at = (i) => Number(p[i] ?? p[String(i)] ?? 0);
    return { keep: at(2) + at(3), maybe: at(1), drop: at(0) };
  },

  /** A miss that costs Kevan something: the model drops an item he kept. */
  criticalMiss: (label, predicted) => label === 'keep' && predicted === 'drop',

  /** The switch test from the vault (2026-11-21), set before any run. */
  bar: { minAgreement: 0.95, maxCriticalMisses: 0, minHoldout: 100 },
});
