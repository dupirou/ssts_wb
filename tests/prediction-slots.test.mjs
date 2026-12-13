import test from 'node:test';
import assert from 'node:assert/strict';
import { finishDistribution, predictHeat } from '../src/prediction/plackett-luce.mjs';
import { simulateRound } from '../src/prediction/monte-carlo.mjs';
import { scoreHeat, skaterMetrics, slotShares, summarize } from '../tools/prediction/metrics.mjs';
import { scoreRound, startList } from '../tools/prediction/replay.mjs';

function near(x, y, eps = 1e-11) {
  assert.ok(Math.abs(x - y) < eps, x + ' vs ' + y);
}

test('fixed top K measures seats, with fractional cutoff ties and no credit for q/ADV/B', () => {
  const q = (id, qualification) => ({ athlete_id: id, qualification });
  const heat = { id: 1, participants: [q('a', 'QA'), q('b', 'qA'), q('c', 'ADVA'), q('d', 'QB'), q('e', 'Q')] };
  const round = { station: { id: 'TEST' }, rule: '2Q+1q', key: '2026-11-09/main/women/500/semifinal/-', results: [heat] };
  const people = heat.participants.map(({ athlete_id: id }, i) => ({
    id, direct: [.6, .5, .4, .3, .2][i], smallQ: i === 1 ? .45 : .1,
  }));
  const forecasts = [{ id: 1, people, qualificationRule: { big_q: 2 } }];
  const [score] = scoreRound(round, forecasts);
  assert.equal(score.hits, 1);
  assert.equal(score.k, 2);
  assert.equal(score.rows.find(p => p.q).qPick, 1);
  const one = scoreHeat([{ p: .8, y: true }, { p: .2, y: false }], 1);
  near(summarize([one, score]).accuracy, 2 / 3);
  const abc = [{ p: .8, y: true }, { p: .3, y: true }, { p: .3, y: false }];
  for (const rows of [abc, abc.slice().reverse()]) near(scoreHeat(rows, 2).hits, 1.5);
  // Three official Qs at a tied second place do not create an extra prediction.
  assert.equal(scoreHeat(abc.map(r => ({ ...r, y: true })), 2).k, 2);
  assert.equal(scoreHeat(abc.map(r => ({ ...r, y: false })), 2).hits, 0);
  assert.throws(() => slotShares([.2, null], 1));
  assert.throws(() => scoreRound({ ...round, rule: null }, forecasts));
  assert.throws(() => scoreRound(round, []));
});

test('A final scores podium probability rather than win probability or medal order', () => {
  const participants = [3, 2, 1, 4].map((rank, id) => ({ athlete_id: id, rank }));
  const results = [{ id: 'a', group: 'A', participants }, { id: 'b', group: 'B', participants }];
  const people = [[.2,.4,.3], [.3,.25,.3], [.15,.25,.35], [.35,.1,.05]].map((medals, id) => ({ id, medals }));
  const [score, b] = scoreRound({ station: { id: 'TEST' }, key: '2026-01-01/main/men/1000/final/-', results },
    [{ id: 'a', people }]);
  assert.equal(b, undefined);
  assert.equal(score.hits, 3);
  assert.deepEqual(score.orderedHits, [0, 1, 0]);
});

test('reconstructed lineup strips result order, finish data and current splits', () => {
  const p = i => ({ athlete_id: 'p' + i, starting_position: i, qualification: 'Q',
    result: '41.000', rank: 1, lap_times_s: [6, 9], penalty: {code:'PEN'}, last_four_seconds: 34 });
  const input = { participants: [p(2), p(1), { ...p(3), result: 'DNS' }] };
  const lineup = startList(input, 10);
  assert.deepEqual(lineup.participants.map(p => p.athlete_id), ['p1','p2']);
  assert.deepEqual(lineup, startList({participants: input.participants.slice().reverse()}, 10));
  for (const key of ['qualification','rank','result','penalty','last_four_seconds','lap_times_s']) {
    assert.ok(!Object.hasOwn(lineup.participants[0], key));
  }
  assert.equal(startList(input, 10, true).participants.length, 3);
});

test('exact incident mixture agrees with enumerating surviving fields and clean PL', () => {
  const scores = [1.8, -.6, 1, .1, -2.4], risk = [.07, .04, .15, 0, .18];
  const result = finishDistribution(scores, risk, 4);
  const expected = scores.map(() => [0,0,0,0]);
  for (let mask = 1; mask < 1 << scores.length; mask++) {
    const ids = scores.map((_, i) => i).filter(i => mask & (1 << i));
    const mass = risk.reduce((s, r, i) => s * (ids.includes(i) ? 1 - r : r), 1);
    for (let k = 1; k <= 4; k++) {
      const { pBigQ } = predictHeat(ids.map(i => scores[i]), k);
      ids.forEach((i, j) => { expected[i][k - 1] += mass * pBigQ[j]; });
    }
  }
  for (const [i, row] of result.ranked.entries()) {
    let total = 0;
    row.forEach((p, k) => near(total += p, expected[i][k]));
  }
  const equal = finishDistribution([0,0], [.2,.3], 3);
  near(equal.anyFinisher, .94);
  near(equal.ranked[0][0], .8 * .3 + .8 * .7 / 2);
  near(equal.ranked[0][1], .8 * .7 / 2);
  near(equal.expected[0], 1 + .7 / 2);
  assert.throws(() => finishDistribution([1], [NaN], 2));
});

test('direct Q and medals are seed-invariant with exact places, q stays bounded', () => {
  const heats = [1,2,3].map(id => ({ id, participants: [2,1,0,-1,-2].map((s_score, i) =>
    ({ athlete_id: id + '-' + i, s_score, p_pen: .03, p_dnf: .01 })) }));
  const run = (seed, iterations, smallQPlanned) => simulateRound({ heats, bigQ: 2, smallQPlanned },
    { seed, iterations, exactPlaces: true }).heats.flatMap(h => h.people);
  const a = run(9, 20, 1), b = run(10, 1300, 0);
  for (const [i, p] of a.entries()) {
    assert.equal(p.p_big_q, b[i].p_big_q);
    assert.deepEqual(p.podium, b[i].podium);
    near(p.p_big_q, p.podium[0] + p.podium[1]);
    assert.ok(p.p_small_q <= p.podium[2] + 1e-12);
    assert.ok(p.p_total_advance + p.p_incident <= 1 + 1e-12);
  }
  near(a.reduce((sum, p) => sum + p.p_small_q, 0), 1);
});

test('miss diagnostics count each wrongly selected seat once, even at the cutoff', () => {
  const rows = [{ q: true }, { adv: true }, { status: 'PEN' }, { status: 'DNF' },
    { status: 'DNS' }, {}, { y: true }].map(p => ({ p: .5, y: false, pick: .5, ...p }));
  const result = skaterMetrics(rows);
  assert.equal(result.falsePicks, 3);
  assert.equal(result.missed, .5);
  assert.deepEqual(result.falsePickReasons,
    { timed: .5, advanced: .5, penalty: .5, dnf: .5, dns: .5, other: .5 });
});
