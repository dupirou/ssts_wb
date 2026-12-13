/**
 * Before each senior meet, fit one age-weighted Bradley–Terry model on
 * earlier results. Partial pooling lets a rookie borrow strength from
 * other distances, junior starts and the federation. This fit runs offline.
 */
import { federationCode, isCleanFinisher } from '../../src/prediction/rating.mjs';
import { laneAdvantage, laneEffect, slotId } from '../../src/prediction/slot-history.mjs';
import { minimize } from './optimize.mjs';

const distances = [500, 1000, 1500];
const round4 = x => Math.round(x * 1e4) / 1e4;

export function comparisons(event) {
  const heats = [];
  for (const round of event.rounds) {
    for (const h of round) {
      const active = h.rows.filter(p => p.status !== 'DNS');
      const rows = active.filter(isCleanFinisher).map(p => ({
        id: slotId(p.athlete_id),
        federation: federationCode(p.country, p.athlete_id),
        gender: p.gender, distance: p.distance_m, rank: p.rank, time: p.time_s,
        hit: h.group ? p.rank <= 3 : p.qual_type === 'Q',
        lane: laneEffect(p.distance_m, laneAdvantage(p, active.length)),
      }));
      if (rows.length < 2) continue;
      const quality = (event.junior ? 0.25 : 1) * (active[0].session_type === 'REPECHAGE' ? 0.85 : 1);
      heats.push({ rows, weight: 2 * quality / (active.length - 0.5) });
    }
  }
  return { heats, end: event.end, season: event.season, junior: !!event.junior };
}

// An ordering across the qualification boundary is more informative than
// a minor placing. A very large gap can also reflect a fall or an abandoned
// chase. Discount its influence on future strength, keeping every target.
function evidence(a, b, junior) {
  const placement = a.hit !== b.hit ? 1 : a.hit ? 0.75 : 0.6;
  if (junior) return placement;  // rank-only source in this fit
  const gap = a.time && b.time ? b.time - a.time : Infinity;
  return placement * (gap > 2.2 ? 0.5 : gap > 0.6 ? 1.3 : 1);
}

function teamFactors(country, gender, d, year) {
  const team = gender + ':' + country;
  return [
    ['team/' + team, 0.82], ['federation/' + country, 0.83],
    ['event/' + team + '/' + d, 0.28], ['squad/' + team + '/' + year, 0.28],
    ['roster/' + country + '/' + year, 0.2],
  ];
}

function athleteFactors(id, d, year, junior) {
  const discipline = id + '/' + d;
  // Center at the middle of the four-year cycle plus the current season.
  // A shrunk slope allows improvement and decline without extrapolating
  // one unusually strong meet into an unrestricted change in ability.
  const t = (Number(year.slice(0, 4)) - 2024) / 2;
  return [
    ['ath/' + id, 1.36], ['dist/' + discipline, 0.38],
    ['sprint/' + id, d === 500 ? 0.62 : d === 1500 ? -0.4 : 0],
    ['season/' + id + '/' + year, 0.5], ['year/' + discipline + '/' + year, 0.26],
    ['junior/' + id, junior ? 0.45 : 0],
    ['growth/' + id, 0.29 * t], ['trend/' + discipline, 0.21 * t],
  ];
}

export function fitPrior(history, date, season) {
  const indices = new Map(), countries = new Set(), skaters = new Set();
  const records = [], pairs = [];
  const cache = new Map();
  for (const [i, event] of history.entries()) {
    if (!(event.end < date)) throw new Error('Prior includes unfinished event');
    const days = (Date.parse(date) - Date.parse(event.end)) / 86400000;
    const years = Number(season.slice(0, 4)) - Number(event.season.slice(0, 4));
    // Most recency is measured in meets. Ease the time discount during the
    // off-season, where there are no observations for any of the skaters.
    const discount = Math.exp(-0.056 * (history.length - i) - 0.015 * days / 55 + 0.05 * years);
    for (const h of event.heats) {
      const start = records.length;
      for (const p of h.rows) {
        const id = p.gender + ':' + p.id;
        skaters.add(id);
        countries.add(p.federation);
        const key = [id, p.federation, p.distance, event.season, event.junior].join('/');
        if (!cache.has(key)) cache.set(key, [
          ...teamFactors(p.federation, p.gender, p.distance, event.season),
          ...athleteFactors(id, p.distance, event.season, event.junior),
        ]);
        records.push({ lane: p.lane, features: cache.get(key) });
      }
      for (let j = 0; j < h.rows.length; j++) {
        const a = h.rows[j];
        for (let k = 0; k < h.rows.length; k++) {
          const b = h.rows[k];
          if (a.rank < b.rank) {
            pairs.push([start + j, start + k, h.weight * discount * evidence(a, b, event.junior)]);
          }
        }
      }
    }
  }

  // Contiguous sparse design and pair lists avoid allocations in the solver.
  const width = records[0]?.features.length ?? 0;
  const index = new Int32Array(records.length * width), value = new Float64Array(index.length);
  const scores = new Float64Array(records.length), grad = new Float64Array(records.length);
  const lanes = Float64Array.from(records, p => p.lane);
  const wins = Int32Array.from(pairs, p => p[0]), losses = Int32Array.from(pairs, p => p[1]);
  const weights = Float64Array.from(pairs, p => p[2]);
  let col = 0;
  for (const r of records) for (const [key, scale] of r.features) {
    if (!indices.has(key)) indices.set(key, indices.size);
    index[col] = indices.get(key);
    value[col++] = scale;
  }
  const theta = minimize(indices.size, (x, g) => {
    let loss = 0;
    grad.fill(0);
    for (let i = 0, k = 0; i < scores.length; i++) {
      let s = lanes[i];
      for (let j = 0; j < width; j++, k++) s += x[index[k]] * value[k];
      scores[i] = s;
    }
    for (let k = 0; k < weights.length; k++) {
      const i = wins[k], j = losses[k];
      const odds = Math.exp(scores[j] - scores[i]);
      const v = weights[k] * odds / (1 + odds);
      grad[i] -= v;
      grad[j] += v;
      loss += weights[k] * Math.log1p(odds);
    }
    for (let i = 0, k = 0; i < scores.length; i++) {
      for (let j = 0; j < width; j++, k++) g[index[k]] += grad[i] * value[k];
    }
    return loss;
  }, 0.7, { tolerance: 1e-8 });

  const project = terms => round4(terms.reduce((s, [key, scale]) => s + (theta[indices.get(key)] ?? 0) * scale, 0));
  const teams = {}, athletes = {};
  for (const country of countries) for (const gender of ['men', 'women']) {
    teams[gender + ':' + country] = distances.map(d => project(teamFactors(country, gender, d, season)));
  }
  for (const id of skaters) athletes[id] = distances.map(d => project(athleteFactors(id, d, season, false)));
  return { teams, athletes };
}
