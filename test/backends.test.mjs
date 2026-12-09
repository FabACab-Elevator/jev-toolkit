// @vitest-environment node
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decide, dataGate, isLocalHost, haikuToJevAnswers } from '../backends.mjs';
import { logDecision, purgeTextLog, textLoggingOn, sha256, withFileLock, appendJsonl } from '../decision-log.mjs';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { loadLane, laneNames, prepareFor, verdictFor } from '../lanes/index.mjs';
import { ask, parseInput } from '../ask.mjs';
import { scoreBackend, splitOf, wilson, neutralizeChoices, restoreChoices, formatTable, readLabels } from '../replay.mjs';
import { pendingRows, labelFromKey, inertText } from '../label.mjs';
import { choice, noul, score } from '../client.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jev-'));

function stubFetch(answerFor, calls = []) {
  return {
    calls,
    fn: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, body });
      return {
        ok: true,
        status: 200,
        json: async () => ({ model: body.model, answers: answerFor(body), usage: { input_tokens: 500 } }),
      };
    },
  };
}

/** Fake Anthropic client: returns a JSON text block built by `reply(request)`. */
function fakeAnthropic(reply, calls = []) {
  return {
    calls,
    messages: {
      create: async (req) => {
        calls.push(req);
        return {
          model: req.model,
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: JSON.stringify(reply(req)) }],
          usage: { input_tokens: 1000, output_tokens: 100 },
        };
      },
    },
  };
}

const dannyAnswers = (rel, hype = 0, sec = 0) => ({
  relevance: { score: rel, probabilities: { 0: 0.1, 1: 0.2, 2: 0.3, 3: 0.4 } },
  hype_or_promo: { noul: hype },
  security_or_breaking: { noul: sec },
});

