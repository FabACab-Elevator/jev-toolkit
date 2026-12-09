/**
 * Donna Moss — calendar collision scan + Teams mentions:
 *   personal_or_medical: is this a personal or medical appointment? (protect it; never auto-move)
 *   needs_kevan: does this item need Kevan himself?
 * Input: event text (title, time, location, attendees, body) or a Teams message.
 */
import { noul, pYes, r2, clip } from '../../lib/helpers.mjs';

export const T = { yes: 0.6, no: 0.3 };
const band = (p) => (p === null ? 'unknown' : p >= T.yes ? 'yes' : p <= T.no ? 'no' : 'unsure');

export default {
  id: 'donna-triage',
  bot: 'Donna Moss',
  description: 'Personal/medical appointment? and Needs Kevan? (yes | no | unsure each)',
  prepare(input) {
    const state = { item: clip(input.text, 8000), owner: 'Kevan Pratt, VP Ops at FabACab (elevator cab interiors). Has work Outlook and personal Google calendars; family includes Emily.' };
    const questions = {
      personal_or_medical: noul('The `item` is a personal, family or medical appointment (doctor, dentist, therapy, kids, school, church, personal errand, family event) rather than FabACab work.'),
      needs_kevan: noul('The `item` needs Kevan personally: a decision or approval only he can give, a direct question to him, a meeting where he is required, or a deadline he owns. Not FYI, automated notices, or something an assistant can handle.'),
      urgent_today: noul('The `item` needs attention today or is time-critical.'),
    };
    return { state, questions };
  },
  decide(a) {
    if (!a) return { verdict: 'unsure', personal_or_medical: 'unsure', needs_kevan: 'unsure', reasons: ['jev unavailable — treat as personal and needs Kevan (safe default)'] };
    const pm = r2(pYes(a, 'personal_or_medical'));
    const nk = r2(pYes(a, 'needs_kevan'));
    const ur = r2(pYes(a, 'urgent_today'));
    return {
      verdict: `personal:${band(pm)} needs_kevan:${band(nk)}`,
      personal_or_medical: band(pm), needs_kevan: band(nk), urgent_today: band(ur),
      signals: { personal_or_medical: pm, needs_kevan: nk, urgent_today: ur },
    };
  },
};
