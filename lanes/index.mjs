/**
 * Lane registry. A lane is one decision the fleet makes over and over, written
 * once: its data class, its typed questions, the code that turns answers into a
 * verdict, and the bar it must pass in replay before anything acts on it.
 *
 * Add a lane by adding lanes/<name>.mjs that default-exports:
 *   { name, data: 'public' | 'private', labels: [...], fallback,
 *     questions(), verdict(answers), criticalMiss(label, predicted)?, bar? }
 * or, for a lane whose questions depend on the item, prepare(input) -> { state, questions, ctx }
 * and verdict(answers, ctx). fromUseCase() builds that shape from a box use case in use-cases/,
 * so ask, label and replay run the box's exact wording and thresholds.
 * A lane with no `data` is treated as private.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export function laneNames() {
  return fs
    .readdirSync(HERE)
    .filter((n) => n.endsWith('.mjs') && n !== 'index.mjs')
    .map((n) => n.replace(/\.mjs$/, ''))
    .sort();
}

export async function loadLane(name) {
  if (!/^[a-z0-9-]+$/.test(name) || !laneNames().includes(name)) {
    throw new Error(`unknown lane "${name}". Lanes: ${laneNames().join(', ') || '(none)'}`);
  }
  const mod = await import(pathToFileURL(path.join(HERE, `${name}.mjs`)).href);
  return mod.default;
}

/**
 * Wrap use-cases/<name>/usecase.mjs (the box's jev-ask lane) as a toolkit lane. The use case
 * stays the one source: its prepare() builds the state and questions, its decide() the verdict.
 */
export async function fromUseCase(name, { data, labels, criticalMiss, labelProbabilities, confidence, bar }) {
  const file = path.join(HERE, '..', 'use-cases', name, 'usecase.mjs');
  const uc = (await import(pathToFileURL(file).href)).default;
  return {
    name,
    data,
    labels,
    bot: uc.bot,
    description: uc.description,
    source: `use-cases/${name}/usecase.mjs`,
    fallback: uc.decide(null, {}).verdict,
    prepare: (input) => uc.prepare(input),
    questions() {
      throw new Error(`${name} builds its questions from each item: use prepareFor(lane, input)`);
    },
    verdict: (answers, ctx = {}) => uc.decide(answers, ctx).verdict,
    fallbackFor: (ctx = {}) => uc.decide(null, ctx).verdict,
    criticalMiss,
    labelProbabilities,
    confidence,
    bar,
  };
}

/**
 * State, questions and verdict context for one item. `input` is the item text, or an object
 * { text, ...extra } (extra fields such as ainsley-cluster's `options` reach prepare()).
 */
export function prepareFor(lane, input) {
  const inp = typeof input === 'string' ? { text: input } : { ...input, text: String(input?.text ?? '') };
  if (typeof lane.prepare !== 'function') return { state: inp.text, questions: lane.questions(), ctx: {} };
  const { state, questions, ctx = {} } = lane.prepare(inp);
  return { state, questions, ctx: { ...ctx, input: inp } };
}

/** The lane's verdict on a backend answer, or its fallback when there is none. */
export function verdictFor(lane, answers, ctx = {}) {
  if (answers == null) return lane.fallbackFor ? lane.fallbackFor(ctx) : lane.fallback;
  return lane.verdict(answers, ctx);
}
