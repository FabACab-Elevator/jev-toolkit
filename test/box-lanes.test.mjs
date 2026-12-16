import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { describe, it, expect } from 'vitest';
import { laneNames, loadLane, prepareFor, verdictFor } from '../lanes/index.mjs';
import { ask } from '../ask.mjs';
import { scoreBackend } from '../replay.mjs';
import { logDecision, itemSha } from '../decision-log.mjs';
import { labelFromKey } from '../label.mjs';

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

describe('lane fixes after import', () => {
  it('charlie: a negated skeleton note is a check without Jev, not yes', async () => {
    const lane = await loadLane('charlie-skeleton');
    const fb = (t) => verdictFor(lane, null, prepareFor(lane, t).ctx);
    expect(fb('Standard steel shell; not a skeleton cab')).toBe('check');
    expect(fb('Non-skeleton shell')).toBe('check');
    expect(fb('Skeleton shell, sticks at run minus 0.5')).toBe('yes');
  });

  // solidcraft-inputs reads the finishes catalog only inside prepare(); decide() needs no file.
  const sc = async () => (await import('../use-cases/solidcraft-inputs/usecase.mjs')).default;
  const confident = (cands, pick) => {
    const a = {};
    for (const k of ['A', 'B', 'C', 'H', 'drop', 'capacity', 'hatch_side', 'hatch_back']) {
      const key = pick[k] ?? 'none';
      a[`num_${k}`] = { probabilities: { [key]: 0.95 } };
    }
    for (const k of ['model', 'opening', 'ceiling', 'finish_upper', 'finish_lower', 'finish_tframe']) a[k] = { choice: 'x', confidence: 0.95 };
    for (const k of ['skeleton', 'emergency_lighting', 'handrail']) a[k] = { noul: 0.05 };
    a.hatch_location = { choice: 'not_stated', confidence: 0.95 };
    return a;
  };

  it('solidcraft-inputs: offers mixed-fraction widths and grouped capacities, not part sizes or money', async () => {
    const lane = await loadLane('solidcraft-inputs');
    const { ctx } = prepareFor(lane, 'Cab dimensions\nB2: 80 1/2 in\nCapacity: 2,500 lbs\nHandrail 1 1/2" dia\nPO total $12,500');
    const values = ctx.cands.map((c) => c.value);
    expect(values).toContain(80.5);
    expect(values).toContain(2500);
    expect(values).not.toContain(80);
    expect(values).not.toContain(1.5);
    expect(values).not.toContain(12500);
  });

  it('solidcraft-inputs: feet with mixed inches is one number', async () => {
    const lane = await loadLane('solidcraft-inputs');
    for (const [t, want] of [[`B2: 6' 10 1/2"`, 82.5], [`B2: 6' 8 1/2"`, 80.5]]) {
      const values = prepareFor(lane, t).ctx.cands.map((c) => c.value);
      expect(values).toContain(want);
      expect(values).not.toContain(72);
      expect(values).not.toContain(10.5);
    }
  });

  it('solidcraft-inputs: small fractions count for a drop or hatch offset, label above or below', async () => {
    const lane = await loadLane('solidcraft-inputs');
    const vals = (t) => prepareFor(lane, t).ctx.cands.map((c) => c.value);
    expect(vals('4 1/2 in\nCeiling Drop')).toContain(4.5);
    expect(vals('Ceiling Drop\n4 1/2 in')).toContain(4.5);
    expect(vals('Hatch offset from back wall: 4 1/2 in')).toContain(4.5);
    expect(vals('Handrail 1 1/2" dia')).not.toContain(1.5);
  });

  it('solidcraft-inputs: a circled drop wins over Jev, and the conflict is kept', async () => {
    const uc = await sc();
    const cands = [{ key: 'n1', value: 88, raw: '88' }, { key: 'n2', value: 60, raw: '60' }, { key: 'n3', value: 96, raw: '96' }, { key: 'n4', value: 4, raw: '4' }];
    const a = confident(cands, { A: 'n2', B: 'n1', H: 'n3', drop: 'n4' });
    const out = uc.decide(a, { cands, marks: { drop: ['6'] } });
    expect(out.inputs.drop).toBe(6);
    expect(out.conflicts.join(' ')).toMatch(/drop: jev 4 vs survey circled 6/);
  });

  it('solidcraft-inputs: never complete without width, height and a depth', async () => {
    const uc = await sc();
    const cands = [{ key: 'n1', value: 60, raw: '60' }, { key: 'n2', value: 96, raw: '96' }];
    const out = uc.decide(confident(cands, { A: 'n1', H: 'n2' }), { cands, marks: null });
    expect(out.verdict).toBe('needs_human');
    expect(out.needs_human).toContain('B');
    const ok = [...cands, { key: 'n3', value: 80, raw: '80' }];
    expect(uc.decide(confident(ok, { A: 'n1', H: 'n2', B: 'n3' }), { cands: ok, marks: null }).needs_human).not.toContain('B');
  });

  it('keeps structured input through the text log, labels and replay identity', () => {
    const dir = tmp();
    const env = { JEV_LOG_DIR: dir, JEV_LOG_TEXT: 'solidcraft-cr' };
    const input = { text: 'widen the cab', candidates: [{ key: 'c0', text: 'B wall width' }] };
    const sha = logDecision({ lane: 'solidcraft-cr', text: input.text, input, backend: 'jev', result: null, verdict: 'human', env });
    const row = JSON.parse(fs.readFileSync(path.join(dir, 'text-log', 'solidcraft-cr.jsonl'), 'utf8'));
    expect(row.input).toEqual({ candidates: input.candidates });
    expect(sha).toBe(itemSha(input.text, row.input));
    // Same text, different candidates: a different item.
    expect(itemSha('widen the cab', { candidates: [] })).not.toBe(sha);
    // Text alone keeps its old identity.
    expect(itemSha('plain', null)).toBe(crypto.createHash('sha256').update('plain').digest('hex'));
  });

  it('labels by number, so lanes whose labels share a first letter still work', () => {
    expect(labelFromKey('2', ['tier_1', 'tier_2'])).toBe('tier_2');
    expect(labelFromKey('t', ['tier_1', 'tier_2'])).toBeNull();
    expect(labelFromKey('9', ['a'])).toBeNull();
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
    expect(fs.statSync(path.join(home, 'shadow-logs', 'leo-sweep.jsonl')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(home, 'shadow-logs')).mode & 0o777).toBe(0o700);
  });

  it('keeps text for labeling on a public lane named in JEV_LOG_TEXT, with the bot call beside it', () => {
    const home = tmp();
    const logs = tmp();
    const text = 'Claude Code 2.1.400 adds hook X\nhttps://example.com/post';
    execFileSync(process.execPath, [path.join(ROOT, 'lib', 'jev-ask.mjs'), 'danny-relevance', '--bot-call', 'keep', '--caller', 'danny'], {
      input: text,
      env: { ...process.env, JEV_ENABLED: '0', JEV_HOME: home, JEV_LOG_DIR: logs, JEV_LOG_TEXT: 'danny-relevance,joey-relevance' },
    });
    const rows = fs.readFileSync(path.join(logs, 'text-log', 'danny-relevance.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(rows).toHaveLength(1);
    expect(rows[0].text).toBe(text);
    expect(rows[0].sha256).toBe(itemSha(text, null));
    expect(rows[0].bot_call).toBe('keep');
    expect(rows[0].caller).toBe('danny');
    // The shadow log still never holds the text.
    expect(fs.readFileSync(path.join(home, 'shadow-logs', 'danny-relevance.jsonl'), 'utf8')).not.toContain('hook X');
  });

  it('never keeps text for a private lane, even when JEV_LOG_TEXT names it', () => {
    const logs = tmp();
    execFileSync(process.execPath, [path.join(ROOT, 'lib', 'jev-ask.mjs'), 'leo-sweep'], {
      input: 'Fixed the sync, see commit abc1234',
      env: { ...process.env, JEV_ENABLED: '0', JEV_HOME: tmp(), JEV_LOG_DIR: logs, JEV_LOG_TEXT: '1' },
    });
    expect(fs.existsSync(path.join(logs, 'text-log', 'leo-sweep.jsonl'))).toBe(false);
  });

  it('keeps no text when JEV_LOG_TEXT is unset, or with --no-log', () => {
    const logs = tmp();
    const env = { ...process.env, JEV_ENABLED: '0', JEV_HOME: tmp(), JEV_LOG_DIR: logs };
    delete env.JEV_LOG_TEXT;
    execFileSync(process.execPath, [path.join(ROOT, 'lib', 'jev-ask.mjs'), 'danny-relevance'], { input: 'a post', env });
    execFileSync(process.execPath, [path.join(ROOT, 'lib', 'jev-ask.mjs'), 'danny-relevance', '--no-log'], {
      input: 'another post',
      env: { ...env, JEV_LOG_TEXT: '1' },
    });
    expect(fs.existsSync(path.join(logs, 'text-log', 'danny-relevance.jsonl'))).toBe(false);
  });
});
