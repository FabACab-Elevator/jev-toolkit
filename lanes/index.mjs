/**
 * Lane registry. A lane is one decision the fleet makes over and over, written
 * once: its data class, its typed questions, the code that turns answers into a
 * verdict, and the bar it must pass in replay before anything acts on it.
 *
 * Add a lane by adding lanes/<name>.mjs that default-exports:
 *   { name, data: 'public' | 'private', labels: [...], fallback,
 *     questions(), verdict(answers), criticalMiss(label, predicted)?, bar? }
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
