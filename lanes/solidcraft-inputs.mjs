/**
 * solidcraft-inputs: complete / needs_human: survey or quote text to typed drawing-engine inputs.
 * Wording and thresholds: the box's live lane, use-cases/solidcraft-inputs/usecase.mjs.
 * Critical miss: inputs a person had to fix passed as complete.
 *
 * Reads SolidCraft's finishes catalog at /workspace/solidcraft/qc_gen/catalog/finishes.json
 * when it prepares an item; where that file is missing it offers only its seven built-in finishes.
 */
import { fromUseCase } from './index.mjs';

export default await fromUseCase('solidcraft-inputs', {
  data: 'private',
  labels: ['complete', 'needs_human'],
  criticalMiss: (label, predicted) => label === 'needs_human' && predicted === 'complete',
  bar: { minAgreement: 0.95, maxCriticalMisses: 0, minHoldout: 100 },
});
