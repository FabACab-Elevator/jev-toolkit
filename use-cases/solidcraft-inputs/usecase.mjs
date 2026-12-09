/**
 * SolidCraft CAD — turn survey / quote text into typed engine inputs (job.json "inputs" shape).  v2 (2026-10-17)
 *
 * Pattern (TypeSafe extraction cookbook): code finds numeric candidates, Jev SELECTS one per field;
 * Jev picks categorical values. Low-confidence fields come back null + needs_human — never guessed.
 *
 * v2 changes (after Green Hills Court shadow run):
 *  - Candidates are RANKED, not first-30: numbers with a unit (" ” lbs) or within 2 lines of a dimension label
 *    (A1/A2/B1/B2/C1/C2, WALL A, height, width, depth, drop, capacity, hatch…) score highest.
 *  - Noise numbers are dropped before ranking: phone numbers, URLs/emails, street addresses + ZIPs, PO numbers,
 *    dollar amounts, dates/times, page markers, finish product-code suffixes (10734-60), "circle one" option rows.
 *  - Context shows the line above and below, because the FabACab survey writes the value ABOVE its label.
 *  - Finish list loads qc_gen/catalog/finishes.json (now includes wilsonart_limber_maple); T-frame has its own
 *    aluminium list ("#4" on a T-frame = brushed aluminium).
 *  - New input field `survey_marks` (circled/highlighted options from the raster reader), as JSON
 *    {"text": "...", "survey_marks": {...}} or a "=== SURVEY MARKS ===" JSON block in the text.
 *    Exact mappings run in code (floor plan 1-3 = FO, 4-6 = FR; construction; drop); Jev sees them as context too.
 *  - Escape hatch: typed offsets (from side wall / from back wall) are selected as numbers; the quadrant is computed in code.
 */
import fs from 'node:fs';
import { choice, noul, pYes, picked, confidenceOf, r2, clip } from '../../lib/helpers.mjs';

// 2026-10-24 shadow tuning: fieldConf 0.7 -> 0.6 (19/19 needs_human at 0.7). Replay at 0.6 is still 19/19: A/B/H sit
// at 0.3-0.6 on 30-50k-char inputs, so the fix is input/candidate quality, not this threshold. Dimensions are NOT relaxed further.
export const T = { fieldConf: 0.6, flag: 0.5, maxCandidates: 24 };

const MODELS = ['nassau', 'st_john', 'trinidad', 'willemstad', 'bridgetown', 'la_vega', 'cypress', 'havana', 'santo_domingo', 'santiago', 'santa_cruz', 'cooperstown', 'georgetown', 'kingston', 'andros'];
const CEILINGS = { anegada: 'Anegada T-frame ceiling (SoloBeam downlights, steel drop-ins)', sagesse: 'Sagesse T-frame ceiling (translucent acrylic drop-ins)', curtain_bluff: 'Curtain Bluff T-frame ceiling (translucent acrylic)', manzanilla: 'Manzanilla island ceiling (individual stainless tiles)', chastanet: 'Chastanet island ceiling (one full stainless sheet)' };
/** Survey floor plans (SolidCraft intake_core/survey.py FLOOR_PLAN). */
const FLOOR_PLAN_OPENING = { 1: 'FO', 2: 'FO', 3: 'FO', 4: 'FR', 5: 'FR', 6: 'FR' };

