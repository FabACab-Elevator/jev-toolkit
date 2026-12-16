// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decide, dataGate, isLocalHost, haikuToJevAnswers, geminiToJevAnswers, toGeminiQuestions, retryWait } from '../backends.mjs';
import { logDecision, purgeTextLog, textLoggingOn, sha256, withFileLock, appendJsonl } from '../decision-log.mjs';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { loadLane, laneNames, prepareFor, verdictFor } from '../lanes/index.mjs';
import { ask, parseInput } from '../ask.mjs';
import { scoreBackend, splitOf, wilson, neutralizeChoices, restoreChoices, formatTable, readLabels, calibrationBands, coverageAtBar, mcnemar, formatCalibration, formatPaired, rowConfidence } from '../replay.mjs';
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
    expect(r.rows[0]).toEqual({ sha256: sha256('a'), label: 'keep', predicted: 'keep', confidence: 0.7, critical: false });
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

describe('gemini backend', () => {
  const env = { GEMINI_API_KEY: 'g', GEMINI_PUBLIC_OK: '1' };

  /** Fake Decisions API: answers built by `answerFor(body)`, statuses served in order first. */
  function geminiFetch(answerFor, statuses = [], calls = []) {
    return {
      calls,
      fn: async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push({ url, init, body });
        const status = statuses.length ? statuses.shift() : 200;
        return {
          ok: status >= 200 && status < 300,
          status,
          headers: { get: (h) => (h === 'retry-after' ? '0' : null) },
          json: async () => ({ answers: answerFor(body), usage: { total_input_tokens: 2000, total_output_tokens: 0 } }),
        };
      },
    };
  }

  it('sees public text only, needs a key, and stays off until GEMINI_PUBLIC_OK=1', () => {
    expect(dataGate('gemini', 'public', env).allowed).toBe(true);
    expect(dataGate('gemini', 'private', env).allowed).toBe(false);
    expect(dataGate('gemini', undefined, env).allowed).toBe(false);
    expect(dataGate('gemini', 'public', { GEMINI_API_KEY: 'g' })).toMatchObject({ allowed: false, reason: expect.stringMatching(/GEMINI_PUBLIC_OK/) });
    expect(dataGate('gemini', 'public', { GEMINI_PUBLIC_OK: '1' })).toMatchObject({ allowed: false, reason: expect.stringMatching(/GEMINI_API_KEY/) });
  });

  it('never calls Google for a private lane', async () => {
    const { fn, calls } = geminiFetch(() => ({}));
    const out = await decide({ backend: 'gemini', dataClass: 'private', state: 'customer text', questions: {}, env, fetchImpl: fn });
    expect(out).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('posts the typed questions to /v1beta/decisions with the key header and returns Jev-shaped answers', async () => {
    const questions = {
      relevance: score('How relevant?', ['none', 'low', 'some', 'high']),
      kind: choice('Which kind?', { tool: 'a tool', news: 'news' }),
      hype: noul('Is it hype?'),
    };
    const { fn, calls } = geminiFetch(() => ({
      relevance: { type: 'score', score: 3, confidence: 0.5, probabilities: { 0: 0.1, 1: 0.1, 2: 0.3, 3: 0.5 }, legend: ['none', 'low', 'some', 'high'] },
      kind: { type: 'choice', choice: 'tool', confidence: 0.8, probabilities: { tool: 0.8, news: 0.2 } },
      hype: { type: 'noul', noul: 0.2, confidence: 0.8 },
    }));
    const out = await decide({ backend: 'gemini', dataClass: 'public', state: { news_item: 'x' }, questions, env, fetchImpl: fn });
    expect(calls[0].url).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
    expect(calls[0].init.headers['x-goog-api-key']).toBe('g');
    expect(calls[0].body).toMatchObject({ model: 'gemini-decision-2', input: '{"news_item":"x"}' });
    expect(Object.keys(calls[0].body.questions)).toEqual(['relevance', 'kind', 'hype']);
    expect(out.backend).toBe('gemini');
    // Score reads as the expected level, the way lane thresholds read Jev's score.
    expect(out.answers.relevance.score).toBeCloseTo(2.2);
    expect(out.answers.relevance.reportedScore).toBe(3);
    expect(out.answers.kind).toMatchObject({ choice: 'tool', confidence: 0.8 });
    expect(out.answers.hype).toEqual({ noul: 0.2 });
    expect(out.costUsd).toBeCloseTo((2000 * 0.1) / 1e6);
  });

  it('retries a 429 or 5xx at most twice, then gives up; a 400 fails at once', async () => {
    const q = { hype: noul('Is it hype?') };
    const ok = geminiFetch(() => ({ hype: { noul: 0.9 } }), [429, 503]);
    expect((await decide({ backend: 'gemini', dataClass: 'public', state: 'x', questions: q, env, fetchImpl: ok.fn })).answers.hype.noul).toBe(0.9);
    expect(ok.calls).toHaveLength(3);
    const down = geminiFetch(() => ({}), [500, 500, 500]);
    expect(await decide({ backend: 'gemini', dataClass: 'public', state: 'x', questions: q, env, fetchImpl: down.fn })).toBeNull();
    expect(down.calls).toHaveLength(3);
    const bad = geminiFetch(() => ({}), [400]);
    expect(await decide({ backend: 'gemini', dataClass: 'public', state: 'x', questions: q, env, fetchImpl: bad.fn })).toBeNull();
    expect(bad.calls).toHaveLength(1);
  });

  it('folds a non-Gemini noul criteria into the instructions and keeps Gemini-shaped ones', () => {
    const out = toGeminiQuestions({
      a: { type: 'noul', instructions: 'Is it signed?', criteria: 'Signed means a visible signature.' },
      b: { type: 'noul', instructions: 'Is it signed?', criteria: { true_description: 'signed', false_description: 'not' } },
    });
    expect(out.a).toEqual({ type: 'noul', instructions: 'Is it signed?\nSigned means a visible signature.' });
    expect(out.b.criteria).toEqual({ true_description: 'signed', false_description: 'not' });
  });

  it('drops answers it cannot read instead of guessing', () => {
    const q = { a: noul('a'), b: choice('b', { x: '', y: '' }), c: score('c', ['lo', 'hi']) };
    expect(geminiToJevAnswers(q, { a: { noul: 'n/a' }, b: {}, c: { score: 'n/a' } })).toEqual({});
    expect(geminiToJevAnswers(q, { c: { score: 1, confidence: 0.6 } }).c.score).toBe(1);
  });
});

describe('gemini backend, unreadable and slow answers', () => {
  const env = { GEMINI_API_KEY: 'g', GEMINI_PUBLIC_OK: '1' };
  const reply = (answers) => async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ answers, usage: { total_input_tokens: 10 } }) });
  const levels = ['none', 'low', 'some', 'high'];

  it('falls back (null) when any asked question comes back unreadable', async () => {
    const q = { relevance: score('How relevant?', levels), hype: noul('Hype?') };
    const nullNoul = reply({ relevance: { score: 2, probabilities: { 0: 0, 1: 0, 2: 1, 3: 0 } }, hype: { noul: null } });
    expect(await decide({ backend: 'gemini', dataClass: 'public', state: 'x', questions: q, env, fetchImpl: nullNoul })).toBeNull();
    const nullScore = reply({ relevance: { score: null, probabilities: {} }, hype: { noul: 0.1 } });
    expect(await decide({ backend: 'gemini', dataClass: 'public', state: 'x', questions: q, env, fetchImpl: nullScore })).toBeNull();
    const missing = reply({ hype: { noul: 0.1 } });
    expect(await decide({ backend: 'gemini', dataClass: 'public', state: 'x', questions: q, env, fetchImpl: missing })).toBeNull();
  });

  it('normalizes score probabilities and reads levels keyed by their text', () => {
    const q = { r: score('r', levels) };
    expect(geminiToJevAnswers(q, { r: { score: 3, probabilities: { 0: 0.05, 1: 0.1, 2: 0.3, 3: 0.45 } } }).r.score).toBeCloseTo((0.1 + 0.6 + 1.35) / 0.9);
    expect(geminiToJevAnswers(q, { r: { score: 'high', probabilities: { none: 0.1, low: 0.1, some: 0.2, high: 0.6 } } }).r.score).toBeCloseTo(2.3);
    expect(geminiToJevAnswers(q, { r: { score: 'some' } }).r.score).toBe(2);
    expect(geminiToJevAnswers(q, { r: { score: '' } })).toEqual({});
  });

  it('gives a score-only answer no probabilities, so it counts for agreement but not Brier or bands', async () => {
    const q = { r: score('r', levels) };
    const a = geminiToJevAnswers(q, { r: { score: 2 } });
    expect(a.r).toMatchObject({ score: 2, probabilities: null });
    const lane = await loadLane('danny-relevance');
    const answers = { relevance: a.r, hype_or_promo: { noul: 0 }, security_or_breaking: { noul: 0 } };
    expect(lane.verdict(answers, {})).toBe('keep');
    expect(lane.labelProbabilities(answers)).toBeNull();
    expect(rowConfidence(lane, answers, {}, 'keep')).toBeNull();
  });

  it('waits for Retry-After in seconds or as a date, else backs off', () => {
    const res = (h) => new Response(null, { status: 429, headers: h == null ? {} : { 'retry-after': h } });
    expect(retryWait(res(null), 0)).toBe(250);
    expect(retryWait(res(null), 1)).toBe(500);
    expect(retryWait(res(''), 0)).toBe(250);
    expect(retryWait(res('2'), 0)).toBe(2000);
    expect(retryWait(res('60'), 0)).toBe(5000);
    const now = Date.parse('Wed, 16 Dec 2026 13:00:00 GMT');
    expect(retryWait(res('Wed, 16 Dec 2026 13:00:03 GMT'), 0, now)).toBe(3000);
    expect(retryWait(res('Wed, 16 Dec 2026 12:59:00 GMT'), 0, now)).toBe(0);
    expect(retryWait(res('soon'), 1)).toBe(500);
    expect(retryWait(null, 0)).toBe(250);
  });

  it('drops a choice that is not one of the options', () => {
    expect(geminiToJevAnswers({ k: choice('k', { a: '', b: '' }) }, { k: { choice: 'z', confidence: 0.9 } })).toEqual({});
  });

  it('aborts a stalled body, retries with a wait, and falls back after three tries', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const stalled = async (url, init) => {
        calls++;
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: () =>
            new Promise((_, reject) =>
              init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))),
            ),
        };
      };
      const pending = decide({ backend: 'gemini', dataClass: 'public', state: 'x', questions: { h: noul('h') }, env, fetchImpl: stalled, timeoutMs: 100 });
      await vi.advanceTimersByTimeAsync(30000);
      expect(await pending).toBeNull();
      expect(calls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('replay confidence bands', () => {
  const row = (label, predicted, confidence, critical = false) => ({ label, predicted, confidence, critical });

  it('reads a row confidence from the lane, else from its label probabilities', () => {
    expect(rowConfidence({ labelProbabilities: () => ({ keep: 0.7, drop: 0.3 }) }, {}, {}, 'keep')).toBe(0.7);
    expect(rowConfidence({ confidence: () => 0.42, labelProbabilities: () => ({ keep: 0.7 }) }, {}, {}, 'keep')).toBe(0.42);
    expect(rowConfidence({}, {}, {}, 'keep')).toBeNull();
  });

  it('builds a reliability table and the expected calibration error', () => {
    const rows = [row('k', 'k', 0.95), row('k', 'd', 0.97), row('k', 'k', 0.55), row('d', 'd', 0.52), row('k', null, null)];
    const c = calibrationBands(rows);
    expect(c.rows).toBe(4);
    const top = c.bands.find((b) => b.lo === 0.95);
    expect(top.n).toBe(2);
    expect(top.accuracy).toBe(0.5);
    expect(top.gap).toBeCloseTo(0.5 - 0.96);
    const low = c.bands.find((b) => b.lo === 0.5);
    expect(low.accuracy).toBe(1);
    // ECE = 2/4 * |0.5 - 0.96| + 2/4 * |1 - 0.535|
    expect(c.ece).toBeCloseTo(0.5 * 0.46 + 0.5 * 0.465);
    expect(calibrationBands([row('k', 'k', null)])).toBeNull();
  });

  it('puts a confidence of exactly 1 in the top band', () => {
    const c = calibrationBands([row('k', 'k', 1)]);
    expect(c.bands.at(-1).n).toBe(1);
  });

  it('finds the largest confident set that holds the bar, counting every row in the base', () => {
    const rows = [row('k', 'k', 0.99), row('k', 'k', 0.9), row('d', 'd', 0.8), row('k', 'd', 0.7, true), row('k', 'k', 0.6), row('k', null, null)];
    const c = coverageAtBar(rows, { minAgreement: 0.95, maxCriticalMisses: 0 });
    expect(c.covered).toBe(3);
    expect(c.threshold).toBe(0.8);
    expect(c.coverage).toBeCloseTo(3 / 6);
    // A looser bar lets the miss in, but the critical-miss limit still stops it.
    expect(coverageAtBar(rows, { minAgreement: 0.75, maxCriticalMisses: 0 }).covered).toBe(3);
    expect(coverageAtBar(rows, { minAgreement: 0.75, maxCriticalMisses: 1 }).covered).toBe(5);
  });

  it('takes rows with the same confidence in or out together', () => {
    const rows = [row('k', 'k', 0.9), row('k', 'd', 0.9), row('k', 'k', 0.9)];
    expect(coverageAtBar(rows, { minAgreement: 0.95 }).covered).toBe(0);
  });

  it('leaves rows either backend left unanswered out of McNemar', () => {
    const a = [row('k', 'k'), row('k', 'k'), row('k', 'k')];
    const b = [row('k', null), row('k', null), row('k', 'd')];
    expect(mcnemar(a, b)).toMatchObject({ onlyA: 1, onlyB: 0, skipped: 2 });
  });

  it('rounds relevance like the live verdict before telling a moved verdict apart', async () => {
    const lane = await loadLane('danny-relevance');
    const probs = { 0: 0.05, 1: 0.05, 2: 0.6, 3: 0.3 };
    const near = { relevance: { score: 1.996, probabilities: probs }, hype_or_promo: { noul: 0 }, security_or_breaking: { noul: 0 } };
    expect(lane.verdict(near, {})).toBe('keep');
    expect(rowConfidence(lane, near, {}, 'keep')).toBeCloseTo(0.9);
    const hyped = { ...near, hype_or_promo: { noul: 0.9 } };
    expect(lane.verdict(hyped, {})).toBe('maybe');
    expect(rowConfidence(lane, hyped, {}, 'maybe')).toBeNull();
  });

  it('gives danny-relevance no confidence on a row the hype or security answer moved', async () => {
    const lane = await loadLane('danny-relevance');
    const probs = { 0: 0.02, 1: 0.03, 2: 0.15, 3: 0.8 };
    const plain = { relevance: { score: 2.7, probabilities: probs }, hype_or_promo: { noul: 0 }, security_or_breaking: { noul: 0 } };
    expect(rowConfidence(lane, plain, {}, lane.verdict(plain, {}))).toBeCloseTo(0.95);
    const hyped = { ...plain, hype_or_promo: { noul: 0.9 } };
    expect(lane.verdict(hyped, {})).toBe('maybe');
    expect(rowConfidence(lane, hyped, {}, 'maybe')).toBeNull();
    const c = calibrationBands([{ label: 'maybe', predicted: 'maybe', confidence: null }, { label: 'keep', predicted: 'keep', confidence: 0.95 }]);
    expect(c).toMatchObject({ rows: 1, withoutConfidence: 1 });
  });

  it('runs an exact McNemar test on paired rows', () => {
    const a = [row('k', 'k'), row('k', 'k'), row('k', 'k'), row('k', 'k'), row('k', 'd')];
    const b = [row('k', 'd'), row('k', 'd'), row('k', 'd'), row('k', 'd'), row('k', 'd')];
    const m = mcnemar(a, b);
    expect(m).toMatchObject({ onlyA: 4, onlyB: 0 });
    expect(m.p).toBeCloseTo(0.125);
    expect(mcnemar(a, a).p).toBe(1);
  });

  it('prints the bands, the coverage line and the pairs from a real replay', async () => {
    const lane = await loadLane('danny-relevance');
    const rows = [
      { text: 'a', label: 'keep' },
      { text: 'b', label: 'drop' },
    ];
    const rel = { a: 2.5, b: 0.2 };
    const { fn } = stubFetch((body) => dannyAnswers(rel[body.state.news_item]));
    const jev = await scoreBackend({ lane, backend: 'jev', rows, env: { TYPESAFE_API_KEY: 'k' }, fetchImpl: fn });
    const anthropic = fakeAnthropic(() => ({
      relevance: { pick: '3', probabilities: { 0: 0, 1: 0, 2: 0.1, 3: 0.9 } },
      hype_or_promo: { p_yes: 0 },
      security_or_breaking: { p_yes: 0 },
    }));
    const haiku = await scoreBackend({ lane, backend: 'haiku', rows, env: {}, anthropic });
    expect(jev.calibration.rows).toBe(2);
    expect(jev.coverage).toMatchObject({ rows: 2 });
    const text = formatCalibration(lane, [jev, haiku, { backend: 'gemini', skipped: 'GEMINI_API_KEY is not set' }]);
    expect(text).toMatch(/jev:\n  ECE [\d.]+ over 2 rows/);
    expect(text).toMatch(/haiku:/);
    expect(text).not.toMatch(/gemini:/);
    expect(text).toMatch(/Coverage at the bar: /);
    expect(formatPaired([jev, haiku])).toMatch(/\| jev \| haiku \| \d+ \| \d+ \| [\d.]+ \|/);
    expect(formatPaired([jev])).toBe('');
  });
});
