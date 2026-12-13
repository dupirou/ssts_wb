import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { SlotHistory, slotId, strengthAt } from '../src/prediction/slot-history.mjs';
import { publishedRule, sameDraw } from '../tools/prediction/draws.mjs';
import { completeMontreal } from '../tools/prediction/protocol.mjs';
import { fitSlots, segmentTime, trainingField } from '../tools/prediction/train.mjs';
import { comparisons, fitPrior } from '../tools/prediction/prior.mjs';

test('the C73 supplement restores only the missing starts, never overwriting source rows', () => {
  const url = new URL('../data/heats/events/2025-26-worldtour-montreal-2.json', import.meta.url);
  const partial = JSON.parse(readFileSync(url, 'utf8'));
  const completed = completeMontreal(partial);
  const rows = completed.heats.flatMap(h => h.participants);
  const old = new Set(partial.heats.flatMap(h => h.participants));
  assert.equal(partial.coverage, 'partial');
  assert.equal(old.size, 763);
  assert.equal(rows.length, 1216);
  assert.equal(rows.filter(p => old.has(p)).length, 763);
  assert.equal(completed.heats.length, 223);
  assert.equal(new Set(rows.map(p => p.athlete_id)).size, 204);
  assert.equal(rows.filter(p => p.qual_type === 'Q').length, 319);
  assert.equal(rows.filter(p => p.status === 'DNS').length, 5);
  const restored = rows.filter(p => !old.has(p));
  assert.equal(restored.filter(p => p.country === 'CHN').length, 19);
  assert.ok(restored.every(p => p.starting_position === null && !p.lap_times_s));
  const extra = completed.heats.find(h => h.id === 'protocol-960-93');
  assert.equal(extra.gender, 'men');
  assert.equal(extra.distance_m, 1000);
  assert.equal(extra.heat_number, 6);
  assert.equal(extra.qualification.big_q, 1);
  assert.equal(extra.participants[0].time_s, 87.698);
  assert.equal(extra.participants[0].qual_type, 'Q');
  for (const h of completed.heats) {
    const entered = h.participants;
    assert.equal(h.entered_size, entered.length);
    assert.equal(new Set(entered.map(p => p.athlete_id)).size, entered.length);
    assert.equal(h.heat_size, entered.filter(p => p.status !== 'DNS').length);
  }
  assert.equal(completeMontreal(completed), completed);
  assert.throws(() => completeMontreal({ ...partial, source: { sha256: 'stale' } }), /Reconcile/);
});

test('same UPID keeps its history and ability when the front API changes the skater ID', () => {
  const old = { gender: 'men', country: 'JPN', athlete_id: 'skr-4634', distance_m: 500,
    status: 'OK', rank: 1, qual_type: 'Q', round: 'heats', session_type: 'PRELIM' };
  const recent = { ...old, athlete_id: 'skr-4633' };
  const other = { ...old, athlete_id: 'skr-399', rank: 2 };
  const history = new SlotHistory();
  history.beginEvent('2025/26');
  history.observeRound([{ rows: [old, other] }]);
  assert.equal(history.profile(recent).career.n, 1);
  assert.equal(history.profile({ ...recent, gender: 'women' }).career.n, 0);
  assert.equal(slotId(other.athlete_id), other.athlete_id);
  const prior = { teams: { 'men:JPN': .1 }, athletes: { 'men:skr-4634': [.9, .7, .6] } };
  assert.equal(strengthAt(recent, prior), 1);
  assert.equal(comparisons({ rounds: [[{ rows: [recent, other] }]] }).heats[0].rows[0].id, old.athlete_id);
  assert.equal(recent.athlete_id, 'skr-4633');
});

test('pre-race draw audit requires an actual start list with the same people and lanes', () => {
  const participants = ['A', 'B', 'C'].map((athlete_id, i) => ({ athlete_id, starting_position: i + 1 }));
  const draw = { id: 'F1', evidence: 'official_start_list', participants };
  const result = { ...draw, evidence: 'official_results', participants: participants.slice().reverse() };
  assert.ok(sameDraw([result], [draw]));
  assert.ok(!sameDraw([], []));
  assert.ok(!sameDraw([result], [result]));
  assert.ok(!sameDraw([result], [{ ...draw, id: 'F2' }]));
  assert.ok(!sameDraw([result], [{ ...draw, participants: participants.slice(0,2) }]));
  const swap = participants.map((p, i) => ({ ...p, starting_position: 3 - i }));
  assert.ok(!sameDraw([result], [{ ...draw, participants: swap }]));
  const missing = participants.map(p => ({ ...p, starting_position: null }));
  assert.ok(!sameDraw([{ ...result, participants: missing }], [{ ...draw, participants: missing }]));
});

