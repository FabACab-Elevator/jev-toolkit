/**
 * leo-sweep: closed_with_proof / claimed / proposal / blocked on one bot's sweep or status report.
 * Wording and thresholds: the box's live lane, use-cases/leo-sweep/usecase.mjs.
 * Critical miss: work counted as closed with proof when it isn't.
 */
import { fromUseCase } from './index.mjs';

export default await fromUseCase('leo-sweep', {
  data: 'private',
  labels: ['closed_with_proof', 'claimed', 'proposal', 'blocked'],
  criticalMiss: (label, predicted) => label !== 'closed_with_proof' && predicted === 'closed_with_proof',
  bar: { minAgreement: 0.95, maxCriticalMisses: 0, minHoldout: 100 },
});
