import { liveAthleteId } from '../../src/prediction/live-heat.mjs';
import { summarize, skaterMetrics, slotShares } from './metrics.mjs';

const sum = (a, fn) => a.reduce((s, v) => s + fn(v), 0);
function by(heats, key, analyze) {
  const groups = new Map();
  for (const h of heats) {
    const id = key(h);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(h);
  }
  return Object.fromEntries([...groups].map(([id, a]) => [id, analyze(a)]));
}

// "New" here means no rated senior start at this distance in the frozen
// Milan-cycle state. It does not assert a skater's actual career debut.
function china(heats, state) {
  const rows = heats.flatMap(h => h.rows.filter(p => p.country === 'CHN').map(p => {
    const id = liveAthleteId({ athlete_id: p.id, official_skater_id: p.official, name: p.name, country: p.country }, state);
    const count = state.rating.disciplines[h.gender + ':' + h.distance]?.[id]?.[4] ?? 0;
    return { ...p, event: h.gender + '/' + h.distance, returning: count > 0 };
  }));
  return {
    ...skaterMetrics(rows), newToDistance: skaterMetrics(rows.filter(p => !p.returning)),
    returning: skaterMetrics(rows.filter(p => p.returning)),
    byEvent: by(rows, p => p.event, skaterMetrics),
  };
}

function auxiliary(heats) {
  const rows = heats.flatMap(h => h.rows);
  const planned = Object.values(by(heats, h => h.key, group => group[0].smallQ)).reduce((a, b) => a + b, 0);
  return {
    // Sensitivity to sorting on the UI's total-advancement chip. Score
    // against the very same direct Q labels even when a time slot exists.
    directHitsByTotalProbability: sum(heats, h => {
      const picks = slotShares(h.rows.map(p => Math.min(1, p.p + (p.pSmall ?? 0))), h.k);
      return h.rows.reduce((hits, p, i) => hits + Number(p.y) * picks[i], 0);
    }),
    plannedSmallQ: planned, actualSmallQ: sum(rows, p => Number(p.q)),
    pickedSmallQHits: sum(rows, p => p.q ? p.qPick ?? 0 : 0),
    advancedByReferee: sum(rows, p => Number(p.adv)),
    directPicksAdv: sum(rows, p => p.adv ? p.pick : 0),
    directPicksTimed: sum(rows, p => p.q ? p.pick : 0),
    directPicksPenalizedOrDNF: sum(rows, p => p.status && p.status !== 'DNS' ? p.pick : 0),
  };
}

// The expected fraction of seats hit is the mean marginal probability
// of the K picks, irrespective of dependence. Never filter the main scores.
export function reliability(heats) {
  const groups = { atLeast80: [], below80: [] };
  for (const h of heats) {
    const expected = sum(h.rows, p => p.pick * p.p);
    groups[expected >= 0.8 * h.k ? 'atLeast80' : 'below80'].push({ ...h, expected });
  }
  const result = {};
  for (const [name, group] of Object.entries(groups)) {
    const { hits, slots, accuracy } = summarize(group);
    result[name] = { heats: group.length, hits, slots, accuracy,
      expectedRate: slots ? sum(group, h => h.expected) / slots : null };
  }
  return result;
}

export function summary(heats, state) {
  const q = heats.filter(h => !h.final), finals = heats.filter(h => h.final);
  return {
    all: summarize(heats), direct: summarize(q), podium: summarize(finals),
    medalOrder: [0, 1, 2].map(i => sum(finals, h => h.orderedHits[i])),
    china: { direct: china(q, state), podium: china(finals, state) },
    auxiliary: auxiliary(q),
    reliability: { direct: reliability(q), podium: reliability(finals) },
    byK: by(q, h => h.k, summarize),
    byRound: by(q, h => h.session + '/' + h.round, summarize),
    byEvent: by(heats, h => h.gender + '/' + h.distance, g => ({
      direct: summarize(g.filter(h => !h.final)), podium: summarize(g.filter(h => h.final)),
    })),
  };
}

export function reportScores(heats, state) {
  return {
    overall: summary(heats, state),
    development: summary(heats.filter(h => ['vancouver', 'montreal', 'seoul'].includes(h.station)), state),
    evaluation: summary(heats.filter(h => ['shanghai', 'beijing'].includes(h.station)), state),
    stations: by(heats, h => h.station, g => summary(g, state)),
  };
}

// Paired, round-block bootstrap, stratified by meet. No assumption that
// heats from the same round are independent. Intervals describe replay
// variability on these meets, not a guarantee for a different season.
export function paired(base, candidate, repeats = 2000) {
  if (candidate.length !== base.length) throw new Error('Different heat counts');
  let seed = 1701;
  const meetings = new Map();
  let gains = 0, losses = 0;
  for (const [i, h] of candidate.entries()) {
    const old = base[i];
    const sameField = h.rows.length === old.rows.length && h.rows.every((p, j) =>
      p.id === old.rows[j].id && p.y === old.rows[j].y);
    if (old.id !== h.id || h.k !== old.k || h.key !== old.key || h.station !== old.station || !sameField) {
      throw new Error('Unpaired heat ' + h.id);
    }
    const delta = h.hits - old.hits;
    gains += Math.max(0, delta);
    losses += Math.max(0, -delta);
    if (!meetings.has(h.station)) meetings.set(h.station, new Map());
    const rounds = meetings.get(h.station);
    if (!rounds.has(h.key)) rounds.set(h.key, { delta: 0, k: 0 });
    rounds.get(h.key).delta += delta;
    rounds.get(h.key).k += h.k;
  }
  if (!base.length) return null;
  const strata = [...meetings.values()].map(m => [...m.values()]);
  const draws = [];
  for (let i = 0; i < repeats; i++) {
    let hits = 0, k = 0;
    for (const rounds of strata) {
      for (let j = 0; j < rounds.length; j++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const r = rounds[Math.floor(rounds.length * seed / 4294967296)];
        hits += r.delta;
        k += r.k;
      }
    }
    draws.push(hits / k);
  }
  draws.sort((a, b) => a - b);
  return { gains, losses, delta: gains - losses,
    interval95: [draws[Math.floor(0.025 * repeats)], draws[Math.floor(0.975 * repeats)]] };
}

export function comparison(baseline, candidate, state) {
  const deltas = {};
  for (const [field, stations] of Object.entries({
    overall: null, development: ['vancouver', 'montreal', 'seoul'], evaluation: ['shanghai', 'beijing'],
  })) {
    deltas[field] = {};
    for (const metric of ['all', 'direct', 'podium']) {
      const take = h => (!stations || stations.includes(h.station)) &&
        (metric === 'all' || h.final === (metric === 'podium'));
      deltas[field][metric] = paired(baseline.filter(take), candidate.filter(take));
    }
  }
  return { v2: reportScores(baseline, state), current: reportScores(candidate, state), paired: deltas };
}
