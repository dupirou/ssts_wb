import assert from 'node:assert/strict';
import test from 'node:test';

import { forecastRound, roundForecast } from '../src/private-analysis.mjs';
import { readAsset, requiredAsset } from '../tools/forecast-data.mjs';
import { replayInputs, seasonRounds, scoreRound, startList } from '../tools/prediction/replay.mjs';
import { paired, reliability, summary } from '../tools/prediction/report.mjs';
import parameters from '../src/prediction/slot-parameters.mjs';

const key = '2026-10-31/main/men/500/quarterfinal/-';

test('a real replay is invariant to later results, target results and checkpoints unavailable at the draw', async () => {
  let trial;
  for await (const round of seasonRounds({ until: '2026-10-31' })) {
    if (round.key === key) { trial = round; break; }
  }
  assert.ok(trial);
  const { context, cutoff, results } = trial;
  const predict = data => forecastRound(data, 'men', 500, key);
  const clean = await predict(context);
  const scores = scoreRound(trial, clean);
  assert.equal(scores.length, 4);
  assert.equal(summary(scores, context.state).direct.slots, 8);
  assert.equal(summary(scores, context.state).auxiliary.plannedSmallQ, 2);

  const station = structuredClone(context.sets.at(-1));
  const pending = station.items.filter(h => h.round_key === key);
  assert.equal(pending.length, results.length);
  for (const h of station.items) {
    if (h.round_key !== key) {
      assert.ok(Date.parse(h.source_start) < cutoff);
      continue;
    }
    for (const p of h.participants) {
      assert.equal(p.rank, undefined);
      assert.equal(p.result, undefined);
      assert.equal(p.qualification, undefined);
      Object.assign(p, { rank: 1, result: '00.001', qualification: 'ADV', penalty: { code: 'YC' },
        lap_times_s: [1,1,1,1,1], last_four_seconds: 4, opening_split_seconds: 1 });
    }
  }
  const original = await requiredAsset('/data/competitions/montreal/rounds.json');
  const future = original.items.filter(h => h.local_date > '2026-10-31' &&
    h.gender === 'men' && h.format === 'individual');
  assert.ok(future.length);
  station.items.push(...future);
  const slotModel = { ...parameters,
    checkpoints: parameters.checkpoints.map(c => c.through < '2026-10-30' ? c : { through: c.through }) };
  const changed = await predict({ ...context, sets: [...context.sets.slice(0,-1),station], slotModel });
  assert.deepEqual(changed, clean);
  const comparison = paired(scores, scoreRound(trial, changed), 50);
  assert.deepEqual(comparison, { gains: 0, losses: 0, delta: 0, interval95: [0,0] });
  const mismatched = structuredClone(scores);
  mismatched[0].rows[0].id += '-swapped';
  assert.throws(() => paired(scores, mismatched), /Unpaired/);
});

test('the private fallback revalidates a changed lineup, a new schedule and a newly official race', async () => {
  const today = '2026-10-23';
  const roundKey = today + '/qualifying/women/500/heats/-';
  const now = Date.parse(today + 'T12:00:00Z');
  const station = { id: 'vancouver', date_start: today, date_end: '2026-10-25' };
  const participants = ['Alpha','Bravo','Charlie','Delta','Echo'].map((name,i) => ({
    name, country: 'CHN', athlete_id: name, starting_position: i + 1,
  }));
  const heat = {
    id: 'demo', round_key: roundKey, local_date: today, source_start: today + 'T19:30:00Z',
    round: 'heats', round_label: 'Heats', format: 'individual', heat_number: 1,
    evidence: 'official_start_list', participants, gender: 'women', distance_m: 500,
  };
  const items = [heat];
  const files = {
    '/data/calendar.json': { season: '2026/27', stations: [station] },
    '/data/prediction_state.json': { through_timestamp_utc: parameters.baseThrough + 'T00:00:00Z' },
    '/data/competitions/vancouver/rounds.json': { items },
  };
  const env = { ASSETS: { fetch: async url => files[url.pathname] ? Response.json(files[url.pathname]) :
    new Response('', { status: 404 }) } };
  const predict = async () => (await roundForecast(env, null, 'women', 500, roundKey, now))[0];
  const unknown = await predict();
  assert.equal(unknown.people[0].direct, null);
  assert.deepEqual(await predict(), unknown);
  files['/data/vancouver.json'] = { entries: [{ round_key: roundKey, qualification: { code: '4Q' } }] };
  const published = await predict();
  assert.equal(published.qualificationRule.big_q, 4);
  assert.ok(published.people[0].direct > 0);
  assert.deepEqual(await predict(), published);
  const [first, last] = [participants[0], participants.at(-1)];
  [first.starting_position, last.starting_position] = [last.starting_position, first.starting_position];
  const redraw = await predict();
  assert.equal(redraw.people[0].lane, 5);
  assert.notEqual(redraw.people[0].direct, published.people[0].direct);
  const earlier = {
    ...heat, round: 'preliminaries', round_label: 'Preliminaries', id: 'earlier',
    round_key: today + '/qualifying/women/500/preliminaries/-', source_start: today + 'T17:00:00Z',
    evidence: 'official_results', result_status: 'Provisional',
    participants: participants.map((p,i) => ({ ...p, rank: i+1, result: (43+i) + '.000', qualification: i ? '' : 'Q' })),
  };
  items.push(earlier);
  assert.deepEqual(await predict(), redraw);
  earlier.result_status = 'Official';
  const updated = await predict();
  assert.equal(updated.people[0].starts, 1);
  assert.equal(updated.people[0].wins, 1);
  assert.notEqual(updated.people[0].direct, redraw.people[0].direct);
  assert.deepEqual(await predict(), updated);
});

