import test from 'node:test';
import assert from 'node:assert/strict';
import { checkpointBefore, slotContext } from '../src/prediction/slot-context.mjs';
import { medalTerms, slotFeatures, slotTerms, termName } from '../src/prediction/slot-features.mjs';
import { SlotHistory } from '../src/prediction/slot-history.mjs';
import { distinctHeats, observedRows, observationTime, relayStarts } from '../src/prediction/slot-observations.mjs';
import parameters from '../src/prediction/slot-parameters.mjs';
import { normalizeLiveHeatRows } from '../src/prediction/live-heat.mjs';
import { fitPrior, comparisons } from '../tools/prediction/prior.mjs';
import { fitSlots, observeEvent } from '../tools/prediction/train.mjs';

const season = '2026/27';
const prior = { teams: {}, athletes: {} };
const date = '2026-10-23';
const station = { id: 'vancouver', date_start: date, date_end: '2026-10-25' };
const base = { through_timestamp_utc: '2026-03-15T21:00:00Z' };
const roundKey = date + '/main/women/500/semifinal/-';
const sample = {
  format: 'individual', gender: 'women', distance_m: 500, round_key: roundKey,
  source_start: date + 'T18:30:00Z', local_date: date, round: 'semifinal', round_label: 'Semifinals',
  id: 'test1', heat_number: 1, evidence: 'official_results', result_status: 'Official',
  participants: ['Alpha','Bravo','Charlie','Delta'].map((name, i) => ({
    name, athlete_id: name, official_skater_id: 70001 + i, country: i === 0 ? 'CHN' : 'CAN',
    starting_position: i + 1, rank: i + 1, result: (43 + i) + '.000',
    qualification: ['Q','QA','qA','QB'][i], lap_times_s: [7 + i, 9, 9, 9, 9],
  })),
};
function normalize(heat) {
  return normalizeLiveHeatRows(heat, station, base, season).rows;
}
function withSplits(heat) {
  return observedRows(heat, normalize(heat));
}

test('generated coefficients and prior are aligned with their named inputs and dates', () => {
  const dates = parameters.checkpoints.map(c => c.through);
  assert.equal(dates[0], parameters.baseThrough);
  assert.deepEqual(dates, [...new Set(dates)].sort());
  assert.equal(checkpointBefore(parameters.baseThrough), undefined);
  for (const [i, c] of parameters.checkpoints.entries()) {
    assert.equal(checkpointBefore(c.through), parameters.checkpoints[i - 1]);
    for (const [head, terms] of [['slot',slotTerms], ['medal',medalTerms]]) {
      assert.deepEqual(parameters.features[head], terms.map(termName));
      assert.equal(c[head].weights.length, terms.length);
      assert.ok(c[head].weights.every(Number.isFinite));
    }
  }
  assert.equal(checkpointBefore(date).through, parameters.baseThrough);
  assert.equal(checkpointBefore('2026-10-30').through, '2026-10-25');
  assert.equal(checkpointBefore('2026-11-20').through, '2026-11-14');
  assert.equal(checkpointBefore('2026-11-27').through, '2026-11-22');
  assert.equal(checkpointBefore('2026-12-04').through, '2026-11-29');
  // Future dates may gain additional checkpoints as new events finish.
  assert.equal(checkpointBefore('2026-12-07').through, '2026-12-06');
});

test('official-only splits, ID and time validation, isolated seasons and checkpoint copy-on-write', () => {
  const pending = { ...sample, evidence: 'official_start_list' };
  assert.throws(() => observedRows(pending, normalize(pending)), /official/);
  const before = normalize(pending);
  assert.ok(before.every(p => p.rank == null && p.time_s == null && p.opening_split_s == null &&
    p.status === 'NO_TIME' && p.qual_type === 'OUT'));
  const rows = withSplits(sample);
  assert.equal(rows[0].lap_times_s[0], 7);
  assert.equal(observedRows(sample, normalize(sample).reverse())[0].lap_times_s, null);
  const h = new SlotHistory();
  h.beginEvent(season);
  const features = people => slotFeatures(people, { number: 1, count: 2 }, h, prior);
  assert.deepEqual(features(before), features(rows));
  rows[1].lap_times_s = [7, 7, 7, 7, 7];  // Incorrect total.
  rows[2].lap_times_s = [7, 8, 10, 20];   // Missing lap.
  rows[3].status = 'DNS';
  h.observeRound([{ rows }]);
  assert.ok(Math.abs(h.profile(rows[0]).prev.launch - 1.4) < 1e-12);
  assert.equal(h.profile(rows[1]).prev.launch, null);
  assert.equal(h.profile(rows[2]).prev.launch, null);
  assert.equal(h.profile(rows[3]).career.n, 0);
  assert.equal(h.profile(rows[0]).season.n, 1);
  h.beginEvent(season);
  assert.equal(h.profile(rows[0]).event.n, 0);
  assert.equal(h.profile(rows[0]).season.n, 1);
  const checkpoint = h.checkpoint();
  const backup = structuredClone(checkpoint);
  const continuation = new SlotHistory(checkpoint);
  continuation.beginEvent('2027/28');
  assert.equal(continuation.profile(rows[0]).season.n, 0);
  assert.equal(continuation.profile(rows[0]).distance.n, 1);
  assert.equal(continuation.profile({ ...rows[0], distance_m: 1500 }).career.n, 1);
  continuation.observeRound([{ rows }]);
  assert.deepEqual(checkpoint, backup);
  assert.equal(continuation.profile(rows[0]).distance.n, 2);
});