test('a pre-meet prior shares sparse evidence and discounts a large time gap', () => {
  const winner = { athlete_id: 'a', gender: 'women', country: 'AAA', distance_m: 500,
    rank: 1, status: 'OK', qual_type: 'Q', time_s: 44 };
  const loser = { ...winner, athlete_id: 'b', country: 'BBB', rank: 2, qual_type: 'OUT', time_s: 44.3 };
  function event(rows) {
    return comparisons({ season: '2025/26', end: '2026-01-20', rounds: [[{ rows }]] });
  }
  function prior(rows) { return fitPrior([event(rows)], '2026-10-01', '2026/27'); }
  const p = prior([winner, loser]);
  const p2 = prior([loser, winner]);
  assert.deepEqual(p, p2);
  const novice = { ...winner, athlete_id: 'c' };
  assert.ok(strengthAt(winner, p) > strengthAt(novice, p));
  assert.ok(strengthAt(novice, p) > strengthAt({ ...novice, gender: 'men' }, p));
  assert.ok(strengthAt({ ...novice, gender: 'men' }, p) > 0);
  assert.equal(strengthAt({ ...novice, country: 'CCC' }, p), 0);
  assert.ok(strengthAt({ ...winner, distance_m: 1000 }, p) > strengthAt({ ...winner, distance_m: 1500 }, p));
  assert.ok(strengthAt(winner, prior([winner, { ...loser, time_s: 49 }])) < strengthAt(winner, p));
  assert.equal(strengthAt(winner, prior([winner, { ...loser, status: 'PEN' }])), 0);
  assert.throws(() => fitPrior([event([winner, loser])], '2026-01-20', '2025/26'), /unfinished/);
});

test('a big gap and an incident give weak evidence, while an ADV is not a loss', () => {
  const people = [
    { status: 'OK', time: 48, rank: 3, hit: false },
    { status: 'PEN', rank: null, hit: false },
    { status: 'ADV', rank: null, hit: false },
    { status: 'OK', time: 42, rank: 1, hit: true },
    { status: 'OK', time: 45, rank: 2, hit: true },
  ];
  const describe = medal => trainingField(people, medal).map(r =>
    [r.person.rank || r.person.status, r.weight]);
  assert.deepEqual(describe(false), [[1, 1], [2, 1], [3, 0.25], ['PEN', 0.4]]);
  assert.deepEqual(describe(true), [[1, 1], [2, 1], [3, 1]]);
  assert.equal(people[0].rank, 3);
});

test('sprint and longer split labels are used only in the historical medal objective', () => {
  const timed = (distance_m, lap_times_s) => ({
    distance_m, lap_times_s, rank: 1, time_s: lap_times_s.reduce((s, t) => s + t), status: 'OK',
  });
  const start = timed(500, [6.9, 8.854, 8.6, 8.3, 8.5]);
  assert.equal(segmentTime(start), 15754);
  assert.equal(segmentTime(timed(1000, [10, 11, 10, 10, 9, 8.8, 8.2, 8.3, 8.4])), 33700);
  assert.equal(segmentTime(timed(1500, Array(10).fill(11).concat([8.8, 8.2, 8.3, 8.4]))), 33700);
  assert.equal(segmentTime({ ...start, time_s: 99 }), null);
  assert.equal(segmentTime({ ...start, status: 'PEN' }), null);
  const heat = times => [{ stage: 'final', k: 3, people: times.map((segment, i) => ({
    f: { strength: 2 - i, lanePhysics: 0 }, rank: i + 1, time: 42 + i / 10, status: 'OK', hit: i < 3, segment,
  })) }];
  const plain = heat([null, null, null, null]);
  const sparse = heat([16000, null, null, 15900]);
  const full = heat([16000, 15800, 15900, 15800]);
  assert.deepEqual(fitSlots(plain, 'slot'), fitSlots(full, 'slot'));
  assert.deepEqual(fitSlots(plain, 'medal'), fitSlots(sparse, 'medal'));
  assert.notDeepEqual(fitSlots(plain, 'medal'), fitSlots(full, 'medal'));
  full[0].people.reverse();
  assert.deepEqual(fitSlots(heat([16000, 15800, 15900, 15800]), 'medal'), fitSlots(full, 'medal'));
});

test('a pre-race raw rule is usable only if the entire translated wording matches', () => {
  const text = 'The first and second placed skaters qualify for Final, remainder may qualify for Final B.';
  const parsed = { code: '2Q', text };
  assert.deepEqual(publishedRule({}, '  ' + text.replace('and', ' and ') + ' ', parsed),
    { code: '2Q', origin: 'ruleText' });
  assert.equal(publishedRule({}, text.split(',')[0], parsed), null);
  assert.equal(publishedRule({}, undefined, parsed), null);
  assert.equal(publishedRule({}, text, { text }), null);
  assert.deepEqual(publishedRule({ qualification: { code: '1Q' } }, text, parsed),
    { code: '1Q', origin: 'schedule' });
});