test('a new meet uses the completed Beijing fit and keeps direct and medal probabilities independent of list order', async () => {
  const calendar = await requiredAsset('/data/calendar.json');
  const state = await requiredAsset('/data/prediction_state.json');
  const previous = calendar.stations.filter(s => s.date_end <= '2026-12-06');
  const sets = await Promise.all(previous.map(s => requiredAsset('/data/competitions/' + s.id + '/rounds.json')));
  const beijing = sets[previous.findIndex(s => s.id === 'beijing')];
  // Reuse a real field in a synthetic later meet. No result, split or rank travels with it.
  const source = beijing.items.find(h => h.format === 'individual' && h.group === 'A' &&
    h.distance_m === 1500 && h.gender === 'women');
  const today = '2026-12-08';
  const station = { id: 'test-next', date_start: today, date_end: today };
  const stations = [...previous, station];
  const heat = startList(source, Date.parse(today + 'T15:00:00Z'));
  const stale = { ...parameters, checkpoints: parameters.checkpoints.filter(c => c.through < '2026-12-06') };
  for (const final of [false, true]) {
    const round = final ? 'final' : 'heats';
    const key = today + (final ? '/main/women/1500/final/-' : '/qualifying/women/1500/heats/-');
    const entry = { round_key: key, qualification: final ? null : { code: '4Q' } };
    const optional = path => path === '/data/test-next.json' ? { entries: [entry] } : readAsset(path);
    async function predict(participants, slotModel) {
      const next = { ...heat, participants, id: 'next', local_date: today, round_key: key, round,
        round_label: final ? 'Finals' : 'Heats', group: final ? 'A' : null };
      const context = { calendar, state, stations, sets: [...sets, { items: [next] }], optional,
        read: requiredAsset, today, slotModel };
      const [group] = await forecastRound(context, 'women', 1500, key);
      assert.ok(group.people.every(p => p.starts > 0));
      return new Map(group.people.map(p => [p.id, final ? p.medals.reduce((a,b) => a+b,0) : p.direct]));
    }
    const live = await predict(heat.participants);
    const reversed = await predict(heat.participants.slice().reverse());
    const old = await predict(heat.participants, stale);
    assert.equal(live.size, heat.participants.length);
    assert.ok([...live].some(([id, p]) => Math.abs(p - old.get(id)) > 1e-6));
    for (const [id, p] of live) {
      assert.ok(p > 0 && p <= 1);
      assert.ok(Math.abs(p - reversed.get(id)) < 1e-12);
    }
  }
});

test('season ablations retain the current draw, earlier heats here and the original published seat count', async () => {
  const older = { id: 'previous' }, station = { id: 'this-meet' };
  const schedule = { entries: [{ round_key: 'today', qualification: { code: '3Q' } }, { round_key: 'other' }] };
  const sets = [{ items: ['previous'] }, { items: ['earlier', 'draw'] }];
  const context = { sets, stations: [older, station], optional: async () => schedule };
  const round = { station, key: 'today', rule: '3Q', context };
  const planned = new Map([['today', '2Q']]);
  for (const resetHistory of [true, false]) {
    const variant = replayInputs(round, { resetHistory, publishedRules: planned });
    assert.equal(variant.rule, '2Q');
    assert.deepEqual(variant.context.sets, resetHistory ? sets.slice(-1) : sets);
    assert.deepEqual(variant.context.stations, resetHistory ? [station] : [older, station]);
    const revised = await variant.context.optional('/data/this-meet.json');
    assert.equal(revised.entries[0].qualification.code, '2Q');
    assert.equal(revised.entries[1], schedule.entries[1]);
    assert.equal(await variant.context.optional('/data/previous.json'), schedule);
  }
  assert.deepEqual(replayInputs(round), round);
  assert.equal(schedule.entries[0].qualification.code, '3Q');
  assert.equal(context.sets.length, 2);
});

test('expected hit bands use picks alone, and sorting by total probability still scores only direct Q', () => {
  const high = { k: 1, hits: 0, rows: [
    { p: 0.8, pSmall: 0.02, y: false, pick: 1 }, { p: 0.2, pSmall: 0.7, y: true, pick: 0 },
  ] };
  const low = { k: 2, hits: 2, rows: [
    { p: 0.9, y: true, pick: 1 }, { p: 0.5, y: true, pick: 1 }, { p: 0.4, y: false, pick: 0 },
  ] };
  const bands = reliability([high,low]);
  assert.deepEqual(bands.atLeast80, { heats: 1, slots: 1, hits: 0, accuracy: 0, expectedRate: .8 });
  assert.deepEqual(bands.below80, { heats: 1, slots: 2, hits: 2, accuracy: 1, expectedRate: .7 });
  const result = summary([high,low], {});
  assert.equal(result.direct.hits, 2);
  assert.equal(result.direct.slots, 3);
  assert.equal(result.auxiliary.directHitsByTotalProbability, 3);
  assert.equal(result.reliability.podium.below80.accuracy, null);
});
