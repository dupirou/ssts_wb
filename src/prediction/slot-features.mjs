import { laneAdvantage, stageOf, laneEffect, strengthAt } from './slot-history.mjs';

// The numeric keys match the existing public attribution components.
// An interaction is credited to the signal whose effect is being modified.
const byFactor = {
  0: 'strength teamForm teamRank starts experience unfamiliar age seasonStarts currentStarts newYear',
  1: 'lane inside outside seeded draw lanePhysics',
  3: 'viaRep repLast',
  4: 'dForm dRank incident wins front cForm cWin cSuccess seasonForm seasonFront seasonPace activeForm activeWin ' +
    'meetForm eventForm previous startsHere load rest teammate lastLane lastRank lastGrade lastWin lastDirect lastTimeQ lastAdv lastIncident ' +
    'meetUpset meetWinDelta lastStrongest lastOpponents lastSurprise lastWinDelta lastReciprocal',
  5: 'launch opening seasonOpen meetOpen lastStart lastOpen currentFirst currentOpen seasonFirst meetFirst',
  6: 'finish late lastKick lastEnd currentLate lastLate distanceLate',
  7: 'speed margin dPace cBest peak meetBest meetPace eventPace lastPace lastBest lastMargin lastFront ' +
    'careerPace lastAcceleration timeOrder lastClock',
};
const all = Object.entries(byFactor).flatMap(([factor, keys]) =>
  keys.split(' ').map(key => ({ key, factor: Number(factor) })));

function interactions(gates, keys, scale) {
  const terms = [];
  for (const gate of gates.split(' ')) for (const key of keys.split(' ')) {
    const feature = all.find(x => x.key === key);
    if (!feature) throw new Error('Unknown feature ' + key);
    terms.push({ ...feature, gate, scale });
  }
  return terms;
}

// Partially pooled distance and round effects. The same feature may carry
// much more information in a 500 m sprint than in a tactical 1500 m final.
export const slotTerms = [
  ...all,
  ...interactions('sprint long qual rep high final',
    'strength lane inside outside seeded draw previous viaRep rest lastLane lastRank lastPace lastMargin lastGrade ' +
    'lastWin lastIncident lastEnd lastStart lastOpen lastFront lastBest lastKick dForm cForm wins dPace launch finish ' +
    'seasonOpen meetPace meetOpen', 0.7),
  ...interactions('unfamiliar novice stale newYear',
    'strength lane seeded draw unfamiliar teamForm teamRank lastLane lastPace lastGrade startsHere load ' +
    'dForm wins dRank cForm cSuccess cWin front cBest late seasonForm meetBest meetPace lastFront', 0.7),
  ...interactions('previous', 'lane inside seeded draw', 0.7),
  ...interactions('sprint long qual rep high unfamiliar newYear novice',
    'meetUpset meetWinDelta lastStrongest lastOpponents lastSurprise lastWinDelta ' +
    'currentFirst currentOpen seasonFirst meetFirst currentLate lastLate distanceLate careerPace ' +
    'lastAcceleration timeOrder lastReciprocal lastClock', 0.6),
];

const deviations = ['winDelta', 'cleanWinDelta', 'surprise', 'distanceDelta', 'closeDelta'];
const windows = ['meet', 'current', 'season'];
const fieldName = (period, statistic) => period + statistic[0].toUpperCase() + statistic.slice(1);
const formKeys = windows.flatMap(w => deviations.map(k => fieldName(w, k)));
const relayKeys = ['mixed', 'relay'].flatMap(prefix =>
  ['Starts', 'Selected', 'Today', 'Recent', 'Quick'].map(k => prefix + k));

// Finals have a small sample and a different decision boundary. Use a more
// strongly pooled head, sharing evidence from late knockout rounds.
export const medalTerms = [
  ...all.filter(({ key }) => (
    'strength lane lanePhysics dForm seasonPace activeForm eventForm lastPace ' +
    'timeOrder lastReciprocal lastClock lastStrongest lastOpponents lastSurprise lastWinDelta ' +
    'meetUpset meetWinDelta lastAcceleration currentLate careerPace distanceLate'
  ).split(' ').includes(key)),
  ...interactions('sprint', 'lane lastRank timeOrder', 1),
  ...interactions('long', 'lastClock', 1),
  // Share the overall fit and shrink the men's and women's deviations
  // toward it symmetrically. The final fields differ in competitive depth.
  ...interactions('division',
    'strength lane lanePhysics currentLate distanceLate lastAcceleration timeOrder lastClock', 0.7),
  ...relayKeys.map(key => ({ key, factor: 4 })),
  ...formKeys.filter(key => key !== 'meetWinDelta').map(key => ({ key, factor: 4, scale: 0.9 })),
  ...['newYear', 'unfamiliar', 'sprint'].flatMap(gate =>
    formKeys.map(key => ({ key, gate, factor: 4, scale: 0.9 * 0.72 }))),
];

export const termName = t => t.gate ? t.gate + '*' + t.key : t.key;
const finite = x => Number.isFinite(x) ? x : 0;
const one = x => Number(x === true);

