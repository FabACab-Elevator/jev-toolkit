/**
 * ainsley-cluster: which vault cluster does one unclustered page belong to, or unsure.
 * Wording and thresholds: the box's live lane, use-cases/ainsley-cluster/usecase.mjs.
 * Labels are the default cluster menu (clusters.json) plus no_fit and unsure; an item can
 * pass its own menu as {"text": ..., "options": {...}}.
 * Critical miss: a stub or unsure page filed into a cluster.
 */
import fs from 'node:fs';
import { fromUseCase } from './index.mjs';

const menu = JSON.parse(fs.readFileSync(new URL('../use-cases/ainsley-cluster/clusters.json', import.meta.url), 'utf8'));
delete menu._doc;

export default await fromUseCase('ainsley-cluster', {
  data: 'private',
  labels: [...new Set([...Object.keys(menu), 'no_fit', 'unsure'])],
  criticalMiss: (label, predicted) => label === 'unsure' && predicted !== 'unsure',
  bar: { minAgreement: 0.95, maxCriticalMisses: 0, minHoldout: 100 },
});