const CATALOG = '/workspace/solidcraft/qc_gen/catalog/finishes.json';
const BUILTIN_FINISHES = {
  wilsonart_asian_night: 'Wilsonart Asian Night 7949 laminate',
  wilsonart_limber_maple: 'Wilsonart Limber Maple 10734 laminate (10734-60)',
  s4: '#4 brushed stainless steel',
  rigidized_5wl: 'Rigidized 5WL textured stainless',
  rimex_5sm: 'Rimex 5SM textured stainless',
  brushed_alum: 'Brushed aluminum, clear lacquer',
  formica_woolen_cloth: 'Formica Woolen Cloth 8682-58 laminate',
};
function loadFinishes() {
  const out = { ...BUILTIN_FINISHES };
  try {
    const cat = JSON.parse(fs.readFileSync(CATALOG, 'utf8')).finishes || {};
    for (const [k, v] of Object.entries(cat)) {
      const name = [v.manufacturer && v.manufacturer !== '-' ? v.manufacturer : '', v.product, v.type].filter(Boolean).join(' ');
      out[k] = v.bom && !name.includes(v.bom) ? `${name} (${v.bom})` : name;
    }
  } catch { /* builtin list */ }
  return out;
}
const TAIL = {
  other_not_in_catalog: 'A finish is named but it is none of the catalog finishes above.',
  not_stated: 'No finish is given for this zone.',
};
const TFRAME = {
  brushed_alum: 'Brushed / #4 / satin aluminum (T-frames are aluminum, so "#4 finish" on a ceiling frame means brushed aluminum).',
  black_alum: 'Black (powder-coat or anodized) aluminum.',
  other: 'Another named frame finish (e.g. polished, gold, custom paint).',
  not_stated: 'No ceiling-frame finish given.',
};

