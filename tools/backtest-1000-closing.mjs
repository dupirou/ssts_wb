// Offline only. Keep the actual race-time snapshot and production inference, varying
// only the 1000 m "previous round form" feature in a temporary copy of pinned source.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const repo = fileURLToPath(new URL('../', import.meta.url));
const { values: args } = parseArgs({ options: {
  history: { type: 'string', default: repo },
  'shanghai-history': { type: 'string' },
  'beijing-history': { type: 'string' },
  'raw-dir': { type: 'string' },
  'results-root': { type: 'string' },
  'no-fetch': { type: 'boolean' },
  output: { type: 'string' },
}});
const variants = ['total', 'last3', 'blend'];
// Exact Git revisions observed before the target rounds. Shanghai did not yet
// publish a forecast archive: these are the latest matching data commits before
// both scheduled and observed first starts, used only for candidate replays.
const pins = new Map([
  ['2026-11-28/main/women/1000/quarterfinal/-', '92784349b08ce4c905c356b802cee4392ed5c457'],
  ['2026-11-28/main/women/1000/semifinal/-', 'ed0f7eeccd5ea690f3e97a1d969e89636903c3b6'],
  ['2026-11-29/main/men/1000/quarterfinal/-', '2a355f3f481e57df84f49db1c239c5413e7702f5'],
  ['2026-11-29/main/men/1000/semifinal/-', 'f8580a0e3d424d73d4b20ba0d6a41efe011e6880'],
  ['2026-12-05/main/women/1000/quarterfinal/-', '5e585dd48fae15e559f247ed37889d13b24739bb'],
  ['2026-12-05/main/women/1000/semifinal/-', '285c57aa0035ab07e8ea2795a7a369bdcb1d4629'],
  ['2026-12-06/main/men/1000/quarterfinal/-', 'a60898549a1769ed46200a512bf4e5064192cdd6'],
  ['2026-12-06/main/men/1000/semifinal/-', '2d2b664ecdf4c6b099455cc4d65f98c5bade0cc0'],
]);

const sampleRoot = await mkdtemp(join(tmpdir(), 'stss-closing-'));
const rawDir = resolve(args['raw-dir'] ?? join(sampleRoot, 'raw'));
await mkdir(rawDir, { recursive: true });
const git = (history, ...a) => execFileSync('git', ['-C', history, ...a], {
  encoding: 'utf8', maxBuffer: 80 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
});
const show = (history, sha, path) => JSON.parse(git(history, 'show', sha + ':' + path));
const local = async path => JSON.parse(await readFile(resolve(args['results-root'] ?? repo, path), 'utf8'));
const official = h => h.evidence === 'official_results' && h.result_status?.toLowerCase() === 'official';
const dns = p => String(p.result ?? '').toUpperCase() === 'DNS' || p.penalty?.code === 'DNS';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
function seconds(str) {
  const m = /^(?:(\d+):)?(\d+\.\d+)$/.exec(String(str ?? '').trim());
  return m ? Number(m[1] || 0) * 60 + Number(m[2]) : null;
}
function utcStart(heat, entries) {
  const r = entries.get(heat.round_key);
  if (!r?.utc_start || !r.local_start || !heat.source_start) return NaN;
  const t = Date.parse(heat.source_start), utc = Date.parse(r.utc_start);
  const wall = Date.parse(r.local_start.slice(0, 19) + 'Z');
  const corrected = t - (wall - utc);
  // ISU currently writes local venue wall times with a Z suffix for some rounds.
  return Math.abs(corrected - utc) < Math.abs(t - utc) ? corrected : t;
}
const field = (items, excluded) => items
  .filter(p => !dns(p) && !excluded.has(p.athlete_id))
  .map(p => [p.athlete_id, p.starting_position ?? null])
  .sort((a, b) => a[0].localeCompare(b[0]));