describe('data gate', () => {
  it('lets Jev see public text only, and treats an unknown class as private', () => {
    expect(dataGate('jev', 'public').allowed).toBe(true);
    expect(dataGate('jev', 'private').allowed).toBe(false);
    expect(dataGate('jev', undefined).allowed).toBe(false);
  });

  it('allows private text to Clef only on a local or tailnet host', () => {
    expect(dataGate('clef', 'private', {}).allowed).toBe(false);
    expect(dataGate('clef', 'private', { CLEF_BASE_URL: 'http://127.0.0.1:30000' }).allowed).toBe(true);
    expect(dataGate('clef', 'private', { CLEF_BASE_URL: 'http://100.96.242.69:30000' }).allowed).toBe(true);
    expect(dataGate('clef', 'private', { CLEF_BASE_URL: 'https://gpu.example.com' }).allowed).toBe(false);
    expect(dataGate('clef', 'public', { CLEF_BASE_URL: 'https://gpu.example.com' }).allowed).toBe(false);
    expect(dataGate('clef', 'public', { CLEF_BASE_URL: 'https://gpu.example.com', CLEF_EXTERNAL_OK: '1' }).allowed).toBe(true);
  });

  it('recognizes local hosts', () => {
    for (const h of ['localhost', '127.0.0.1', '10.0.0.5', '192.168.1.2', '172.20.0.1', '100.112.94.17', 'box.tail1234.ts.net']) {
      expect(isLocalHost(h)).toBe(true);
    }
    for (const h of ['8.8.8.8', '172.32.0.1', '100.128.0.1', 'api.typesafe.ai']) expect(isLocalHost(h)).toBe(false);
  });

  it('never calls a gated backend', async () => {
    const { fn, calls } = stubFetch(() => ({}));
    const out = await decide({ backend: 'jev', dataClass: 'private', state: 'x', questions: {}, env: { TYPESAFE_API_KEY: 'k' }, fetchImpl: fn });
    expect(out).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('honors the kill switch on every backend', async () => {
    const anthropic = fakeAnthropic(() => ({}));
    const out = await decide({ backend: 'haiku', dataClass: 'public', state: 'x', questions: {}, env: { JEV_ENABLED: '0' }, anthropic });
    expect(out).toBeNull();
    expect(anthropic.calls).toHaveLength(0);
  });
});

describe('backends', () => {
  const questions = { a: noul('A is true'), pick: choice('Which?', { red: 'Red', blue: 'Blue' }), lvl: score('How much?', ['none', 'some', 'lots']) };

  it('sends Clef the Jev body at CLEF_BASE_URL/v1/systemone with the Clef model', async () => {
    const { fn, calls } = stubFetch(() => ({ a: { noul: 0.8 } }));
    const out = await decide({
      backend: 'clef',
      dataClass: 'private',
      state: 'x',
      questions,
      env: { CLEF_BASE_URL: 'http://127.0.0.1:30000/' },
      fetchImpl: fn,
    });
    expect(calls[0].url).toBe('http://127.0.0.1:30000/v1/systemone');
    expect(calls[0].body.model).toBe('Cloudflare/clef-flash');
    expect(Object.keys(calls[0].body.questions)).toEqual(['a', 'pick', 'lvl']);
    expect(out.backend).toBe('clef');
    expect(out.costUsd).toBe(0);
  });

  it('asks Haiku for schema-constrained JSON and returns Jev-shaped answers', async () => {
    const anthropic = fakeAnthropic(() => ({
      a: { p_yes: 1.4 },
      pick: { pick: 'blue', probabilities: { red: 1, blue: 3 } },
      lvl: { pick: '2', probabilities: { 0: 0, 1: 0.5, 2: 0.5 } },
    }));
    const out = await decide({ backend: 'haiku', dataClass: 'private', state: 'secret job text', questions, env: {}, anthropic });
    const req = anthropic.calls[0];
    expect(req.model).toBe('claude-haiku-5-5');
    expect(req.output_config.format.type).toBe('json_schema');
    expect(req.output_config.format.schema.required).toEqual(['a', 'pick', 'lvl']);
    expect(req.output_config.format.schema.properties.pick.properties.pick.enum).toEqual(['red', 'blue']);
    expect(out.answers.a.noul).toBe(1);
    expect(out.answers.pick).toMatchObject({ choice: 'blue', confidence: 0.75 });
    expect(out.answers.lvl.score).toBeCloseTo(1.5);
    expect(out.costUsd).toBeCloseTo((1000 * 0.1 + 100 * 0.5) / 1e6);
  });

  it('returns null on a Haiku refusal or a thrown error', async () => {
    const refusing = { messages: { create: async () => ({ stop_reason: 'refusal', content: [] }) } };
    expect(await decide({ backend: 'haiku', dataClass: 'public', state: 'x', questions, env: {}, anthropic: refusing })).toBeNull();
    const broken = { messages: { create: async () => { throw new Error('boom'); } } };
    expect(await decide({ backend: 'haiku', dataClass: 'public', state: 'x', questions, env: {}, anthropic: broken })).toBeNull();
  });

  it('falls back to the highest probability when Haiku picks an unknown option', () => {
    const a = haikuToJevAnswers({ pick: choice('?', { x: 'X', y: 'Y' }) }, { pick: { pick: 'z', probabilities: { x: 0.2, y: 0.8 } } });
    expect(a.pick.choice).toBe('y');
  });
});

describe('decision log', () => {
  it('logs hash and length always, and text only for flagged lanes', () => {
    const dir = tmp();
    const env = { JEV_LOG_DIR: dir, JEV_LOG_TEXT: 'danny-relevance' };
    logDecision({ lane: 'danny-relevance', text: 'hello', backend: 'jev', result: { answers: {} }, verdict: 'keep', env });
    logDecision({ lane: 'carol-cr-tier', text: 'customer text', backend: 'haiku', result: null, verdict: 'maybe', env });
    const d = fs.readFileSync(path.join(dir, 'decisions', 'danny-relevance.jsonl'), 'utf8');
    expect(JSON.parse(d)).toMatchObject({ sha256: sha256('hello'), length: 5, verdict: 'keep' });
    expect(d).not.toContain('"hello"');
    expect(fs.readFileSync(path.join(dir, 'text-log', 'danny-relevance.jsonl'), 'utf8')).toContain('"text":"hello"');
    expect(fs.existsSync(path.join(dir, 'text-log', 'carol-cr-tier.jsonl'))).toBe(false);
  });

  it('reads the flag as off, all lanes, or a list', () => {
    expect(textLoggingOn('a', {})).toBe(false);
    expect(textLoggingOn('a', { JEV_LOG_TEXT: '0' })).toBe(false);
    expect(textLoggingOn('a', { JEV_LOG_TEXT: '1' })).toBe(true);
    expect(textLoggingOn('a', { JEV_LOG_TEXT: 'b, a' })).toBe(true);
    expect(textLoggingOn('a', { JEV_LOG_TEXT: 'b' })).toBe(false);
  });

  it('refuses a bad retention value instead of purging everything', () => {
    const dir = tmp();
    const env = { JEV_LOG_DIR: dir, JEV_LOG_TEXT: '1' };
    logDecision({ lane: 'l', text: 'keep me', backend: 'jev', result: null, verdict: 'x', env });
    for (const days of ['abc', '30d', '', '0', '-1']) expect(() => purgeTextLog({ env, days })).toThrow(/retention/);
    expect(() => purgeTextLog({ env: { ...env, JEV_TEXT_RETENTION_DAYS: '' } })).toThrow(/retention/);
    expect(fs.readFileSync(path.join(dir, 'text-log', 'l.jsonl'), 'utf8')).toContain('keep me');
  });

  it('purges old labels on non-public lanes and keeps public-lane labels', () => {
    const dir = tmp();
    const now = Date.parse('2026-12-05T00:00:00Z');
    fs.mkdirSync(path.join(dir, 'labels'));
    const rows = [
      { at: '2026-10-01T00:00:00Z', data: 'public', text: 'old public', label: 'keep' },
      { at: '2026-10-01T00:00:00Z', data: 'private', text: 'old private', label: 'a' },
      { at: '2026-12-01T00:00:00Z', data: 'private', text: 'new private', label: 'a' },
    ];
    fs.writeFileSync(path.join(dir, 'labels', 'x.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    expect(purgeTextLog({ env: { JEV_LOG_DIR: dir }, now })).toEqual({ kept: 2, removed: 1 });
    const left = fs.readFileSync(path.join(dir, 'labels', 'x.jsonl'), 'utf8');
    expect(left).toContain('old public');
    expect(left).toContain('new private');
    expect(left).not.toContain('old private');
  });

  it('purge waits for a held lock, so a row appended during it is kept', async () => {
    const dir = tmp();
    const file = path.join(dir, 'text-log', 'l.jsonl');
    const env = { JEV_LOG_DIR: dir, JEV_LOG_TEXT: '1' };
    logDecision({ lane: 'l', text: 'old', backend: 'jev', result: null, verdict: 'x', at: '2026-10-01T00:00:00Z', env });
    fs.mkdirSync(`${file}.lock`);
    const mod = pathToFileURL(path.resolve(__dirname, '../decision-log.mjs')).href;
    const code = `import(${JSON.stringify(mod)}).then((m) => console.log(JSON.stringify(m.purgeTextLog({ env: { JEV_LOG_DIR: ${JSON.stringify(dir)} }, now: ${Date.parse('2026-12-05T00:00:00Z')} }))))`;
    const child = spawn(process.execPath, ['-e', code]);
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    const done = new Promise((resolve) => child.on('close', resolve));
    await new Promise((r) => setTimeout(r, 300));
    expect(child.exitCode).toBeNull(); // still waiting on the lock
    fs.appendFileSync(file, `${JSON.stringify({ at: '2026-12-04T00:00:00Z', lane: 'l', text: 'late' })}\n`);
    fs.rmSync(`${file}.lock`, { recursive: true });
    expect(await done).toBe(0);
    expect(JSON.parse(out)).toEqual({ kept: 1, removed: 1 });
    const left = fs.readFileSync(file, 'utf8');
    expect(left).toContain('late');
    expect(left).not.toContain('"old"');
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
  });

  it('clears a stale lock and releases the lock after an append', () => {
    const dir = tmp();
    const file = path.join(dir, 'x.jsonl');
    fs.mkdirSync(`${file}.lock`);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(`${file}.lock`, old, old);
    appendJsonl(file, { a: 1 });
    expect(fs.readFileSync(file, 'utf8')).toBe('{"a":1}\n');
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
    expect(() => withFileLock(file, () => { throw new Error('boom'); })).toThrow('boom');
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
  });

  it('purges text older than the retention window', () => {
    const dir = tmp();
    const env = { JEV_LOG_DIR: dir, JEV_LOG_TEXT: '1' };
    const now = Date.parse('2026-12-05T00:00:00Z');
    logDecision({ lane: 'l', text: 'old', backend: 'jev', result: null, verdict: 'x', at: '2026-10-01T00:00:00Z', env });
    logDecision({ lane: 'l', text: 'new', backend: 'jev', result: null, verdict: 'x', at: '2026-12-01T00:00:00Z', env });
    expect(purgeTextLog({ env, now })).toEqual({ kept: 1, removed: 1 });
    const left = fs.readFileSync(path.join(dir, 'text-log', 'l.jsonl'), 'utf8');
    expect(left).toContain('new');
    expect(left).not.toContain('old');
  });
});

describe('danny-relevance lane', async () => {
  const lane = await loadLane('danny-relevance');

  it('is registered and public', () => {
    expect(laneNames()).toContain('danny-relevance');
    expect(lane.data).toBe('public');
  });

  it('applies the spec thresholds', () => {
    // The box's live thresholds (use-cases/danny-relevance/usecase.mjs): keep 2.0, maybe 1.5
    // since the 2026-10-24 shadow tuning (the vault spec's 1.3 is older).
    expect(lane.verdict(dannyAnswers(2.0))).toBe('keep');
    expect(lane.verdict(dannyAnswers(1.5))).toBe('maybe');
    expect(lane.verdict(dannyAnswers(1.49))).toBe('drop');
    expect(lane.verdict(dannyAnswers(2.5, 0.7))).toBe('maybe');
    expect(lane.verdict(dannyAnswers(0.5, 0, 0.6))).toBe('maybe');
    // No answers at all is the fallback; an answer with no relevance score counts as drop, as on the box.
    expect(verdictFor(lane, null)).toBe('maybe');
    expect(lane.verdict({})).toBe('drop');
  });

  it('asks the box lane its exact questions about a structured state', () => {
    const { state, questions } = prepareFor(lane, 'Claude Code ships hooks');
    expect(state.news_item).toBe('Claude Code ships hooks');
    expect(state.reader).toMatch(/Kevan Pratt/);
    expect(Object.keys(questions)).toEqual(['relevance', 'hype_or_promo', 'security_or_breaking']);
  });

  it('rejects unknown or unsafe lane names', async () => {
    await expect(loadLane('../client')).rejects.toThrow(/unknown lane/);
  });
});

describe('ask', () => {
  it('parses plain text and {"text": ...}', () => {
    expect(parseInput('  hi \n')).toBe('hi');
    expect(parseInput('{"text":"from json"}')).toBe('from json');
    expect(parseInput('{not json')).toBe('{not json');
  });

  it('returns the fallback and the gate reason when the backend may not answer', async () => {
    const lane = await loadLane('danny-relevance');
    const out = await ask({ lane, text: 'x', backend: 'clef', env: { JEV_LOG_DIR: tmp() } });
    expect(out.verdict).toBe('maybe');
    expect(out.note).toMatch(/CLEF_BASE_URL/);
    const killed = await ask({ lane, text: 'x', backend: 'jev', env: { JEV_LOG_DIR: tmp(), JEV_ENABLED: '0' } });
    expect(killed.note).toMatch(/^no answer/);
  });

  it('returns the lane verdict from a backend answer', async () => {
    const lane = await loadLane('danny-relevance');
    const { fn } = stubFetch(() => dannyAnswers(2.4));
    const out = await ask({ lane, text: 'x', backend: 'jev', env: { TYPESAFE_API_KEY: 'k', JEV_LOG_DIR: tmp() }, fetchImpl: fn });
    expect(out.verdict).toBe('keep');
  });
});

describe('replay', () => {
  it('splits rows stably by text hash, and respects an explicit split', () => {
    const r = { text: 'same item' };
    expect(splitOf(r)).toBe(splitOf({ text: 'same item' }));
    expect(splitOf({ text: 'x', split: 'tune' })).toBe('tune');
    const sides = new Set(Array.from({ length: 40 }, (_, i) => splitOf({ text: `item ${i}` })));
    expect(sides).toEqual(new Set(['tune', 'holdout']));
  });

  it('computes a Wilson interval', () => {
    const [lo, hi] = wilson(95, 100);
    expect(lo).toBeGreaterThan(0.88);
    expect(lo).toBeLessThan(0.9);
    expect(hi).toBeGreaterThan(0.97);
    expect(wilson(0, 0)).toEqual([0, 0]);
  });

  it('renames choice options to letters and maps answers back', () => {
    const q = { m: choice('?', { keep: 'Keep it', drop: 'Drop it' }), y: noul('y') };
    const { questions, back, changed } = neutralizeChoices(q);
    expect(changed).toBe(true);
    expect(Object.keys(questions.m.criteria)).toEqual(['A', 'B']);
    expect(questions.m.criteria.A).toBe('Keep it');
    expect(questions.y).toBe(q.y);
    const restored = restoreChoices({ m: { choice: 'B', probabilities: { A: 0.3, B: 0.7 } } }, back);
    expect(restored.m).toMatchObject({ choice: 'drop', probabilities: { keep: 0.3, drop: 0.7 } });
  });

  it('scores a backend against labels and applies the bar', async () => {
    const lane = await loadLane('danny-relevance');
    const rows = [
      { text: 'a', label: 'keep' },
      { text: 'b', label: 'drop' },
      { text: 'c', label: 'keep' },
    ];
    const rel = { a: 2.5, b: 0.2, c: 0.1 };
    // The box lane sends a structured state; the item is its news_item.
    const { fn } = stubFetch((body) => dannyAnswers(rel[body.state.news_item]));
    const r = await scoreBackend({ lane, backend: 'jev', rows, env: { TYPESAFE_API_KEY: 'k' }, fetchImpl: fn });
    expect(r.n).toBe(3);
    expect(r.agreement).toBeCloseTo(2 / 3);
    expect(r.criticalMisses).toBe(1);
    expect(r.invarianceFlipRate).toBeNull();
    expect(r.brier).toBeGreaterThan(0);
    expect(r.status).toBe('TOO FEW');
    expect(r.rows[0]).toEqual({ sha256: sha256('a'), label: 'keep', predicted: 'keep' });
    expect(JSON.stringify(r)).not.toContain('"text"');
    expect(formatTable(lane, [r, { backend: 'clef', skipped: 'CLEF_BASE_URL is not set' }])).toMatch(/\| jev \| 3 \| 66\.7%.*TOO FEW \|[\s\S]*skipped: CLEF_BASE_URL/);
  });

  it('never reports PASS below the holdout minimum, even when every row agrees', async () => {
    const lane = await loadLane('danny-relevance');
    const { fn } = stubFetch(() => dannyAnswers(2.5));
    const rows = Array.from({ length: 5 }, (_, i) => ({ text: `k${i}`, label: 'keep' }));
    const r = await scoreBackend({ lane, backend: 'jev', rows, env: { TYPESAFE_API_KEY: 'k' }, fetchImpl: fn });
    expect(r.agreement).toBe(1);
    expect(r.status).toBe('TOO FEW');
  });

  it('never reports PASS when tune rows are in the scored set (--all)', async () => {
    const base = await loadLane('danny-relevance');
    const lane = { ...base, bar: { ...base.bar, minHoldout: 1 } };
    const { fn } = stubFetch(() => dannyAnswers(2.5));
    const holdout = { text: 'h', label: 'keep', split: 'holdout' };
    const tune = { text: 't', label: 'keep', split: 'tune' };
    const env = { TYPESAFE_API_KEY: 'k' };
    expect((await scoreBackend({ lane, backend: 'jev', rows: [holdout], env, fetchImpl: fn })).status).toBe('PASS');
    const mixed = await scoreBackend({ lane, backend: 'jev', rows: [holdout, tune], env, fetchImpl: fn });
    expect(mixed.tuneRows).toBe(1);
    expect(mixed.status).toMatch(/^NOT QUALIFYING/);
  });

  it('measures name-swap flips on a lane with a choice question', async () => {
    const lane = {
      name: 't',
      data: 'public',
      labels: ['yes', 'no'],
      questions: () => ({ m: choice('?', { yes: 'It is', no: 'It is not' }) }),
      verdict: (a) => a?.m?.choice ?? 'no',
      bar: { minAgreement: 0.5, minHoldout: 1 },
    };
    // Original names: answers "yes"; neutral names: answers "B" (= "no"), so every verdict flips.
    const { fn } = stubFetch((body) => ({ m: { choice: body.questions.m.criteria.yes ? 'yes' : 'B', probabilities: {} } }));
    const r = await scoreBackend({ lane, backend: 'jev', rows: [{ text: 'q', label: 'yes' }], env: { TYPESAFE_API_KEY: 'k' }, fetchImpl: fn });
    expect(r.invarianceFlipRate).toBe(1);
    expect(r.status).toBe('PASS');
  });

  it('skips a backend when there are no rows', async () => {
    const lane = await loadLane('danny-relevance');
    expect(await scoreBackend({ lane, backend: 'jev', rows: [], env: { TYPESAFE_API_KEY: 'k' } })).toEqual({ backend: 'jev', skipped: 'no rows to score' });
  });

  it('reports NO ANSWERS rather than a 0% score when nothing answered', async () => {
    const lane = await loadLane('danny-relevance');
    const r = await scoreBackend({ lane, backend: 'jev', rows: [{ text: 'x', label: 'keep' }], env: {} });
    expect(r.status).toMatch(/^NO ANSWERS/);
  });

  it('skips a backend the data gate blocks', async () => {
    const lane = { name: 'p', data: 'private', labels: ['a'], questions: () => ({}), verdict: () => 'a' };
    expect(await scoreBackend({ lane, backend: 'jev', rows: [{ text: 'x', label: 'a' }], env: { TYPESAFE_API_KEY: 'k' } })).toEqual({
      backend: 'jev',
      skipped: 'Jev may see public text only',
    });
  });

  it('rejects a labels file with an unknown label', async () => {
    const lane = await loadLane('danny-relevance');
    const f = path.join(tmp(), 'l.jsonl');
    fs.writeFileSync(f, '{"text":"x","label":"keep"}\n{"text":"y","label":"nope"}\n');
    expect(() => readLabels(f, lane)).toThrow(/line 2/);
  });
});

describe('label', () => {
  it('skips rows already labeled and duplicates', () => {
    const rows = [{ sha256: 'a' }, { sha256: 'b' }, { sha256: 'b' }, { sha256: 'c' }];
    expect(pendingRows(rows, ['a']).map((r) => r.sha256)).toEqual(['b', 'c']);
  });

  it('maps a key to a label', () => {
    const labels = ['keep', 'maybe', 'drop'];
    expect(labelFromKey('k', labels)).toBe('keep');
    expect(labelFromKey('Drop', labels)).toBe('drop');
    expect(labelFromKey('', labels)).toBeNull();
    expect(labelFromKey('x', labels)).toBeNull();
    expect(labelFromKey('dunno', labels)).toBeNull();
    expect(labelFromKey('m', ['maybe', 'mixed'])).toBeNull();
  });

  it('shows terminal controls in captured text as visible codes', () => {
    const spoof = 'real text\u001b[2K\rfake text\u0008\u202egnp.exe\u0007';
    const shown = inertText(spoof);
    expect(shown).toBe('real text\\x1b[2K\\x0dfake text\\x08\\u{202e}gnp.exe\\x07');
    expect(shown).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e]/);
    expect(inertText('line one\n\tline two')).toBe('line one\n\tline two');
  });
});
