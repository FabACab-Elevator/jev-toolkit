/**
 * Carol Fitzpatrick — change-request tier (Tier 1 hold / Tier 2 file) + ship-timing pre-flag.
 * Rubric: Donna's "0_Change Requests — Impact Triage Rubric" (Tier 1 = financial / scope / existential impact;
 * Tier 2 = admin or minor spec tweak with no cost impact; when unsure -> Tier 1).
 * Input: the Formstack CR email text (Project Number, Areas Impacted, "What updates…").
 *   Optional JSON field "clickup_ship_window" (e.g. "Early") so code can flag a mismatch.
 */
import { choice, noul, pYes, picked, confidenceOf, r2, clip } from '../../lib/helpers.mjs';

export const T = { tier2Min: 0.8, signal: 0.5, timingConf: 0.6 };
const MONEY_RE = /\$\s?\d|\b\d[\d,]*\s?(?:dollars|usd)\b|\bPO\s*#?\s*\d/i;

export default {
  id: 'carol-cr-tier',
  bot: 'Carol Fitzpatrick',
  description: 'Change request: tier_1 (hold for Kevan) | tier_2 (file); ship timing early | on_time | not_stated',
  prepare(input) {
    const text = clip(input.text);
    const state = { change_request_email: text, company: 'FabACab builds elevator cab interiors (cabs) to order.' };
    const questions = {
      tier: choice('Classify this change-request email by its impact on FabACab, reading mainly the "What updates are needing to be made?" field. The standard Formstack submission PDF attachment is on every request and is NOT a signal.', {
        tier_1: 'Financial, scope or existential impact that Kevan must evaluate: job cancelled, lost or paused; cabs added; added parts or work with cost; a real PO attached; any dollar figure or quantity change; anything changing what FabACab is paid or must build.',
        tier_2: 'Administrative or a minor spec tweak with no cost impact: ship-to or address update, small dimensional change with no cost impact, spec clarification that adds no scope, contact or logistics update.',
      }),
      cancellation: noul('The job is cancelled, lost, on hold or paused indefinitely.'),
      scope_or_cost_added: noul('The change adds cabs, parts, work, scope or cost, or changes a quantity.'),
      ship_timing: choice('What does the email say about when the job should ship relative to its scheduled date?', {
        early: 'Asks to ship or deliver earlier than scheduled, pulls the date in, or says "early".',
        on_time: 'Says ship on time or on the scheduled date, or keeps the existing date.',
        later: 'Pushes the ship date out, delays or holds shipment.',
        not_stated: 'Does not say anything about ship timing.',
      }),
    };
    return { state, questions, ctx: { moneyHit: MONEY_RE.test(text) } };
  },
  decide(a, { moneyHit, input }) {
    if (!a) return { verdict: 'tier_1', reasons: ['jev unavailable — default Tier 1 (hold + surface)'], uncertain: true };
    const tier = picked(a, 'tier');
    const tierP = a.tier?.probabilities ?? {};
    const sig = {
      tier, p_tier_2: r2(tierP.tier_2 ?? (tier === 'tier_2' ? confidenceOf(a, 'tier') : 1 - confidenceOf(a, 'tier'))),
      cancellation: r2(pYes(a, 'cancellation')), scope_or_cost_added: r2(pYes(a, 'scope_or_cost_added')),
    };
    const timing = picked(a, 'ship_timing');
    const timingConf = r2(confidenceOf(a, 'ship_timing'));
    const reasons = [];
    let verdict = 'tier_2';
    if (moneyHit) reasons.push('dollar figure or PO number in text');
    if (sig.cancellation >= T.signal) reasons.push(`cancellation (${sig.cancellation})`);
    if (sig.scope_or_cost_added >= T.signal) reasons.push(`scope/cost added (${sig.scope_or_cost_added})`);
    if (reasons.length || sig.p_tier_2 < T.tier2Min) verdict = 'tier_1';
    const uncertain = verdict === 'tier_1' && !reasons.length; // held only because Tier 2 wasn't sure enough
    if (uncertain) reasons.push(`not sure this matters — flagging to be safe (p_tier_2 ${sig.p_tier_2})`);
    if (verdict === 'tier_2') reasons.push(`admin / no-cost change (p_tier_2 ${sig.p_tier_2})`);
    const ship = { timing: timingConf >= T.timingConf ? timing : 'unclear', confidence: timingConf };
    const cu = input.clickup_ship_window ? String(input.clickup_ship_window).toLowerCase().replace(/[\s-]+/g, '_') : null;
    if (cu && ship.timing !== 'unclear' && ship.timing !== 'not_stated' && cu !== ship.timing) {
      ship.flag = `email says ${ship.timing} but ClickUp ship window says ${cu} — confirm`;
    }
    return { verdict, reasons, uncertain, ship, signals: sig };
  },
};
