/**
 * leo-route: which bot's lane does one request belong to (leo when it needs Leo).
 * Wording and thresholds: the box's live lane, use-cases/leo-route/usecase.mjs.
 * Labels are the roster's bots (roster.json).
 * Critical miss: a request Leo should coordinate sent straight to one bot.
 */
import fs from 'node:fs';
import { fromUseCase } from './index.mjs';

const roster = JSON.parse(fs.readFileSync(new URL('../use-cases/leo-route/roster.json', import.meta.url), 'utf8'));
delete roster._doc;

export default await fromUseCase('leo-route', {
  data: 'private',
  labels: Object.keys(roster),
  criticalMiss: (label, predicted) => label === 'leo' && predicted !== 'leo',
  bar: { minAgreement: 0.95, maxCriticalMisses: 0, minHoldout: 100 },
});
