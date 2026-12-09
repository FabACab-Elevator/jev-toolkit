/**
 * solidcraft-cr: proposals / none / human: does a change request touch any SolidCraft input candidates?
 * Wording and thresholds: the box's live lane, use-cases/solidcraft-cr/usecase.mjs.
 * Critical miss: a change that touches drawing inputs reported as none.
 */
import { fromUseCase } from './index.mjs';

export default await fromUseCase('solidcraft-cr', {
  data: 'private',
  labels: ['proposals', 'none', 'human'],
  criticalMiss: (label, predicted) => label === 'proposals' && predicted === 'none',
  bar: { minAgreement: 0.95, maxCriticalMisses: 0, minHoldout: 100 },
});