// ---- numeric candidates -------------------------------------------------------------------------
const LABEL_RE = /\b(?:[ABC][12]\b|wall\s*[abc]\b|height|width|wide|depth|deep|drop|gap|capacity|lbs?\b|clear|ceiling|hatch|from\s+(?:side|back)\s+wall|dims?|dimensions?|inside)/i;
const NOISE_LINE_RE = /\b(?:phone|fax|po\s*#|p\.?o\.?\s*(?:number|#|dollar)|dollar|amount|submission time|zip|suite|street|pike|ave(?:nue)?|road|rd\.|blvd|lead time)\b|https?:\/\/|@|\bof\s+\d+\s*--|^\s*--/i;
const NOISE_SPAN_RES = [
  /\b\d{1,5}\s+(?:[A-Z][a-z]+\s+){1,3}(?:Pike|Street|St|Ave|Avenue|Road|Rd|Blvd|Dr|Drive|Lane|Ln|Way|Pkwy)\b/g, // street addresses
  /\b\d{5,}\b/g, // job numbers, PO numbers, ZIPs, long ids
  /\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/g, // phone
  /https?:\/\/\S+/g, /\S+@\S+/g, // urls, emails
  /\$\s?[\d,]+(?:\.\d+)?|\b\d{1,3}(?:,\d{3})+(?:\.\d{2})?\b/g, // money / thousands-separated amounts
  /\b[A-Za-z][\w ]*?-\d{3,6}(?:-\d{1,3})?\b/g, // finish / product codes like Maple-10734-60
  /\b\d{1,2}:\d{2}\s*(?:am|pm)?/gi, /\b(?:19|20)\d{2}\b/g, // times, years
  /\b\d{1,2}-\d{1,2}\s*weeks?\b/gi, // lead time ranges
  /\b[A-Za-z]+\d+[A-Za-z\d]*\b/g, // label tokens like A1, B2, C2, R7, SUITE A1
  /\(\d+\)/g, // (1) (2) references to a figure
  /\b\d+[a-z]?\.(?=\s+[A-Z(])/g, // numbered headings "5. Escape Hatch", "4a. Existing"
  /\d+\s*\/\s*\d+|[½¼¾⅛⅜⅝⅞]/g, // fractions (3/8" x 2" bar sizes, ½" board)
  /\b\d+\s*x\s*\d+(?:\.\d+)?\s*["”]?/gi, // "x 2"" bar / size pairs
];

const MEASURE_RE = /\b(?:in|inches|lbs?|pounds)\b|["”″'′]/i;
const FEET_MIXED_RE = /\b(\d{1,2})\s*['′]\s*-?\s*(\d{1,2})\s+(\d{1,2})\s*\/\s*(\d{1,2})(?:\s*(?:"|”|″|in\b|inches))?/g;
const SMALL_FIELD_RE = /\b(?:drop|gap|hatch)\b|from\s+(?:side|back)\s+wall/i;
const PART_SIZE_RE = /\b(?:handrail|rail|bar|board|tube|dia(?:meter)?|thick(?:ness)?|gauge|ga)\b/i;
const MIXED_FRACTION_RE = /\b(\d{1,3})\s+(\d{1,2})\s*\/\s*(\d{1,2})(?:\s*(?:"|”|in\b|inches))?/g;
const GROUPED_LBS_RE = /\b(\d{1,2},\d{3})\s*(?:lbs?\b|#|pounds\b)/gi;

function findCandidates(text) {
  const lines = text.split('\n');
  const found = [];
  const numRe = /(\d{1,3})\s*'\s*-?\s*(\d{1,2}(?:\.\d+)?)?\s*(?:"|”|“|in\b)?|(\d{1,4}(?:\.\d+)?)\s*("|”|“|in\b|inches|lbs?\b|#)?/g;
  lines.forEach((line, li) => {
    if (NOISE_LINE_RE.test(line) && !LABEL_RE.test(line.replace(NOISE_LINE_RE, ''))) return;
    // Measurements the noise masks would erase: mixed fractions ("80 1/2 in") and grouped
    // capacities ("2,500 lbs"). Only in measurement context; read before masking, then blanked.
    const exact = [];
    let masked = line;
    if (LABEL_RE.test(line) || MEASURE_RE.test(line)) {
      // Feet and mixed inches first ("6' 10 1/2\""), as one number, so the inch part isn't read alone.
      masked = masked.replace(FEET_MIXED_RE, (s, ft, inch, num, den) => {
        if (Number(den) > 0 && Number(num) < Number(den)) exact.push({ val: Number(ft) * 12 + Number(inch) + Number(num) / Number(den), s: s.trim() });
        return ' '.repeat(s.length);
      });
      // Cab dimensions run 10 in and up. A smaller mixed fraction counts only for a drop, gap or hatch
      // offset named on its line or the survey label just above or below it, and never on a part-size line.
      const smallOk = SMALL_FIELD_RE.test([lines[li - 1] || '', line, lines[li + 1] || ''].join('\n')) && !PART_SIZE_RE.test(line);
      masked = masked.replace(MIXED_FRACTION_RE, (s, whole, num, den) => {
        const big = Number(whole) >= 10 || smallOk;
        if (big && Number(den) > 0 && Number(num) < Number(den)) exact.push({ val: Number(whole) + Number(num) / Number(den), s: s.trim() });
        return ' '.repeat(s.length);
      });
      masked = masked.replace(GROUPED_LBS_RE, (s, n) => {
        exact.push({ val: Number(n.replace(/,/g, '')), s: s.trim() });
        return ' '.repeat(s.length);
      });
    }
    for (const re of NOISE_SPAN_RES) masked = masked.replace(re, (s) => ' '.repeat(s.length));
    // "circle one" option rows: only small integers / option words, no unit, e.g. "1 2 3 4 5 6 7 8 9 10"
    const nums = masked.match(/\d+(?:\.\d+)?/g) || [];
    const optionRow = nums.length >= 4 && nums.every((n) => Number.isInteger(Number(n)) && Number(n) <= 12);
    const lonely = nums.length + exact.length === 1; // the only number on its line (survey fill-in style)
    const add = (val, s, unit) => {
      const near = [line, lines[li - 1] || '', lines[li + 1] || '', lines[li - 2] || '', lines[li + 2] || ''];
      const sameLineLabel = LABEL_RE.test(line);
      const nearLabel = near.slice(1).some((l) => LABEL_RE.test(l));
      let score = 0;
      if (unit) score += 3;
      if (sameLineLabel) score += 3;
      if (nearLabel) score += 2;
      if (lonely) score += 1;
      if (lonely && LABEL_RE.test(lines[li + 1] || '')) score += 3; // survey style: value on the line above its label
      else if (lonely && LABEL_RE.test(lines[li - 1] || '')) score += 2; // value just below its label
      if (!Number.isInteger(val)) score += 1;
      if (optionRow) score -= 4;
      const squash = (l) => l.replace(/\s+/g, ' ').trim().slice(0, 70);
      const ctx = [lines[li - 1] && `above: "${squash(lines[li - 1])}"`, `line: "${squash(line)}"`, lines[li + 1] && `below: "${squash(lines[li + 1])}"`].filter(Boolean).join(' | ');
      found.push({ value: val, raw: s, score, li, ctx });
    };
    for (const e of exact) add(e.val, e.s, true);
    let m;
    numRe.lastIndex = 0;
    while ((m = numRe.exec(masked))) {
      const s = m[0].trim();
      if (!s) { numRe.lastIndex++; continue; }
      let val; let unit = false;
      if (m[1] !== undefined && /'/.test(s)) { val = Number(m[1]) * 12 + Number(m[2] || 0); unit = true; } else { val = Number(m[3]); unit = Boolean(m[4]); }
      if (val < 5 && Number.isInteger(val) && !unit && !/\b(?:drop|gap)\b/i.test(line)) continue; // diagram labels / item numbers / counts
      if (!Number.isFinite(val) || val <= 0 || /^\d{5,}$/.test(String(m[3] ?? ''))) continue;
      add(val, s, unit);
    }
  });
  found.sort((a, b) => b.score - a.score || a.li - b.li);
  const top = found.slice(0, T.maxCandidates).sort((a, b) => a.li - b.li);
  return top.map((c, i) => ({ ...c, key: `n${i + 1}` }));
}

function parseMarks(input, text) {
  if (input.survey_marks && typeof input.survey_marks === 'object') return input.survey_marks;
  const m = text.match(/===\s*SURVEY MARKS[^\n]*===\s*\n\s*(\{[^\n]*\})/i);
  if (m) { try { return JSON.parse(m[1]); } catch { /* ignore */ } }
  return null;
}

const NUMERIC = {
  A: 'inside length of the A wall (left side wall seen from the door; it runs front to back, so it equals the cab DEPTH). On the FabACab survey this is A2 (A wall depth).',
  B: 'inside length of the B wall (back wall; it runs side to side, so it equals the cab WIDTH). On the FabACab survey this is B2 (B wall width).',
  C: 'inside length of the C wall (right side wall seen from the door; front to back, so the cab DEPTH on that side). On the FabACab survey this is C2 (C wall depth).',
  H: 'inside cab height, floor to canopy / shell ceiling. On the FabACab survey this is the wall HEIGHT written above A1, B1 and C1 (usually the same number on all three walls, next to "WALL A", "WALL B", "WALL C").',
  drop: 'ceiling drop (how far the new ceiling hangs below the canopy).',
  capacity: 'elevator rated capacity in pounds (for example 1500, 2500 or 3500).',
  hatch_side: 'escape hatch offset FROM THE SIDE WALL (survey "From Side Wall (1)").',
  hatch_back: 'escape hatch offset FROM THE BACK WALL (survey "From Back Wall (2)").',
};

export default {
  id: 'solidcraft-inputs',
  bot: 'SolidCraft CAD',
  description: 'Survey/quote text (+ optional survey_marks) -> typed engine inputs {model, opening, A,B,C,H, drop, capacity, ceiling, finishes, hatch, flags}',
  prepare(input) {
    const text = clip(input.text, 30000);
    const marks = parseMarks(input, text);
    const cands = findCandidates(text);
    const numCrit = Object.fromEntries(cands.map((c) => [c.key, `${c.raw} — ${c.ctx}`]));
    numCrit.none = 'Not stated in the text, or none of these numbers.';
    const finishes = { ...loadFinishes(), ...TAIL };
    const state = {
      survey_or_quote: text,
      survey_circled_options: marks ?? '(none supplied)',
      context: 'FabACab elevator cab interior. Walls: A = left side, B = back, C = right side, front = door wall. On the FabACab Cab Field Survey the handwritten value sits on the line ABOVE its label (e.g. "41.75" above "A2: ____"). `survey_circled_options` lists options circled on the paper survey (floor_plan 1-3 = front opening, 4-6 = front and rear).',
    };
    const questions = {};
    for (const [k, desc] of Object.entries(NUMERIC)) questions[`num_${k}`] = choice(`Which candidate number is the ${desc} Each option shows the number with the lines above and below it.`, numCrit);
    questions.model = choice('Which FabACab wall-panel cab model is specified?', { ...Object.fromEntries(MODELS.map((m) => [m, `The ${m.replace(/_/g, ' ')} model.`])), freeform_or_other: 'A custom/freeform design or a model not in this list.', not_stated: 'No cab model is named.' });
    questions.opening = choice('Is the cab front-opening only or front-and-rear opening? Use `survey_circled_options.floor_plan` if present.', { FO: 'Front opening only (one door).', FR: 'Front and rear openings (two doors / pass-through).', not_stated: 'Not stated.' });
    questions.ceiling = choice('Which ceiling family is specified?', { ...CEILINGS, other: 'Another ceiling, existing ceiling to remain, or no new ceiling.', not_stated: 'Not stated.' });
    questions.finish_upper = choice('Which finish is specified for the UPPER wall panels? (On a single-zone vertical model, the one laminate/panel finish counts as upper.)', finishes);
    questions.finish_lower = choice('Which finish is specified for the LOWER wall panels (below the handrail)? If the panels have a single finish with no separate lower zone, choose that same panel finish.', finishes);
    questions.finish_tframe = choice('Which finish is specified for the ceiling T-frame / ceiling frame?', TFRAME);
    questions.hatch_location = choice('Where is the escape hatch in the shell ceiling? (Coarse location, used only when no typed offsets are given.)', { front: 'Toward the front / door side.', rear: 'Toward the back (B wall).', center: 'Centered.', left_A: 'Toward the A (left) wall.', right_C: 'Toward the C (right) wall.', rear_left_A: 'Back corner on the A (left) side.', rear_right_C: 'Back corner on the C (right) side.', no_hatch: 'The text says there is no escape hatch.', not_stated: 'Not stated.' });
    questions.skeleton = noul('The cab is a skeleton cab / skeleton shell (open framework shell rather than a solid steel shell). Use `survey_circled_options.construction` if present.');
    questions.emergency_lighting = noul('Emergency lighting / an emergency light kit is required.');
    questions.emergency_excluded = noul('The text explicitly says there is NO emergency lighting (or emergency backup lighting needed: No).');
    questions.handrail = noul('A handrail is included in the scope.');
    return { state, questions, ctx: { cands, marks } };
  },
  decide(a, { cands, marks }) {
    if (!a) return { verdict: 'needs_human', inputs: null, needs_human: ['jev unavailable'] };
    const v = {}; const confidence = {}; const source = {}; const needs = [];
    const pick = (key) => [picked(a, key), r2(confidenceOf(a, key))];
    for (const k of Object.keys(NUMERIC)) {
      // Candidates with the same VALUE (e.g. 89.25 written for A1, B1 and C1) pool their probability.
      const probs = a[`num_${k}`]?.probabilities ?? {};
      const byVal = new Map();
      for (const c of cands) byVal.set(c.value, (byVal.get(c.value) ?? 0) + (probs[c.key] ?? 0));
      const pNone = probs.none ?? 0;
      let best = null; let bestP = -1;
      for (const [val, pv] of byVal) if (pv > bestP) { best = val; bestP = pv; }
      const c = r2(Math.max(bestP, pNone));
      confidence[k] = c;
      if (pNone >= bestP) { v[k] = null; if (pNone < T.fieldConf) needs.push(k); continue; }
      if (bestP < T.fieldConf) { v[k] = null; needs.push(k); continue; }
      const raws = cands.filter((x) => x.value === best).map((x) => x.raw);
      v[k] = best; source[k] = `jev:${raws[0]}${raws.length > 1 ? ` (x${raws.length})` : ''}`;
    }
    for (const k of ['model', 'opening', 'ceiling', 'finish_upper', 'finish_lower', 'finish_tframe']) {
      const [p, c] = pick(k);
      confidence[k] = c;
      if (c < T.fieldConf) { v[k] = null; needs.push(k); } else { v[k] = ['not_stated'].includes(p) ? null : p; source[k] = 'jev'; }
    }
    for (const k of ['skeleton', 'emergency_lighting', 'handrail']) {
      const p = r2(pYes(a, k));
      confidence[k] = p;
      v[k] = p === null ? null : p >= T.flag;
      if (p !== null && p > 0.3 && p < 0.7) needs.push(k);
    }
    const clear = (k) => { const i = needs.indexOf(k); if (i > -1) needs.splice(i, 1); };
    if (r2(pYes(a, 'emergency_excluded')) >= 0.7) { v.emergency_lighting = false; clear('emergency_lighting'); }

    // Exact rules from circled survey options (code wins when exactly one option is circled).
    const conflicts = [];
    const one = (arr) => (Array.isArray(arr) && arr.length === 1 ? String(arr[0]).toLowerCase() : null);
    if (marks) {
      const fp = one(marks.floor_plan);
      if (fp && FLOOR_PLAN_OPENING[fp]) {
        if (v.opening && v.opening !== FLOOR_PLAN_OPENING[fp]) conflicts.push(`opening: jev ${v.opening} vs survey floor plan ${fp}`);
        v.opening = FLOOR_PLAN_OPENING[fp]; source.opening = `survey_marks:floor_plan ${fp}`; clear('opening');
      }
      const con = one(marks.construction);
      if (con) {
        const sk = /skeleton|frame/.test(con);
        if (v.skeleton !== null && v.skeleton !== sk) conflicts.push(`skeleton: jev ${v.skeleton} vs survey construction ${con}`);
        v.skeleton = sk; source.skeleton = `survey_marks:construction ${con}`; clear('skeleton');
      }
      const dr = one(marks.drop);
      if (dr && Number.isFinite(Number(dr))) {
        // Code wins here too: the circled drop replaces Jev's, and the conflict is kept for the reviewer.
        if (v.drop !== null && v.drop !== Number(dr)) conflicts.push(`drop: jev ${v.drop} vs survey circled ${dr}`);
        v.drop = Number(dr); source.drop = `survey_marks:drop ${dr}`; clear('drop');
      }
    }
    // Hatch quadrant in code from offsets (x from A side wall along B width, y from back wall toward door).
    let hatch = null;
    if (v.hatch_side !== null || v.hatch_back !== null) {
      hatch = { from_side: v.hatch_side, from_back: v.hatch_back };
      if (v.hatch_side !== null && v.hatch_back !== null && v.B && (v.A || v.C)) {
        const depth = v.A || v.C;
        hatch.quadrant = `${v.hatch_back < depth / 2 ? 'rear' : 'front'}-${v.hatch_side < v.B / 2 ? 'left (A side)' : 'right (C side)'}`;
      }
      clear('hatch_side'); clear('hatch_back');
      if (hatch.from_side === null || hatch.from_back === null) needs.push('escape_hatch');
    } else {
      clear('hatch_side'); clear('hatch_back');
      const [hl, hc] = pick('hatch_location');
      confidence.hatch_location = hc;
      if (hc >= T.fieldConf && hl !== 'not_stated') { hatch = { location: hl }; source.escape_hatch = 'jev:coarse'; }
      else if (hc < T.fieldConf) needs.push('escape_hatch');
    }

    // The engine can't draw a cab without its width, a depth and its height, so "none" for any of
    // them is never complete, however sure Jev is that the text doesn't give it.
    for (const k of ['B', 'H']) if (v[k] === null && !needs.includes(k)) needs.push(k);
    if (v.A === null && v.C === null && !needs.includes('A')) needs.push('A');

    const shaped = {
      model: v.model, opening: v.opening, A: v.A, B: v.B, C: v.C, H: v.H, drop: v.drop,
      capacity: v.capacity === null ? null : String(v.capacity), construction: v.skeleton === null ? null : v.skeleton ? 'skeleton' : 'standard',
      ceiling: { family: v.ceiling, emergency: v.emergency_lighting },
      finishes: { upper: v.finish_upper, lower: v.finish_lower, tframe: v.finish_tframe },
      handrail: v.handrail, escape_hatch: hatch,
    };
    return { verdict: needs.length ? 'needs_human' : 'complete', inputs: shaped, needs_human: needs, conflicts, source, confidence, candidates_offered: cands.length };
  },
};
