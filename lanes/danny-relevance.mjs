/**
 * danny-relevance: keep / maybe / drop on one public capture (an X post or link
 * with its headline and summary). Used by Danny's AI news sweep and by Sam's
 * triage (tag sam-triage).
 *
 * Thresholds are the ones in the vault spec (10-projects/donna/wiki/
 * jev-decision-model.md §2). The question wording below is a reconstruction:
 * the live lane's wording sits in the jev-ask config on the agent box, not in
 * this repo. Before a replay is compared with the live shadow logs, copy the
 * box's exact wording into `questions()`; a replay on this wording measures
 * this wording.
 */
import { noul, score } from '../client.mjs';

export default {
  name: 'danny-relevance',
  data: 'public',
  labels: ['keep', 'maybe', 'drop'],
  fallback: 'maybe',

  questions() {
    return {
      relevance: score(
        'How relevant is this item to Kevan, VP of Operations at an elevator-interior manufacturer who builds his own AI agents, ERP (Jolted) and Claude Code tooling?',
        [
          'Irrelevant: nothing here touches his tools, his AI agents or his business.',
          'Interesting: worth knowing, but nothing to try or change.',
          'Useful: something he could try or adopt in his AI tools or agent fleet.',
          'Act now: a change he should make this week, or a breaking change to a tool he runs.',
        ],
      ),
      hype_or_promo: noul(
        'The item is mostly promotion, engagement bait or hype: big claims with no concrete method, numbers or code.',
      ),
      security_or_breaking: noul(
        'The item reports a security issue, an outage, a deprecation or a breaking change in a tool, model or service.',
      ),
    };
  },

  /** Spec §2 rules, applied in code. */
  verdict(answers) {
    const rel = answers?.relevance?.score;
    if (typeof rel !== 'number') return this.fallback;
    const hype = answers?.hype_or_promo?.noul ?? 0;
    const sec = answers?.security_or_breaking?.noul ?? 0;
    let v = rel >= 2.0 ? 'keep' : rel >= 1.3 ? 'maybe' : 'drop';
    if (v === 'keep' && hype >= 0.7) v = 'maybe';
    if (v === 'drop' && sec >= 0.6) v = 'maybe';
    return v;
  },

  /**
   * Rough label probabilities for the Brier line: P(level >= 2) as keep,
   * P(level 1) as maybe, P(level 0) as drop. It ignores the hype and security
   * adjustments, so read it as a calibration check on the relevance score only.
   */
  labelProbabilities(answers) {
    const p = answers?.relevance?.probabilities;
    if (!p) return null;
    const at = (i) => Number(p[i] ?? p[String(i)] ?? 0);
    return { keep: at(2) + at(3), maybe: at(1), drop: at(0) };
  },

  /** A miss that costs Kevan something: the model drops an item he kept. */
  criticalMiss(label, predicted) {
    return label === 'keep' && predicted === 'drop';
  },

  /** The switch test from the vault (2026-11-21), set before any run. */
  bar: { minAgreement: 0.95, maxCriticalMisses: 0, minHoldout: 100 },
};
