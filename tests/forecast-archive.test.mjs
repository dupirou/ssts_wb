import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  appendForecastRevision, archiveForHeat, archiveRevisions, buildForecastLineups, forecastLineup,
  lineupFingerprint, sameForecastObservation,
} from '../src/forecast-archive.mjs';
import { createWorker } from '../src/worker.mjs';

const asset = path => readFile(new URL('../' + path, import.meta.url), 'utf8').then(JSON.parse);
const query = (round, hostname = 'forecast.fusu.uk', method = 'GET') =>
  new Request('https://' + hostname + '/api/forecast?' + new URLSearchParams({ round }), {method});
const env = { ASSETS: { fetch: () => assert.fail('Archive lookups should be bundled without extra requests') } };

async function stationWorker(id, day) {
  const [archive, {items}, {entries}] = await Promise.all([
    asset('data/forecast-archive/' + day + '.json'),
    asset('dist/data/competitions/' + id + '/rounds.json'),
    asset('dist/data/' + id + '.json'),
  ]);
  return { worker: createWorker({ archive, forecastLineups: buildForecastLineups(items, entries) }), archive };
}

test('Shanghai archive keeps clearly labeled post-race forecasts on the independent site', async () => {
  const round = '2026-11-29/main/men/1000/final/-';
  const {worker, archive} = await stationWorker('shanghai', '2026-11-29');
  const response = await worker.fetch(query(round), env);
  assert.equal(response.status, 200);
  const groups = await response.json();
  assert.deepEqual(groups.map(({mode, lineup_verified, ...group}) => group), archive[round]);
  assert.ok(groups.every(group => group.mode === 'replay' && group.replay && group.lineup_verified === false));
  assert.ok(groups.every(group => group.people.every(person => Number.isFinite(person.first))));
  assert.ok(groups.some(group => group.people.some(person => person.medals?.length === 3)));
  assert.equal((await worker.fetch(query(round, 'stss.fusu.uk'), env)).status, 404);
});

test('Beijing suppresses all predictions for five redrawn 1000m repechage heats', async () => {
  const round = '2026-12-06/repechage/men/1000/heats/-';
  const {worker, archive} = await stationWorker('beijing', '2026-12-06');
  const response = await worker.fetch(query(round), env);
  const groups = await response.json();
  assert.equal(response.status, 200);
  assert.equal(groups.length, 5);
  assert.deepEqual(groups.map(g => g.id).sort(), archive[round].groups.map(g => g.id).sort());
  assert.ok(groups.every(g => g.mode === 'lineup_changed' && g.people.length === 0 && !g.recorded_at));
  const valid = await (await worker.fetch(query('2026-12-06/main/men/1000/final/-'), env)).json();
  assert.ok(valid.length > 0);
  assert.ok(valid.every(g => g.mode === 'pre_race' && g.lineup_verified === false && !!g.recorded_at && g.people.length > 0));
});

const cutoffAt = '2999-12-04T00:20:00Z';
const generatedAt = '2999-12-04T00:10:00Z';
const round = '2999-12-04/main/men/500/heats/-';
const first = [{athlete_id: 'skater-a', starting_position: 2}, {athlete_id: 'skater-b', starting_position: 1}];
const turn = [{athlete_id: 'skater-a', starting_position: 1}, {athlete_id: 'skater-b', starting_position: 2}];
const makeLineup = (participants, id = 'heat', alias_ids = []) => forecastLineup({id, alias_ids, participants});
const predict = (id, people, hasFingerprint = true) => ({
  id, people: people.map((p, index) => ({id: p.athlete_id, first: index === 0 ? 0.75 : 0.25, internal: 'omit'})),
  ...(hasFingerprint ? {lineupFingerprint: lineupFingerprint(makeLineup(people).roster)} : {}),
});
const revision = (people = first, id = 'heat', mode = 'pre_race', time = generatedAt) => ({
  mode, generatedAt: time, cutoffAt, lineupSource: 'official_start_list', groups: [predict(id, people)],
});
const workerFor = (entry, heats = [makeLineup(first)]) => createWorker({
  archive: entry == null ? {} : {[round]: entry},
  forecastLineups: {[round]: {heats, cutoff: Date.parse(cutoffAt)}},
});

test('same skaters swapping lanes invalidates signed archive and returning a subset is never allowed', async () => {
  const worker = workerFor(revision(), [makeLineup(turn)]);
  const response = await worker.fetch(query(round), env);
  assert.deepEqual(await response.json(), [{id: 'heat', mode: 'lineup_changed', people: []}]);
  const legacy = {...revision(), cutoffAt: null, groups: [predict('heat', first, false)]};
  const withLegacy = workerFor(appendForecastRevision(legacy, revision()), [makeLineup(turn)]);
  assert.deepEqual(await (await withLegacy.fetch(query(round), env)).json(),
    [{id: 'heat', mode: 'lineup_changed', people: []}]);
  const incomplete = {...revision(), groups: [predict('heat', turn.slice(0, 1))]};
  assert.deepEqual(await (await workerFor(incomplete).fetch(query(round), env)).json(),
    [{id: 'heat', mode: 'lineup_changed', people: []}]);
});

