import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { describe, it, expect } from 'vitest';
import { laneNames, loadLane, prepareFor, verdictFor } from '../lanes/index.mjs';
import { ask } from '../ask.mjs';
import { scoreBackend } from '../replay.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const BOX_LANES = [
  'ainsley-cluster', 'andrew-done', 'carol-cr-tier', 'charlie-skeleton', 'danny-relevance', 'donna-triage',
  'joey-relevance', 'leo-route', 'leo-sweep', 'solidcraft-cr', 'solidcraft-inputs',
];
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jev-box-'));

describe('box lanes', () => {
  it('registers every box use case as a lane', () => {
    const useCases = fs.readdirSync(path.join(ROOT, 'use-cases')).filter((d) => fs.existsSync(path.join(ROOT, 'use-cases', d, 'usecase.mjs')));
    expect(useCases.sort()).toEqual(BOX_LANES);
    for (const n of BOX_LANES) expect(laneNames()).toContain(n);
  });

  it('keeps Jev to the public lanes: only Danny and Joey are public', async () => {
    const pub = [];
    for (const n of BOX_LANES) if ((await loadLane(n)).data === 'public') pub.push(n);
    expect(pub).toEqual(['danny-relevance', 'joey-relevance']);
  });

  it('falls back to the box use case verdict when there is no answer', async () => {
    const want = { 'andrew-done': 'human', 'carol-cr-tier': 'tier_1', 'leo-route': 'leo', 'leo-sweep': 'claimed', 'charlie-skeleton': 'check' };
    for (const [n, v] of Object.entries(want)) expect(verdictFor(await loadLane(n), null)).toBe(v);
    // Charlie's fallback depends on the item: the word "skeleton" makes it yes.
    const charlie = await loadLane('charlie-skeleton');
    expect(verdictFor(charlie, null, prepareFor(charlie, 'Skeleton cab, job 88').ctx)).toBe('yes');
  });

  it('passes extra input fields to prepare (ainsley-cluster options)', async () => {
    const lane = await loadLane('ainsley-cluster');
    const { questions } = prepareFor(lane, { text: 'page', options: { a: 'A', b: 'B' } });
    expect(Object.keys(questions.cluster.criteria)).toEqual(['a', 'b', 'no_fit']);
  });

  it('gives verdicts in the lane label set', async () => {
    const leo = await loadLane('leo-route');
    expect(leo.labels).toContain('leo');
    expect(leo.labels).toContain('donna');
    expect(leo.verdict({ bot: { choice: 'donna', confidence: 0.95 }, multi_lane: { noul: 0 }, enough_context: { noul: 1 }, needs_kevan_yes: { noul: 0 } })).toBe('donna');
    const donna = await loadLane('donna-triage');
    const v = donna.verdict({ personal_or_medical: { noul: 0.9 }, needs_kevan: { noul: 0.1 }, urgent_today: { noul: 0 } });
    expect(v).toBe('personal:yes needs_kevan:no');
    expect(donna.labels).toContain(v);
    expect(donna.criticalMiss('personal:yes needs_kevan:no', 'personal:no needs_kevan:no')).toBe(true);
  });

  it('never sends a private lane to Jev', async () => {
    const lane = await loadLane('donna-triage');
    let called = false;
    const out = await ask({ lane, text: 'Dentist 3pm', backend: 'jev', env: { TYPESAFE_API_KEY: 'k', JEV_LOG_DIR: tmp() }, fetchImpl: () => { called = true; } });
    expect(called).toBe(false);
    expect(out.verdict).toBe('unsure');
  });

  it('replays a box lane with per-item questions and context', async () => {
    const lane = await loadLane('charlie-skeleton');
    const states = [];
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      states.push(body.state);
      return new Response(JSON.stringify({ answers: { is_skeleton: { noul: 0.9 }, explicitly_not_skeleton: { noul: 0 } }, model: 'm', usage: { input_tokens: 1 } }), { status: 200 });
    };
    const env = { CLEF_BASE_URL: 'http://127.0.0.1:30000', JEV_LOG_DIR: tmp() };
    const rows = [{ text: 'skeleton cab one', label: 'yes' }, { text: 'skeleton cab two', label: 'yes' }];
    const r = await scoreBackend({ lane, backend: 'clef', rows, env, fetchImpl, invariance: false });
    expect(r.answered).toBe(2);
    expect(r.agreement).toBe(1);
    expect(states.length).toBe(2);
    expect(JSON.stringify(states[0])).toContain('skeleton cab one');
  });
});

describe('box jev-ask from this repo', () => {
  it('lists the repo use cases and answers with the fallback when Jev is off', () => {
    const home = tmp();
    const out = execFileSync(process.execPath, [path.join(ROOT, 'lib', 'jev-ask.mjs'), 'leo-sweep'], {
      input: 'Fixed the sync, see commit abc1234',
      env: { ...process.env, JEV_ENABLED: '0', JEV_HOME: home },
    }).toString();
    const j = JSON.parse(out);
    expect(j.verdict).toBe('claimed');
    expect(j.mode).toBe('shadow');
    // Shadow logs stay in $JEV_HOME/shadow-logs, as on the box.
    const log = fs.readFileSync(path.join(home, 'shadow-logs', 'leo-sweep.jsonl'), 'utf8');
    expect(log).not.toContain('Fixed the sync');
    expect(log).toContain(crypto.createHash('sha256').update('Fixed the sync, see commit abc1234').digest('hex').slice(0, 16));
  });
});
