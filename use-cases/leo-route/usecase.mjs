/**
 * Leo McGarry / dr eggbot / Grok Bot — route a request to the right bot.
 * Roster lives in roster.json. Input: the request text. Output verdict = bot key (or "leo" when unsure).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { choice, noul, pYes, picked, confidenceOf, r2, clip } from '../../lib/helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const T = { conf: 0.7, multi: 0.6, context: 0.5 };

export default {
  id: 'leo-route',
  bot: 'Leo McGarry / dr eggbot / Grok Bot',
  description: 'Which bot should own this request? verdict = bot key, or "leo" if unsure',
  prepare(input) {
    const roster = JSON.parse(fs.readFileSync(path.join(HERE, 'roster.json'), 'utf8'));
    delete roster._doc;
    const state = { request: clip(input.text, 6000), company: 'Kevan Pratt is VP Ops at FabACab (elevator cab interiors). He runs a fleet of AI bots, each with one lane.' };
    const questions = {
      bot: choice('Which bot\'s lane does this request belong to?', roster),
      multi_lane: noul('No single bot listed could finish this alone: it needs real work from two or more different bots\' lanes. (Telling a family member or sending a quick note as part of a scheduling job is still one lane.)'),
      enough_context: noul('The request says what outcome is wanted clearly enough to start without asking a question.'),
      needs_kevan_yes: noul('Completing the request would send, publish, spend money, delete something, or deploy, so it needs Kevan\'s approval first.'),
    };
    return { state, questions, ctx: { roster } };
  },
  decide(a) {
    if (!a) return { verdict: 'leo', reasons: ['jev unavailable — Leo routes by hand'] };
    const bot = picked(a, 'bot');
    const conf = r2(confidenceOf(a, 'bot'));
    const probs = Object.entries(a.bot?.probabilities ?? {}).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([k, v]) => `${k} ${r2(v)}`);
    const sig = { bot, conf, top3: probs, multi_lane: r2(pYes(a, 'multi_lane')), enough_context: r2(pYes(a, 'enough_context')), needs_kevan_yes: r2(pYes(a, 'needs_kevan_yes')) };
    const flags = sig.needs_kevan_yes >= 0.5 ? ['needs Kevan approval before acting'] : [];
    if (sig.enough_context !== null && sig.enough_context < T.context) return { verdict: 'leo', reasons: [`needs clarification (${sig.enough_context})`], flags, signals: sig };
    if (sig.multi_lane >= T.multi) return { verdict: 'leo', reasons: [`multi-lane (${sig.multi_lane}); lead candidate ${bot}`], flags, signals: sig };
    if (conf < T.conf) return { verdict: 'leo', reasons: [`low confidence: ${bot} @ ${conf}`], flags, signals: sig };
    return { verdict: bot, reasons: [`${bot} @ ${conf}`], flags, signals: sig };
  },
};