test('an alias needs correct field and lanes and output uses the authoritative heat ID', async () => {
  const authoritative = makeLineup(first.slice().reverse(), 'final-heat', ['old-heat']);
  assert.equal(archiveForHeat(revision(first, 'old-heat'), authoritative, Date.parse(cutoffAt)).lineupVerified, true);
  const worker = workerFor(revision(first, 'old-heat'), [authoritative]);
  const response = await worker.fetch(query(round), env);
  assert.deepEqual(await response.json(), [{
    id: 'final-heat', mode: 'pre_race', lineup_verified: true, recorded_at: generatedAt,
    people: [{id: 'skater-a', first: 0.75}, {id: 'skater-b', first: 0.25}],
  }]);
  assert.equal(archiveForHeat(revision(turn, 'old-heat'), authoritative, Date.parse(cutoffAt)).mode, 'lineup_changed');
});

test('new observations are append-only and a replay cannot displace a compatible earlier pre-race observation', () => {
  const pre = revision();
  const old = {...pre, groups: [predict('heat', first, false)]};
  const changed = revision(turn);
  const replay = revision(first, 'heat', 'replay', '2999-12-04T01:00:00Z');
  const initial = appendForecastRevision(old, pre);
  const updated = appendForecastRevision(appendForecastRevision(initial, changed), replay);
  assert.deepEqual(archiveRevisions(initial), [old, pre]);
  assert.deepEqual(archiveRevisions(updated), [old, pre, changed, replay]);
  assert.equal(archiveForHeat(updated, makeLineup(first), Date.parse(cutoffAt)).group, pre.groups[0]);
  assert.equal(archiveForHeat(updated, makeLineup(turn), Date.parse(cutoffAt)).group, changed.groups[0]);
  assert.ok(sameForecastObservation(pre, {...pre, generatedAt: '2999-12-04T00:12:00Z'}));
  assert.ok(!sameForecastObservation(pre, changed));
});

test('exact roster with bad or missing cutoffs is not presented as pre-race or silently relabeled', async () => {
  for (const entry of [
    revision(first, 'heat', 'pre_race', cutoffAt),
    {...revision(), generatedAt: null},
    {...revision(), cutoffAt: null},
  ]) {
    assert.equal(archiveForHeat(entry, makeLineup(first), Date.parse(cutoffAt)).mode, 'timing_unverified');
    const worker = workerFor(entry);
    assert.deepEqual(await (await worker.fetch(query(round), env)).json(),
      [{id: 'heat', mode: 'timing_unverified', people: []}]);
  }
});

test('unchanged lanes cannot keep a signed prediction made under a different qualification rule', async () => {
  const stored = {...revision(), qualificationCode: '2Q+2q', engineSource: 'model-v1', baseState: 'state'};
  const recordedCutoff = Date.parse(cutoffAt);
  const heats = [makeLineup(first)];
  assert.equal(archiveForHeat(stored, heats[0], recordedCutoff, '2Q+2q').mode, 'pre_race');
  assert.ok(!sameForecastObservation(stored, {...stored, engineSource:'model-v2'}));
  const worker = createWorker({archive:{[round]:stored}, forecastLineups:{
    [round]:{heats, cutoff:recordedCutoff, qualificationCode:'2Q+4q'},
  }});
  assert.deepEqual(await (await worker.fetch(query(round), env)).json(),
    [{id:'heat', mode:'rule_changed', people:[]}]);
});

test('DNS published only with the result does not make a previously complete archive partial', () => {
  const lineup = makeLineup([first[0], {...first[1], result: 'DNS'}]);
  const saved = archiveForHeat(revision(), lineup, Date.parse(cutoffAt));
  assert.equal(saved.mode, 'pre_race');
  assert.equal(saved.group.people.length, 2);
  assert.equal(saved.lineupVerified, true);
  const replay = archiveForHeat(revision(first.slice(0, 1), 'heat', 'replay'), lineup, Date.parse(cutoffAt));
  assert.equal(replay.mode, 'replay');
  assert.equal(replay.group.people.length, 1);
});

test('live forecasts retain the group-array contract and omit forecasts without every skater', async () => {
  const worker = createWorker({
    archive: {},
    forecastLineups: {[round]: {heats: [makeLineup(first)], cutoff: Date.parse(cutoffAt)}},
    day: new Date().toISOString().slice(0, 10),
    rounds: {[JSON.stringify(['men', 500, round])]: [predict('heat', first)]},
  });
  const groups = await (await worker.fetch(query(round), env)).json();
  assert.equal(groups[0].mode, 'live');
  assert.equal(groups[0].lineup_verified, true);
  assert.ok(!('lineupFingerprint' in groups[0]));
  const missingHeat = createWorker({
    forecastLineups: {[round]: {heats: [makeLineup(first)], cutoff: Date.parse(cutoffAt)}},
    day: new Date().toISOString().slice(0, 10),
    rounds: {[JSON.stringify(['men', 500, round])]: [predict('heat', first.slice(0, 1))]},
  });
  assert.deepEqual(await (await missingHeat.fetch(query(round), env)).json(), []);
  const head = await worker.fetch(query(round, 'forecast.fusu.uk', 'HEAD'), env);
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
});