function sameRound(earlier, actual) {
  return actual.length > 0 && earlier.length === actual.length && earlier.every(h => {
    const final = actual.find(x => x.id === h.id);
    if (!final || h.evidence !== 'official_start_list') return false;
    const absent = new Set(final.participants.filter(dns).map(p => p.athlete_id));
    const before = field(h.participants, absent), after = field(final.participants, absent);
    return before.every(([, lane]) => Number.isInteger(lane) && lane > 0)
      && JSON.stringify(before) === JSON.stringify(after);
  });
}

function hitCredit(ranked, k) {
  if (k === 0) return 0;
  const cutoff = ranked[k - 1].p;
  const above = ranked.filter(r => r.p > cutoff);
  const tied = ranked.filter(r => r.p === cutoff);
  return above.reduce((s, r) => s + r.y, 0)
    + tied.reduce((s, r) => s + r.y, 0) * (k - above.length) / tied.length;
}
function tally(records) {
  return {
    predictions: records.reduce((x, r) => x + r.predictions, 0),
    heats: records.reduce((x, r) => x + r.heats, 0),
    slots: records.reduce((x, r) => x + r.slots, 0),
    ...Object.fromEntries(variants.map(m => [m, {
      brier: records.reduce((x, r) => x + r[m].squareLoss, 0) / (records.reduce((x, r) => x + r.predictions, 0) || 1),
      topK: records.reduce((x, r) => x + r[m].hits, 0),
    }])),
  };
}

const rawCache = new Map();
async function getRawRounds(station, h) {
  const url = new URL(h.source_url);
  const event = url.searchParams.get('type'), round = url.searchParams.get('round');
  if (!['www.isu-skating.com', 'isu-skating.com'].includes(url.hostname)
      || !/^\d+$/.test(event ?? '') || !/^\d+$/.test(round ?? '')) return null;
  const key = station + '_' + event + '_' + round;
  if (rawCache.has(key)) return rawCache.get(key);
  const file = join(rawDir, key + '.json');
  let bytes;
  try { bytes = await readFile(file); }
  catch (e) {
    if (e.code !== 'ENOENT') throw e;
    if (args['no-fetch']) throw new Error('Missing raw source: ' + file);
    bytes = execFileSync('curl', [
      '-fsS', '--retry', '1', '--max-time', '20', '--data',
      new URLSearchParams({ event_result_id: event, event_result_round_id: round, country_code: '' }).toString(),
      'https://front-api.isu.org/events/get-event-result-round-heats-stk-single',
    ], { maxBuffer: 8 * 1024 * 1024 });
    await writeFile(file, bytes);
  }
  const body = JSON.parse(bytes);
  if (body.status !== 200 || !Array.isArray(body.data) || body.data.some(row =>
    String(row.event_result_id) !== event || String(row.event_result_round_id) !== round
  )) throw new Error('Unexpected official source for ' + key);
  const prepared = {
    body: body.data, sha256: sha256(bytes), station, event, round,
  };
  rawCache.set(key, prepared);
  return prepared;
}

