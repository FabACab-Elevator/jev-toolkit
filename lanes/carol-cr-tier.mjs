/**
 * carol-cr-tier: tier_1 (hold for Kevan) / tier_2 (file) on one change request.
 * Wording and thresholds: the box's live lane, use-cases/carol-cr-tier/usecase.mjs.
 * Critical miss: a change with cost or scope impact filed without Kevan.
 */
import { fromUseCase } from './index.mjs';

export default await fromUseCase('carol-cr-tier', {
  data: 'private',
  labels: ['tier_1', 'tier_2'],
  criticalMiss: (label, predicted) => label === 'tier_1' && predicted === 'tier_2',
  bar: { minAgreement: 0.95, maxCriticalMisses: 0, minHoldout: 100 },
});
