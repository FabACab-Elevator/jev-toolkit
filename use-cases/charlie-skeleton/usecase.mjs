/**
 * Charlie Young — yes/no "is this a skeleton cab?" before the bracket cutlist is built.
 * Skeleton shells change the Gen3 rule: run − 0.5″, NOT floored (standard = floor(run − 4.25″)).
 * Input: drawing notes / job text; optional bracket lengths (decimals like 63.5 hint skeleton).
 * Verdict: yes | no | check (uncertain -> Charlie asks / looks at the drawing).
 */
import { noul, pYes, r2, clip } from '../../lib/helpers.mjs';

export const T = { yes: 0.7, no: 0.3 };

export default {
  id: 'charlie-skeleton',
  bot: 'Charlie Young',
  description: 'Is this a skeleton cab? yes | no | check',
  prepare(input) {
    const text = clip(input.text);
    // A negated mention ("not a skeleton", "no skeleton", "non-skeleton") is not evidence of a skeleton cab.
    const NEG_RE = /\b(?:not|no|non|isn'?t|without)\b[\s-]*(?:a\s+|an\s+)?(?:skeleton|skel)\b/i;
    const kw = /\bskeleton\b|\bskel\b/i.test(text.replace(new RegExp(NEG_RE.source, 'gi'), ' '));
    const negated = NEG_RE.test(text);
    const nums = [...text.matchAll(/\b(\d{2,3}\.\d+)\b/g)].map((m) => Number(m[1]));
    const halfInch = nums.filter((n) => Math.abs((n % 1) - 0.5) < 0.01).length;
    const state = {
      drawing_notes: text,
      background: 'FabACab elevator cab interiors. A skeleton cab (skeleton shell) is an open steel framework shell instead of a solid shell; its bracket sticks run nearly full width (wall run minus 0.5 inch, not rounded). Standard shells use whole-inch Gen3 sticks.',
    };
    const questions = {
      is_skeleton: noul('The drawing notes say or clearly imply this cab is a skeleton cab / skeleton shell / open-frame shell.'),
      explicitly_not_skeleton: noul('The notes say the cab has a standard solid steel shell, or explicitly say it is not a skeleton cab.'),
    };
    return { state, questions, ctx: { kw, negated, halfInch, decimals: nums.length } };
  },
  decide(a, { kw, negated, halfInch, decimals }) {
    const code = { skeleton_keyword: kw, negated_keyword: Boolean(negated), half_inch_lengths: halfInch, decimal_lengths: decimals };
    // Without Jev, only an unnegated mention with no denial anywhere counts as yes; anything mixed is a check.
    if (!a) return { verdict: kw && !negated ? 'yes' : 'check', reasons: ['jev unavailable'], code };
    const p = r2(pYes(a, 'is_skeleton'));
    const pn = r2(pYes(a, 'explicitly_not_skeleton'));
    const sig = { is_skeleton: p, explicitly_not_skeleton: pn };
    if (p >= T.yes) return { verdict: 'yes', reasons: [`skeleton (${p})`], signals: sig, code };
    if (kw && pn < 0.5) return { verdict: 'check', reasons: ['word "skeleton" present but Jev unsure — read the note'], signals: sig, code };
    if (p <= T.no) {
      if (halfInch > 0 && pn < 0.5) return { verdict: 'check', reasons: [`no skeleton note, but ${halfInch} x.5″ lengths look like the skeleton rule`], signals: sig, code };
      return { verdict: 'no', reasons: [`standard shell (${p})`], signals: sig, code };
    }
    return { verdict: 'check', reasons: [`uncertain (${p})`], signals: sig, code };
  },
};