function last3(r) {
  if (!Array.isArray(r.lap) || r.lap.length !== 9) return null;
  const rows = [...r.lap].sort((a, b) => Number(a.LapNumber) - Number(b.LapNumber));
  const ts = rows.map(lap => seconds(lap.LapTime));
  const total = seconds(r.final_result);
  if (!(total > 0) || rows.some((lap, i) => Number(lap.LapNumber) !== i + 1 || !(ts[i] > 0))
    || Math.abs(ts.reduce((s, l) => s + l, 0) - total) >= 0.25) return null;
  return Math.round(ts.slice(-3).reduce((s, l) => s + l, 0) * 1000) / 1000;
}
async function enrich(station, snapshot, gender, cutoff, entries) {
  const seen = { withSplit: 0, validPriorTimes: 0, excludedByClock: 0 };
  const copy = structuredClone(snapshot);
  // The archive recorded results, not their splits. This joins retrospective splits by
  // exact heat/ISU ID/lane/clock; no raw response enters lineup or scoring inputs.
  for (const h of copy.items) {
    if (!official(h) || h.gender !== gender || h.distance_m !== 1000) continue;
    const eligible = h.participants.filter(p => seconds(p.result) && !p.penalty && !dns(p));
    if (!(utcStart(h, entries) < cutoff)) {
      seen.excludedByClock += eligible.length;
      continue;
    }
    seen.validPriorTimes += eligible.length;
    const source = await getRawRounds(station, h);
    const officialHeat = source?.body.find(x => 'isu-heat-' + x.event_result_round_heats_id === h.id);
    if (!officialHeat || officialHeat.result_status?.toLowerCase() !== 'official') continue;
    for (const p of eligible) {
      const matches = (officialHeat.event_result_round_heats_competitors ?? []).filter(a =>
        Number(p.official_skater_id) > 0 && String(a.skaters_id) === String(p.official_skater_id)
        && Number(a.starting_position) > 0 && Number(a.starting_position) === p.starting_position
        && a.started_for_nf_code === p.country && seconds(a.final_result) === seconds(p.result)
      );
      const closing = matches.length === 1 ? last3(matches[0]) : null;
      if (closing == null) continue;
      p.experiment_last_three_s = closing;
      seen.withSplit++;
    }
  }
  return { copy, seen };
}

function replaceOnce(source, before, after) {
  const at = source.indexOf(before);
  if (at < 0 || source.indexOf(before, at + before.length) >= 0) throw new Error('Unexpected pinned algorithm: ' + before);
  return source.slice(0, at) + after + source.slice(at + before.length);
}

const experimentalForm = `
function closingExperiment(heats) {
  const fields = new Map(), latest = new Map();
  for (const rows of heats) {
    for (const r of rows) {
      if (r.status !== 'OK' || !(r.time_s > 0) || !r.round_key) continue;
      let field = fields.get(r.round_key);
      if (!field) fields.set(r.round_key, (field = { total: [], closing: [] }));
      field.total.push(r.time_s);
      if (r.experiment_last_three_s > 0) field.closing.push(r.experiment_last_three_s);
      latest.set(r.athlete_id, { r, field });
    }
  }
  const result = new Map();
  for (const [id, { r, field }] of latest) {
    const total = relativeTime(r.time_s, field.total);
    if (r.experiment_last_three_s > 0 && field.closing.length >= 2) {
      const fraction = field.closing.length / field.total.length;
      const closing = relativeTime(r.experiment_last_three_s, field.closing);
      const weight = process.env.STSS_CLOSING_BAND === 'last3' ? 1 : 0.5 * fraction;
      result.set(id, (1 - weight) * total + weight * closing);
    } else result.set(id, total);
  }
  return result;
}
`;
const modelCache = new Map();
async function modelAt(history, sha) {
  if (modelCache.has(sha)) return modelCache.get(sha);
  const p = join(sampleRoot, sha);
  await mkdir(p);
  const tar = execFileSync('git', ['-C', history, 'archive', sha, 'src'], { maxBuffer: 16 * 1024 * 1024 });
  execFileSync('tar', ['-xf', '-', '-C', p], { input: tar });
  const privateFile = join(p, 'src/private-analysis.mjs'), formFile = join(p, 'src/prediction/advance-form.mjs');
  let code = await readFile(privateFile, 'utf8');
  // Shanghai's historical report took the date directly from the clock.
  if (code.includes('const today = new Date().toISOString().slice(0, 10);')) {
    code = replaceOnce(code, 'const today = new Date().toISOString().slice(0, 10);',
      'const today = process.env.STSS_CLOSING_DAY;');
  }
  code = replaceOnce(code, 'last_four_seconds: p.last_four_seconds ?? null,',
    'last_four_seconds: p.last_four_seconds ?? null,\n      experiment_last_three_s: p.experiment_last_three_s ?? null,');
  const form = replaceOnce(await readFile(formFile, 'utf8'),
    'export function previousRoundForm(heats, distance) {',
    "export function previousRoundForm(heats, distance) {\n  if (distance === 1000 && process.env.STSS_CLOSING_BAND !== 'total') return closingExperiment(heats);"
  ) + experimentalForm;
  await Promise.all([writeFile(privateFile, code), writeFile(formFile, form)]);
  const { report } = await import(pathToFileURL(privateFile));
  modelCache.set(sha, report);
  return report;
}
const asPublic = groups => groups.map(({ id, people }) => ({
  id,
  people: people.map(({ id, first, direct, totalAdvance, medals, expectedPlace, expectedFinalPlace }) => ({
    id, first, direct, totalAdvance, medals, expectedPlace, expectedFinalPlace,
  })),
}));
function sameData(a, b) {
  if (a === b) return true;
  if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object') return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && sameData(a[k], b[k]));
}