test('chronology uses clocks, not string order or bare dates, and rejects a snapshot from another cycle', async () => {
  const earlier = { ...sample, round_key: 'qual', source_start: date + 'T09:00:00Z' };
  const official = { round_key: 'qual', utc_start: date + 'T16:00:00Z', local_start: date + 'T09:00:00-07:00' };
  assert.equal(observationTime(earlier, official), Date.parse(official.utc_start));
  assert.ok(Number.isNaN(observationTime({ source_start: date }, { utc_start: date })));
  const items = [
    earlier, { ...earlier, result_status: 'Provisional' },
    { ...sample, round_key: 'tie' },
    { ...sample, round_key: 'no-clock', source_start: date },
    { ...sample, round_key: 'late', source_start: date + 'T19:45:00Z' },
    { ...sample, round_key: 'the-day-after', local_date: '2026-10-24' },
    { ...sample, source_start: date + 'T12:00:00Z' },
  ];
  const input = {
    stations: [station], sets: [{ items }], state: base, season, today: date, roundKey,
    selected: [{ station, heat: { ...sample, evidence: 'official_start_list' } }],
    optional: async () => ({ entries: [official] }),
  };
  const context = await slotContext(input);
  assert.deepEqual(context.past.map(p => p.heat.round_key), ['qual']);
  assert.equal(context.past[0].ts, date + 'T16:00:00.000Z');
  assert.equal(context.checkpoint, parameters.checkpoints[0]);
  assert.equal(await slotContext({ ...input, state: {} }), null);
  const unknown = await slotContext({ ...input, selected: [{ station, heat: { ...sample, source_start: date } }] });
  assert.deepEqual(unknown.past, []);
});

test('historical fits reject same-day priors and build all features before observing the round', () => {
  const event = rows => ({ id: 'meet', season, start: date, end: date, rounds: [[
    { rows, k: 2, key: 'first', id: 'a', time: 1000 },
    { rows: rows.map(p => ({ ...p, athlete_id: 'other-' + p.athlete_id })), k: 2, key: 'first', id: 'b', time: 1200 },
  ]] });
  const rows = withSplits(sample);
  const clean = comparisons(event(rows));
  assert.throws(() => fitPrior([clean], date, season), /unfinished/);
  assert.ok(Object.keys(fitPrior([clean], '2026-10-24', season).athletes).length);
  const examples = [], edited = [];
  observeEvent(event(rows), new SlotHistory(), prior, examples);
  observeEvent(event(rows.map(p => ({ ...p, rank: 5 - p.rank, time_s: 99, qual_type: 'OUT' }))),
    new SlotHistory(), prior, edited);
  const input = data => data.map(h => h.people.map(p => p.f));
  assert.deepEqual(input(examples), input(edited));
  assert.ok(input(examples).flat().every(f => f.starts === 0 && f.previous === 0));
  const tied = examples.map(h => ({ ...h, people: h.people.map(p => ({ ...p, rank: Math.max(2,p.rank) })) }));
  const reverse = tied.map(h => ({ ...h, people: h.people.slice().reverse() }));
  assert.deepEqual(fitSlots(tied, 'slot'), fitSlots(reverse, 'slot'));
});

test('duplicate final results do not count twice, re-skates stay distinct', () => {
  const first = { key: 'k', group: 'B', time: 1000, rows: withSplits(sample) };
  const copy = { ...first, id: 'reissued', rows: first.rows.slice().reverse() };
  const later = { ...copy, time: 2000 };
  const changed = { ...copy, rows: first.rows.map(p => ({ ...p, rank: 5 - p.rank })) };
  assert.deepEqual(distinctHeats([first, copy, later, changed]), [first,later,changed]);
});

