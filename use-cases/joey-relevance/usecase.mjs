/**
 * Joey Lucas — score one elevator-industry / competitor news item for relevance to FabACab before the "3 fresh" digest.
 * Verdict: keep | maybe | drop.
 */
import { score, noul, pYes, confidenceOf, scoreOf, r2, clip } from '../../lib/helpers.mjs';

export const T = { keep: 2.0, maybe: 1.3 };

export default {
  id: 'joey-relevance',
  bot: 'Joey Lucas',
  description: 'Elevator-industry news relevance: keep | maybe | drop',
  prepare(input) {
    const state = {
      news_item: clip(input.text, 8000),
      reader: 'FabACab, a small US maker of elevator cab interiors (wall panels, ceilings, handrails) sold through elevator contractors and OEMs (Otis, TK Elevator, Schindler, KONE). Kevan Pratt (VP Ops) cares about quoting, pitching, lead times, panel architecture, competitors (e.g. SnapCab and other cab-interior suppliers), code changes, OEM moves and construction demand.',
    };
    const questions = {
      relevance: score('How much should this news item change what FabACab does next (quoting, pitching, lead time, panel architecture, or competitive position)?', [
        'Irrelevant: not about elevators, cab interiors, or FabACab customers and competitors.',
        'Interesting: elevator-industry context, but no action follows for FabACab.',
        'Useful: a competitor, OEM, code, material or demand change worth knowing this week.',
        'Act now: directly affects a quote, a customer, a competitor offer FabACab must answer, or a code requirement.',
      ]),
      hype_or_promo: noul('The item is mainly a press release or promotion with no new facts that matter to a cab-interior supplier.'),
      security_or_breaking: noul('The item reports a new code requirement, recall, OEM policy change, or a competitor launching a directly competing cab-interior product.'),
    };
    return { state, questions };
  },
  decide(a) {
    if (!a) return { verdict: 'maybe', reasons: ['jev unavailable — Joey judges by hand'] };
    const s = r2(scoreOf(a, 'relevance'));
    const sig = { relevance: s, conf: r2(confidenceOf(a, 'relevance')), hype_or_promo: r2(pYes(a, 'hype_or_promo')), security_or_breaking: r2(pYes(a, 'security_or_breaking')) };
    let verdict = s >= T.keep ? 'keep' : s >= T.maybe ? 'maybe' : 'drop';
    if (sig.security_or_breaking >= 0.6 && verdict === 'drop') verdict = 'maybe';
    if (sig.hype_or_promo >= 0.7 && verdict === 'keep') verdict = 'maybe';
    return { verdict, reasons: [`relevance ${s} of 3`], signals: sig };
  },
};