async function compareRound({ station, round, acts, entries, races, history }) {
  const roundKey = round.round_key, day = roundKey.slice(0, 10);
  const start = Math.min(...acts.map(h => utcStart(h, entries)));
  if (!Number.isFinite(start)) throw Error('Missing actual first heat start');
  const cutoff = Math.min(start, Date.parse(round.utc_start));
  const path = 'dist/data/competitions/' + station + '/rounds.json';
  const sha = pins.get(roundKey);
  if (!sha) throw Error('No pinned revision');
  const published = git(history, 'show', '-s', '--format=%cI', sha).trim();
  if (!(Date.parse(published) < cutoff)) throw Error('Published after the pre-race cutoff');
  const snapshot = show(history, sha, path);
  if (!sameRound(snapshot.items.filter(h => h.round_key === roundKey), acts)) {
    throw Error('Pinned pre-race snapshot does not match the official heat IDs, participants and lanes');
  }
  const archive = station === 'beijing' ? show(history, sha, 'data/forecast-archive/' + day + '.json')[roundKey] : null;
  if (station === 'beijing' && (archive?.mode !== 'pre_race' || !(Date.parse(archive.generatedAt) < cutoff))) {
    throw Error('No verified pre-race forecast archive');
  }
  const statePath = '/data/prediction_state.json';
  const state = show(history, sha, 'dist' + statePath);
  if (!state.through_timestamp_utc || !(Date.parse(state.through_timestamp_utc) < Date.parse(published))) {
    throw Error('Model state is not pre-race');
  }
  const report = await modelAt(history, sha);
  const resultsFile = '/data/competitions/' + station + '/rounds.json';
  const { copy, seen } = await enrich(station, snapshot, round.gender, Date.parse(published), entries);
  const assets = new Map([[statePath, state], [resultsFile, copy]]);
  const env = { ASSETS: { fetch: async u => {
    if (!assets.has(u.pathname)) {
      try { assets.set(u.pathname, show(history, sha, 'dist' + u.pathname)); }
      catch { return new Response(null, { status: 404 }); }
    }
    return Response.json(assets.get(u.pathname));
  } } };
  process.env.STSS_CLOSING_DAY = day;
  const scored = { station, round: roundKey, commit: sha, observed: published,
    cutoff: new Date(cutoff).toISOString(), firstHeatStart: new Date(start).toISOString(), priorSplits: seen,
    originalArchive: archive ? 'reproduced' : 'none; candidate replay', predictions: 0, heats: acts.length, slots: 0 };
  const clean = acts.map(heat => ({ ...heat, participants: heat.participants.filter(p => !dns(p)) }));
  const finalA = round.round === 'semifinal'
    ? races.find(h => official(h) && h.round === 'final' && h.group === 'A' && h.gender === round.gender && h.distance_m === 1000)
    : null;
  if (round.round === 'semifinal' && !finalA) throw Error('Missing official A final');
  const qualifications = new Set(['Q', 'q', 'ADV', 'QA', 'qA', 'ADVA']);
  const finalMembers = new Set(finalA?.participants.map(p => p.athlete_id) ?? []);
  const y = p => Number(finalA ? finalMembers.has(p.athlete_id) : qualifications.has(p.qualification));
  if (clean.some(h => h.participants.some(p => p.qualification === 'p'))) throw Error('Provisional qualifications');
  scored.predictions = clean.reduce((n, h) => n + h.participants.length, 0);
  scored.slots = clean.reduce((n, h) => n + h.participants.reduce((k, p) => k + y(p), 0), 0);

  for (const variant of variants) {
    process.env.STSS_CLOSING_BAND = variant;
    const output = await report(env, round.gender, 1000, roundKey, day);
    if (variant === 'total' && archive && !sameData(asPublic(output), archive.groups)) {
      throw Error('Pinned production baseline did not reproduce the archived probabilities');
    }
    let squareLoss = 0, hits = 0;
    for (const race of clean) {
      const g = output.find(h => h.id === race.id);
      // Missing or non-finite probabilities must never silently become zero.
      const field = race.participants.map(p => ({
        y: y(p), p: g?.people.find(q => q.id === p.athlete_id)?.totalAdvance,
      }));
      if (field.some(r => !Number.isFinite(r.p))) throw Error('Incomplete model output: ' + race.id);
      squareLoss += field.reduce((sum, r) => sum + (r.y - r.p) ** 2, 0);
      field.sort((a, b) => b.p - a.p);
      hits += hitCredit(field, field.reduce((sum, r) => sum + r.y, 0));
    }
    scored[variant] = { squareLoss, hits };
  }
  return scored;
}

