/**
 * andrew-done: ready / fix / human on one finished-work receipt (Andrew's done check).
 * Wording and thresholds: the box's live lane, use-cases/andrew-done/usecase.mjs.
 * Critical miss: unfinished or unproven work called ready.
 */
import { fromUseCase } from './index.mjs';

export default await fromUseCase('andrew-done', {
  data: 'private',
  labels: ['ready', 'fix', 'human'],
  criticalMiss: (label, predicted) => label !== 'ready' && predicted === 'ready',
  bar: { minAgreement: 0.95, maxCriticalMisses: 0, minHoldout: 100 },
});
