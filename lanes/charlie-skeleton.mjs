/**
 * charlie-skeleton: yes / no / check: is this job a skeleton cab (Charlie's drawing check)?
 * Wording and thresholds: the box's live lane, use-cases/charlie-skeleton/usecase.mjs.
 * Critical miss: a skeleton job drawn as a standard shell.
 */
import { fromUseCase } from './index.mjs';

export default await fromUseCase('charlie-skeleton', {
  data: 'private',
  labels: ['yes', 'no', 'check'],
  criticalMiss: (label, predicted) => label === 'yes' && predicted === 'no',
  bar: { minAgreement: 0.95, maxCriticalMisses: 0, minHoldout: 100 },
});
