import { isCleanFinisher } from '../../src/prediction/rating.mjs';
import { SlotHistory, stageOf, verifiedLaps } from '../../src/prediction/slot-history.mjs';
import { slotTerms, medalTerms, designRow, slotFeatures, priorScore } from '../../src/prediction/slot-features.mjs';
import { comparisons, fitPrior } from './prior.mjs';
import { minimize } from './optimize.mjs';
import { historicalEvents, currentEvents, juniorEvents } from './events.mjs';

const defaults = {
  slot: { anchor: 0.45, ridge: 130, temperature: 1.07 },
  medal: { anchor: 0.28, ridge: 175, temperature: 1 },
};

// A delayed heat may not have started when the next round was scheduled.
// Permanently ingest complete rounds once. For a partially available round,
// calculate pace against only the earlier heats on a disposable copy.
function observations(event, history, prior) {
  const rounds = event.rounds.map(heats => {
    const times = heats.map(h => h.time);
    if (!times.every(Number.isFinite)) throw new Error('Missing heat clock in ' + event.id);
    const first = Math.min(...times);
    const cutoff = Math.min(first, ...heats.map(h => h.scheduled).filter(Number.isFinite));
    return { heats, first, last: Math.max(...times), cutoff };
  }).sort((a, b) => a.first - b.first);
  let observed = 0;
  function before(cutoff) {
    while (observed < rounds.length && rounds[observed].last < cutoff) {
      history.observeRound(rounds[observed++].heats, prior);
    }
    if (observed === rounds.length || rounds[observed].first >= cutoff) return history;
    const partial = Object.assign(new SlotHistory(), structuredClone(history));
    for (let i = observed; i < rounds.length && rounds[i].first < cutoff; i++) {
      partial.observeRound(rounds[i].heats.filter(h => h.time < cutoff), prior);
    }
    return partial;
  }
  return { before, targets: rounds.slice().sort((a, b) => a.cutoff - b.cutoff) };
}

// An auxiliary *target*, read only after building the pre-race inputs.
// A 500 m sprint rewards a clean launch. Longer races reward late speed.
export function segmentTime(row) {
  const laps = verifiedLaps(row);
  if (!laps || !isCleanFinisher(row)) return null;
  const segment = row.distance_m === 500 ? laps.slice(0, 2) : laps.slice(-4);
  return Math.round(1000 * segment.reduce((sum, t) => sum + t, 0));
}

export function observeEvent(event, history, prior, samples) {
  history.beginEvent(event.season, event.relays);
  const { before, targets } = observations(event, history, prior);
  for (const { heats: round, cutoff } of targets) {
    const snapshot = before(cutoff);
    const start = new Date(cutoff).toISOString();
    for (const h of round) {
      const rows = h.rows.filter(p => p.status !== 'DNS');
      if (h.group === 'B' || rows.length < 2) continue;
      const field = rows.map(p => ({ ...p, start_time_utc: start }));
      const inputs = slotFeatures(field, { ...h, count: round.length }, snapshot, prior);
      const k = h.group === 'A' ? 3 : h.k;
      if (!k) continue;
      // In older years some seat counts were inferred from the results.
      // K only truncates the supervised target, never the feature vector.
      samples.push({
        stage: stageOf(rows[0]), k, event: event.id, heat: h.id,
        people: rows.map((p, i) => ({
          f: inputs[i],
          rank: isCleanFinisher(p) ? p.rank : null, time: p.time_s, status: p.status, segment: segmentTime(p),
          hit: h.group === 'A' ? isCleanFinisher(p) && p.rank <= 3 : p.qual_type === 'Q',
        })),
      });
    }
  }
  before(Infinity);
}

// Partial ranking likelihood among clean finishers. In the direct-Q fit,
// downweight a non-qualifier finishing far behind, and use a penalty or DNF
// as weak evidence of missing Q. Neither gets an invented finishing place.
// An advancement by the referee says little about relative speed, so carries
// no such evidence. Outcomes are available only in past *training* races.
export function trainingField(people, medal) {
  let fastest = Infinity;
  for (const p of people) if (p.rank != null && p.time > 0) fastest = Math.min(fastest, p.time);
  const ranked = [], censored = [];
  for (const person of people) {
    const { rank, status, time, hit } = person;
    if (rank == null) {
      if (!medal && status !== 'ADV') censored.push({ person, weight: 0.4 });
    } else if (!medal && !hit && (!(time > 0) || time - fastest > 2.2)) {
      censored.push({ person, weight: 0.25 });
    } else {
      ranked.push({ person, weight: 1 });
    }
  }
  ranked.sort((a, b) => a.person.rank - b.person.rank);
  return ranked.concat(censored);
}

// Most gates are off for any given race. Retain only nonzero entries in
// their original order so the optimizer and the dense live score agree.
function sparseRow(row) {
  const index = [], value = [];
  for (let i = 0; i < row.length; i++) {
    if (row[i] === 0) continue;
    index.push(i);
    value.push(row[i]);
  }
  return { index: Uint16Array.from(index), value: Float64Array.from(value) };
}