export function slotFeatures(rows, heat, history, prior) {
  const n = rows.length;
  const profiles = rows.map(p => history.profile(p, heat.instance ?? 1));
  // Finals used fastest time first in the Milan cycle. The current draw
  // prioritizes place. Keep the previous clock order separate from the lane.
  const times = profiles.map(v => v.prev.time ?? Infinity);
  return rows.map((p, i) => {
    const { distance: d, career, team, season, current, meet, event, prev } = profiles[i];
    const timeOrder = !event.n || n < 2 ? 0 :
      times.reduce((sum, t) => sum + (t === times[i] ? 0 : Math.sign(t - times[i])), 0) / (n - 1);
    const stage = stageOf(p);
    const m = p.distance_m;
    const strength = strengthAt(p, prior);
    const lane = laneAdvantage(p, n);
    const pos = p.starting_position;
    const count = Math.max(1, heat.count ?? 1);
    const group = heat.number || 1;
    const hasDraw = pos > 0 && group > 0 && group <= count;
    const draw = pos % 2 ? group : count + 1 - group;
    const starts = Math.log1p(d.n);
    const age = Math.log1p(d.days || 0);
    const rest = career.n ? Math.min(5, Math.log1p(career.days * 24)) : 5;
    const form = {};
    if (stage !== 'qual' && stage !== 'rep') {
      for (const period of windows) for (const key of deviations) {
        form[fieldName(period, key)] = profiles[i][period][key];
      }
    }
    return {
      ...form, ...profiles[i].relays,
      // No rank, times, flags or other outcomes from the target row.
      strength, teamForm: team.form, teamRank: team.rank, starts, age,
      experience: Math.log1p(career.n), unfamiliar: 1 / (1 + d.n / 4),
      seasonStarts: Math.log1p(season.n), currentStarts: Math.log1p(current.n),
      newYear: 1 / (1 + current.n), novice: 1 / (1 + 0.4 * career.n), stale: Math.min(1, Math.max(0, age - 3) / 4),
      division: p.gender === 'women' ? 1 : -1,
      sprint: one(m === 500), long: one(m === 1500), qual: one(stage === 'qual'), rep: one(stage === 'rep'),
      high: one(stage === 'semi' || stage === 'final'), final: one(stage === 'final'),
      lane, lanePhysics: laneEffect(m, lane), inside: one(pos === 1), outside: one(pos >= n),
      seeded: hasDraw ? Math.log((pos - 1) * count + draw) : 0,
      draw: hasDraw ? (count + 1 - 2 * draw) / count : 0,
      viaRep: one(prev.viaRep), repLast: prev.rep,
      dForm: d.form, dRank: d.rank, incident: d.incident, wins: d.win, front: d.front,
      cForm: career.form, cWin: career.win, cSuccess: career.success,
      seasonForm: season.form, seasonFront: season.front, seasonPace: season.pace,
      activeForm: current.form, activeWin: current.win,
      meetForm: meet.form, eventForm: event.form, previous: one(event.n > 0),
      startsHere: event.n, load: meet.n, rest, teammate: rows.filter(x => x.country === p.country).length - 1,
      lastLane: prev.lane, lastRank: prev.rank, lastGrade: prev.grade, lastWin: prev.win, lastDirect: prev.direct,
      lastTimeQ: prev.timed, lastAdv: prev.advanced, lastIncident: prev.incident,
      launch: d.launch, opening: d.opening, seasonOpen: season.firstTwo, meetOpen: meet.firstTwo,
      lastStart: prev.start, lastOpen: prev.firstTwo, finish: d.finish, late: career.late,
      lastKick: prev.kick, lastEnd: prev.closing, speed: d.speed, margin: d.margin, dPace: d.track,
      cBest: career.best, peak: career.peak, meetBest: meet.best, meetPace: meet.track, eventPace: event.track,
      meetUpset: meet.upset, meetWinDelta: meet.winDelta, lastStrongest: prev.strongest,
      lastOpponents: prev.opponents, lastSurprise: prev.surprise, lastWinDelta: prev.winDelta,
      currentFirst: current.first, currentOpen: current.firstTwo, seasonFirst: season.first,
      meetFirst: meet.first, currentLate: current.late, lastLate: prev.late, distanceLate: d.late,
      careerPace: career.pace, lastAcceleration: prev.acceleration,
      timeOrder, lastReciprocal: prev.reciprocal, lastClock: prev.pace,
      lastPace: prev.track, lastBest: prev.best, lastMargin: prev.margin, lastFront: prev.front,
    };
  });
}

export function designRow(features, terms) {
  return Float64Array.from(terms, t => finite(features[t.key]) * (t.gate ? finite(features[t.gate]) : 1) * (t.scale ?? 1));
}

export function priorScore(f) {
  return f.strength + f.lanePhysics;
}

export function slotScores(rows, heat, history, checkpoint) {
  const medal = heat.group === 'A' && rows[0]?.round === 'final';
  const terms = medal ? medalTerms : slotTerms;
  const model = medal ? checkpoint.medal : checkpoint.slot;
  if (model.weights.length !== terms.length) throw new Error('Update the slot prediction checkpoint');
  const features = slotFeatures(rows, heat, history, checkpoint.prior).map(f => {
    const x = designRow(f, terms);
    const parts = new Array(8).fill(0);
    parts[0] = f.strength * model.anchor;
    parts[1] = f.lanePhysics * model.anchor;
    for (let j = 0; j < x.length; j++) parts[terms[j].factor] += model.weights[j] * x[j];
    return parts.map(value => value * model.temperature);
  });
  return { features, scores: features.map(a => a.reduce((s, x) => s + x, 0)) };
}
