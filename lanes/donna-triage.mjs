/**
 * donna-triage: personal or medical? and needs Kevan? (yes / no / unsure each) on one
 * calendar event or Teams message. The verdict is both answers: "personal:<band> needs_kevan:<band>".
 * Wording and thresholds: the box's live lane, use-cases/donna-triage/usecase.mjs.
 * Critical miss: a personal or medical appointment read as not personal (it could be moved).
 */
import { fromUseCase } from './index.mjs';

const bands = ['yes', 'no', 'unsure'];

export default await fromUseCase('donna-triage', {
  data: 'private',
  labels: bands.flatMap((p) => bands.map((k) => `personal:${p} needs_kevan:${k}`)),
  criticalMiss: (label, predicted) => label.startsWith('personal:yes') && String(predicted).startsWith('personal:no'),
  bar: { minAgreement: 0.95, maxCriticalMisses: 0, minHoldout: 100 },
});