const full = { caveat: 'Raw splits were retrieved after the event. Only instrumented on official results present in the pinned pre-race snapshot, and after verifying heat, lane, time, and ISU skater ID. Historical split availability itself not verified.', stages: 'Main 1000 m quarterfinal / semifinal; Q/q/ADV in quarterfinal, official A-final membership in semifinal.', stations: {}, rounds: [], excluded: [] };
try {
  for (const station of ['shanghai', 'beijing']) {
    const history = resolve(args[station + '-history'] ?? args.history);
    const schedule = await local('dist/data/' + station + '.json');
    const entries = new Map(schedule.entries.map(r => [r.round_key, r]));
    const races = (await local('dist/data/competitions/' + station + '/rounds.json')).items;
    const records = [];
    const targetRounds = [...pins.keys()].filter(k => k.startsWith(station === 'beijing' ? '2026-12-' : '2026-11-'));
    for (const k of targetRounds) {
      const round = entries.get(k);
      if (!round) {
        full.excluded.push({ station, round: k, reason: 'Missing scoring schedule entry' });
        continue;
      }
      const acts = races.filter(h => official(h) && h.round_key === round.round_key);
      try { records.push(await compareRound({ station, round, acts, entries, races, history })); }
      catch (e) { full.excluded.push({ station, round: round.round_key, reason: e.message }); }
    }
    full.stations[station] = tally(records);
    full.rounds.push(...records);
  }
  if (!full.rounds.length) throw Error('No scoreable rounds: ' + JSON.stringify(full.excluded));
  full.combined = tally(full.rounds);
  full.complete = full.rounds.length === pins.size;
  full.rawSources = [...rawCache.values()].map(({ body, ...source }) => source)
    .sort((a, b) => a.station.localeCompare(b.station) || Number(a.event) - Number(b.event) || Number(a.round) - Number(b.round));
  const text = JSON.stringify(full, null, 2) + '\n';
  if (args.output) await writeFile(resolve(args.output), text);
  else process.stdout.write(text);
  if (!full.complete) process.exitCode = 1;
} finally { await rm(sampleRoot, { recursive: true, force: true }); }