function appendRaces(races, samples, head, anchor) {
  const medal = head === 'medal';
  const terms = medal ? medalTerms : slotTerms;
  for (const sample of samples) {
    const weight = medal ? ({ final: 1, semi: 0.25, quarter: 0.1 }[sample.stage] ?? 0) : 1;
    if (!weight) continue;
    const field = trainingField(sample.people, medal);
    if (field.length < 2 || field[0].weight !== 1) continue;
    const x = field.map(r => sparseRow(designRow(r.person.f, terms)));
    const offset = Float64Array.from(field, r => priorScore(r.person.f) * anchor + Math.log(r.weight));
    const ranks = field.map(r => r.weight === 1 ? r.person.rank : null);
    // Finals are scarce. In the medal fit only, share a fraction of each
    // *past* heat's weight with its segment order. Preserve equal times as
    // ties and retain the full finish-order weight when coverage is sparse.
    const timed = medal ? field.map((r, i) => ({ time: r.person.segment, i }))
      .filter(r => r.time > 0).sort((a, b) => a.time - b.time) : [];
    const share = timed.length < 3 ? 0 : sample.stage === 'final' ? 0.18 : 0.4;
    if (share) {
      const n = timed.length;
      races.push({ n, k: sample.k, weight: weight * share, scores: new Float64Array(n), grads: new Float64Array(n),
        x: timed.map(r => x[r.i]), offset: timed.map(r => offset[r.i]), ranks: timed.map(r => r.time) });
    }
    const n = ranks.length;
    races.push({ offset, x, ranks, scores: new Float64Array(n), grads: new Float64Array(n),
      n, k: sample.k, weight: weight * (1 - share) });
  }
}

// A top-K partial Plackett–Luce likelihood. Censored rows only enter the
// denominator, and tied finishers share a risk set regardless of input order.
function fitRaces(races, head, { anchor, ridge, temperature }) {
  const terms = head === 'medal' ? medalTerms : slotTerms;
  const weights = minimize(terms.length, (beta, gradient) => {
    let loss = 0;
    for (const { x, offset, ranks, scores, grads, k, weight, n } of races) {
      for (let i = 0; i < n; i++) {
        const { index, value } = x[i];
        let score = offset[i];
        for (let j = 0; j < index.length; j++) score += beta[index[j]] * value[j];
        scores[i] = score;
        grads[i] = 0;
      }
      for (let a = 0; a < k && a < n - 1 && ranks[a] != null;) {
        let b = a + 1, max = scores[a];
        while (b < n && ranks[b] === ranks[a]) b++;
        if (b === n) break;
        for (let i = a + 1; i < n; i++) max = Math.max(max, scores[i]);
        let sum = 0;
        for (let i = a; i < n; i++) sum += Math.exp(scores[i] - max);
        const logDen = max + Math.log(sum);
        for (let i = a; i < b; i++) {
          loss += weight * (logDen - scores[i]);
          grads[i] -= weight;
        }
        for (let i = a; i < n; i++) grads[i] += weight * (b - a) * Math.exp(scores[i] - logDen);
        a = b;
      }
      for (let i = 0; i < n; i++) {
        const { index, value } = x[i], residual = grads[i];
        for (let j = 0; j < index.length; j++) gradient[index[j]] += residual * value[j];
      }
    }
    return loss;
  }, ridge);
  return { anchor, temperature, weights: Array.from(weights, x => Math.round(x * 1e7) / 1e7) };
}

export function fitSlots(samples, head, options = defaults[head]) {
  const races = [];
  appendRaces(races, samples, head, options.anchor);
  return fitRaces(races, head, options);
}

function nextDay(day) {
  return new Date(Date.parse(day) + 86400000).toISOString().slice(0, 10);
}

export async function train({ until = '2026-12-06', onEvent, supplement = true, junior = true, options = defaults } = {}) {
  const old = [...historicalEvents()].filter(e => !e.partial);
  if (until < old.at(-1).end) throw new Error('The Milan training window is incomplete');
  const recent = [];
  for await (const e of currentEvents(until, supplement)) {
    if (e.end <= until) recent.push(e);
  }
  const priorData = [];
  const youth = junior ? [...juniorEvents()].filter(e => e.end <= until).sort((a, b) => a.end.localeCompare(b.end)) : [];
  const samples = [];
  let history = new SlotHistory();
  const admitJuniors = before => {
    while (youth.length && youth[0].end < before) priorData.push(comparisons(youth.shift()));
  };
  // The strength feature in a training row is itself an out-of-time fit.
  for (const event of old) {
    admitJuniors(event.start);
    const prior = fitPrior(priorData, event.start, event.season);
    onEvent?.(event, prior, history, samples);
    observeEvent(event, history, prior, samples);
    priorData.push(comparisons(event));
  }
  const base = history.checkpoint();
  history = new SlotHistory(base);
  const checkpoints = [];
  const season = recent[0]?.season ?? '2026/27';
  const races = { slot: [], medal: [] };
  let lastFit, fittedCount = 0;
  const checkpoint = () => {
    const through = priorData.reduce((max, e) => max < e.end ? e.end : max, '');
    const day = nextDay(through);
    const prior = fitPrior(priorData, day, season);
    // Junior-only updates affect the prior, but have no senior head samples.
    if (!lastFit || fittedCount !== samples.length) {
      const added = samples.slice(fittedCount);
      lastFit = {};
      for (const head of ['slot', 'medal']) {
        appendRaces(races[head], added, head, options[head].anchor);
        lastFit[head] = fitRaces(races[head], head, options[head]);
      }
      fittedCount = samples.length;
    }
    checkpoints.push({ through, prior, ...lastFit });
    return prior;
  };
  let prior = checkpoint();
  for (const event of recent) {
    const before = priorData.length;
    admitJuniors(event.start);
    if (priorData.length !== before) prior = checkpoint();
    onEvent?.(event, prior, history, samples);
    observeEvent(event, history, prior, samples);
    priorData.push(comparisons(event));
    prior = checkpoint();
  }
  if (youth.length) {
    admitJuniors(nextDay(until));
    checkpoint();
  }
  return { baseThrough: old.at(-1).end, base, checkpoints };
}