test('only previously official starts in an unambiguous relay line-up affect medal features', async () => {
  const relay = {
    ...sample, round_key: 'mixed', format: 'relay', distance_m: 2000, source_start: date + 'T17:30:00Z',
    participants: [{ country: 'CHN', members: sample.participants }],
  };
  const partial = members => ({ ...relay, participants: [{ country: 'CHN', members }] });
  const invalid = [
    { ...relay, evidence: 'official_start_list' }, { ...relay, result_status: 'Provisional' },
    { ...relay, participants: [{ ...relay.participants[0], result: 'DNS' }] },
    { ...relay, source_start: sample.source_start }, { ...relay, source_start: date + 'T18:40:00Z' },
    { ...relay, source_start: date }, partial(sample.participants.slice(1)),
    partial([...sample.participants, { official_skater_id: 80000 }]),
    partial(sample.participants.map(() => sample.participants[0])),
    partial([...sample.participants.slice(1), {}]),
  ];
  const cutoff = Date.parse(sample.source_start);
  assert.deepEqual(relayStarts(invalid, new Map(), base, cutoff), []);
  const relays = [relay, { ...relay, id: 'copy' }, ...invalid];
  const ctx = await slotContext({
    stations: [station], sets: [{ items: [], relays }], state: base, season, today: date, roundKey,
    selected: [{ station, heat: { ...sample, evidence: 'official_start_list' } }],
    optional: async () => null,
  });
  const history = ctx.prepare();
  const rows = normalize(sample);
  const values = slotFeatures(rows, {}, history, prior);
  for (const p of values) {
    assert.equal(p.mixedSelected, 1);
    assert.equal(p.mixedStarts, 1);
    assert.equal(p.mixedToday, 1);
    assert.equal(p.mixedRecent, Math.exp(-1 / 4));
    assert.equal(p.mixedQuick, Math.exp(-1 / 1.2));
    assert.equal(p.relaySelected, undefined);
  }
  history.beginEvent(season, relayStarts([relay], new Map(), base));
  assert.deepEqual(history.profile({ ...rows[0], start_time_utc: relay.source_start }).relays, {});
  history.beginEvent(season);
  assert.deepEqual(history.profile(rows[0]).relays, {});
});

test('carry surprise from earlier meets using the corresponding pre-meet prior, then reset at the season boundary', () => {
  const history = new SlotHistory(), rows = normalize(sample);
  history.beginEvent(season);
  history.observeRound([{ rows }], prior);
  const before = slotFeatures(rows, {}, history, prior)[0];
  assert.ok(before.meetSurprise > 0 && before.currentSurprise > 0 && before.seasonSurprise > 0);
  assert.equal(before.meetDistanceDelta, -before.meetSurprise);
  assert.ok(before.meetCloseDelta < before.meetSurprise);
  history.beginEvent(season);
  const change = { teams: { 'women:CHN': [5, 1, 1] }, athletes: {} };
  const after = slotFeatures(rows, {}, history, change)[0];
  assert.equal(after.meetSurprise, undefined);
  assert.equal(after.currentSurprise, before.currentSurprise);
  assert.equal(after.seasonSurprise, before.seasonSurprise);
  assert.notEqual(after.strength, before.strength);
  history.beginEvent('2027/28');
  const next = slotFeatures(rows, {}, history, change)[0];
  assert.equal(next.seasonSurprise, undefined);
  assert.equal(next.currentSurprise, undefined);
});

test('training drops delayed heats at the scheduled cutoff and observes each once when available', () => {
  const rows = withSplits(sample);
  const early = rows.slice(0, 2), late = rows.slice(2);
  const event = changes => ({ season, rounds: [
    [{ id: 'early', time: 1000, rows: early, k: 1 },
      { id: 'late', time: 2000, rows: changes, k: 1 }],
    [{ id: 'next', time: 3000, scheduled: 2000, rows, k: 2 }],
    [{ id: 'after', time: 4000, rows, k: 2 }],
  ] });
  const ref = [], changed = [];
  const history = new SlotHistory();
  observeEvent(event(late), history, prior, ref);
  observeEvent(event(late.map(p => ({ ...p, time_s: 88, rank: 5 - p.rank }))), new SlotHistory(), prior, changed);
  const features = (data, id) => data.find(h => h.heat === id).people.map(p => p.f);
  assert.deepEqual(features(ref, 'next'), features(changed, 'next'));
  assert.deepEqual(features(ref, 'next').map(f => f.load), [1, 1, 0, 0]);
  assert.deepEqual(features(ref, 'after').map(f => f.load), [2, 2, 2, 2]);
  assert.notDeepEqual(features(ref, 'after'), features(changed, 'after'));
  assert.deepEqual(rows.map(p => history.profile(p).meet.n), [3, 3, 3, 3]);
});
