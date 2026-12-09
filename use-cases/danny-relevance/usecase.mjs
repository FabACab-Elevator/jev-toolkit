/**
 * Danny Concannon — score one AI news item for relevance to Kevan's stack before the "3 fresh" digest.
 * Verdict: keep | maybe | drop.
 */
import { score, noul, pYes, confidenceOf, scoreOf, r2, clip } from '../../lib/helpers.mjs';

// 2026-10-24 shadow tuning: maybe 1.3 -> 1.5 (Jev ran generous vs Danny's calls; replay: 11 of 93 logged rows flip maybe->drop).
export const T = { keep: 2.0, maybe: 1.5 };

export default {
  id: 'danny-relevance',
  bot: 'Danny Concannon',
  description: 'AI news item relevance: keep | maybe | drop',
  prepare(input) {
    const state = {
      news_item: clip(input.text, 8000),
      reader: 'Kevan Pratt, VP Ops at FabACab (elevator cab interiors). Runs a fleet of AI agent bots on Grok Bot, Claude Code, Codex, Cursor and a Mac mini; builds an in-house ERP (Jolted); cares about agent reliability, coding agents, MCP/tools, model pricing and practical automation for a small manufacturer.',
    };
    const questions = {
      relevance: score('How much should this news item change what the `reader` does next with his AI stack?', [
        'Irrelevant: general AI news, hype, research with no practical use for him.',
        'Interesting: related to his tools, but no action or decision follows.',
        'Useful: a concrete change to a tool, model, price or practice he uses, worth knowing this week.',
        'Act now: requires or strongly suggests a change to his setup (breaking change, big price or capability shift, security issue in a tool he uses).',
      ]),
      hype_or_promo: noul('The item is mainly promotion, a thread of hype, or an opinion with no new facts.'),
      security_or_breaking: noul('The item reports a security issue, outage, deprecation or breaking change in an AI tool or model.'),
    };
    return { state, questions };
  },
  decide(a) {
    if (!a) return { verdict: 'maybe', reasons: ['jev unavailable — Danny judges by hand'] };
    const s = r2(scoreOf(a, 'relevance'));
    const sig = { relevance: s, conf: r2(confidenceOf(a, 'relevance')), hype_or_promo: r2(pYes(a, 'hype_or_promo')), security_or_breaking: r2(pYes(a, 'security_or_breaking')) };
    let verdict = s >= T.keep ? 'keep' : s >= T.maybe ? 'maybe' : 'drop';
    if (sig.security_or_breaking >= 0.6 && verdict === 'drop') verdict = 'maybe';
    if (sig.hype_or_promo >= 0.7 && verdict === 'keep') verdict = 'maybe';
    return { verdict, reasons: [`relevance ${s} of 3`], signals: sig };
  },
};
