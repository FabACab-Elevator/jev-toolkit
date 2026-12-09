/**
 * joey-relevance: keep / maybe / drop on one public elevator-industry or competitor news item, before Joey's "3 fresh" digest.
 * Wording and thresholds: the box's live lane, use-cases/joey-relevance/usecase.mjs.
 * Critical miss: Joey drops an item Kevan kept.
 */
import { fromUseCase } from './index.mjs';

export default await fromUseCase('joey-relevance', {
  data: 'public',
  labels: ['keep', 'maybe', 'drop'],
  criticalMiss: (label, predicted) => label === 'keep' && predicted === 'drop',
  bar: { minAgreement: 0.95, maxCriticalMisses: 0, minHoldout: 100 },
});
