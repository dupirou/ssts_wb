/**
 * Rolling evidence used by the pre-race model. Only observeRound reads results.
 * Its unit of ingestion is a completed round, not a start-list row or an
 * individual heat. A skater can therefore never learn from the target field.
 */
import { federationCode, isCleanFinisher } from './rating.mjs';

const dayMs = 86400000;
const clamp = (x, max = 2) => Math.max(-max, Math.min(max, x));
const total = a => a.reduce((s, x) => s + x, 0);
const mean = a => total(a) / Math.max(a.length, 1);
const known = x => Number.isFinite(x);
const median = values => {
  const v = values.slice().sort((a, b) => a - b);
  return v.length ? (v[Math.floor(v.length / 2)] + v[Math.floor((v.length - 1) / 2)]) / 2 : 0;
};

// Positive = faster. Ties and missing times have no directional advantage.
function relative(times, x) {
  if (!known(x) || !times.length) return null;
  let sum = 0;
  for (let i = 0; i < times.length; i++) sum += Math.sign(times[i] - x);
  return sum / times.length;
}

export function laneAdvantage(row, size) {
  const p = row.starting_position;
  return size > 1 && p > 0 ? clamp((size + 1 - 2 * p) / (size - 1), 1.5) : 0;
}

const laneScale = { 500: 0.8, 1000: 0.18, 1500: 0.08 };

export function laneEffect(distance, lane) {
  return laneScale[distance] * lane;
}

// These identifiers changed at World Tour #4 in 2025/26. Only pairs
// sharing the same Swiss Timing UPID in ISU C32A start lists are linked.
// Keep this local to the model so that the public IDs and V2 are unchanged.
const earlierIds = new Map([
  ['skr-7049', 'skr-7050'], ['skr-5890', 'skr-5891'], ['skr-21012', 'skr-1312'],
  ['skr-4633', 'skr-4634'], ['skr-19363', 'skr-319'], ['skr-5461', 'skr-5462'],
  ['skr-17650', 'skr-1976'],
]);

export function slotId(id) {
  return earlierIds.get(id) ?? id;
}

export function strengthAt(row, prior) {
  const team = row.gender + ':' + federationCode(row.country, row.athlete_id);
  const id = row.gender + ':' + slotId(row.athlete_id);
  const index = row.distance_m / 500 - 1;
  const country = prior.teams[team];
  const pooled = Array.isArray(country) ? country[index] : country;
  return (prior.athletes[id]?.[index] ?? 0) + (pooled ?? 0);
}

export function stageOf(row) {
  if (row.session_type === 'REPECHAGE') return 'rep';
  if (row.round === 'final') return 'final';
  if (row.round === 'semifinal') return 'semi';
  if (row.round === 'quarterfinal' && row.distance_m !== 1500) return 'quarter';
  return 'qual';
}

// Put the same place against an early field and against finalists on
// different scales. Coefficients on this index are estimated from past races.
function level(row, group) {
  switch (stageOf(row)) {
    case 'rep': return row.round === 'semifinal' ? -0.1 : -0.5;
    case 'quarter': return 1;
    case 'semi': return 1.55;
    case 'final': return group === 'A' ? 2 : 1.4;
    default: return row.round === 'preliminaries' ||
      (row.distance_m === 1500 && row.round === 'heats') ? -0.9 : 0.25;
  }
}

export function verifiedLaps(row) {
  const laps = row.lap_times_s;
  if (row.status !== 'OK' || !(row.time_s > 0) || !Array.isArray(laps) ||
      laps.length !== ({ 500: 5, 1000: 9, 1500: 14 })[row.distance_m] ||
      !laps.every(x => known(x) && x > 0) || Math.abs(total(laps) - row.time_s) >= 0.25) return null;
  return laps;
}

function timesOf(row) {
  if (row.status !== 'OK' || !(row.time_s > 0)) return {};
  const t = { time: row.time_s };
  if (row.last_four_seconds > 0) t.end = row.last_four_seconds;
  if (row.opening_split_s > 0) t.start = row.opening_split_s;
  const laps = verifiedLaps(row);
  if (!laps) return t;
  let a = Infinity, b = Infinity, c = Infinity;
  for (let j = 1; j < laps.length; j++) {
    const x = laps[j];
    if (x < a) { c = b; b = a; a = x; }
    else if (x < b) { c = b; b = x; }
    else if (x < c) c = x;
  }
  t.start = laps[0];
  t.two = laps[0] + laps[1];
  t.end = total(laps.slice(-4));
  t.penultimate = laps.at(-2);
  t.lastTwo = t.penultimate + laps.at(-1);
  t.peak = a;
  t.best = (a + b + c) / 3;
  t.laps = laps;
  return t;
}

// Compare each earlier result to the field as rated before its own meet.
// Keep that baseline fixed even when a later meet has updated estimates.
function competition(group, prior) {
  const n = group.length;
  if (!n || !prior) return;
  const values = group.map(({ row }) => strengthAt(row, prior));
  const scores = group.map(({ row }, i) => values[i] + laneEffect(row.distance_m, laneAdvantage(row, n)));
  const high = Math.max(...values), sum = total(values), norm = total(scores.map(Math.exp));
  for (const [i, { observation: obs, row }] of group.entries()) {
    const score = scores[i];
    const expectation = Math.exp(score) / norm;
    obs.strongest = high;
    obs.opponents = n > 1 ? (sum - values[i]) / (n - 1) : 0;
    obs.winDelta = Number(isCleanFinisher(row) && row.rank === 1) - expectation;
    const predicted = -relative(scores, score);
    obs.upset = ((obs.rank ?? 0) - predicted) ** 2;
    if (!isCleanFinisher(row)) continue;
    // Actual minus expected pairwise wins against ranked opponents.
    let residual = 0, pairs = 0, closeness = 0;
    for (const [j, opponent] of group.entries()) {
      if (i === j) continue;
      const predictedMargin = Math.tanh((score - scores[j]) / 2);
      closeness += 1 - predictedMargin ** 2;
      if (!isCleanFinisher(opponent.row)) continue;
      residual += Math.sign(opponent.row.rank - row.rank) - predictedMargin;
      pairs++;
    }
    obs.surprise = residual / Math.max(1, pairs);
    obs.cleanWinDelta = obs.winDelta;
    obs.distanceDelta = obs.surprise * Math.sign(row.distance_m - 1000);
    obs.closeDelta = obs.surprise * closeness / Math.max(1, n - 1);
  }
}

function profileRound(heats, prior) {
  const groups = heats.map(h => h.rows.filter(r => r.status !== 'DNS').map(row => ({
    row, level: level(row, h.group), t: timesOf(row),
  })));
  const round = groups.flat();
  const times = (list, k) => list.map(p => p.t[k]).filter(known);
  const field = {};
  for (const key of ['time', 'end', 'peak', 'best', 'penultimate', 'start', 'two', 'lastTwo']) {
    field[key] = times(round, key);
  }

  for (const group of groups) {
    const n = group.length;
    const overall = times(group, 'time'), two = times(group, 'two'), start = times(group, 'start');
    const splits = group.map(({ t }) => {
      let elapsed = 0;
      return t.laps?.map(x => (elapsed += x));
    });
    const lead = splits.find(Boolean)?.map((_, j) => splits.map(a => a?.[j]).filter(known));
    const middle = median(overall);
    for (const [i, p] of group.entries()) {
      const { row, t } = p;
      const d = row.distance_m;
      const rank = isCleanFinisher(row) && n > 1 ? (n + 1 - 2 * row.rank) / (n - 1) : null;
      const lane = laneAdvantage(row, n);
      const closing = relative(field.end, t.end);
      const pace = relative(field.time, t.time);
      const adj = row.gender === 'women' ? 1.05 : 1;
      const track = d === 1500 ? closing ?? pace : pace;
      const positions = splits[i]?.map((time, j) => relative(lead[j], time));
      const q = row.qual_type;
      p.observation = {
        lane, rank, track, closing, pace,
        time: t.time, reciprocal: rank == null ? 0 : 1 / row.rank,
        first: relative(start, t.start),
        acceleration: d === 500 ? relative(field.two, t.two) : relative(field.lastTwo, t.lastTwo),
        grade: p.level, form: p.level + (rank ?? 0),
        win: rank == null ? null : Number(row.rank === 1),
        success: rank == null ? null : Number(row.round === 'final' ? row.rank <= 3 : q === 'Q'),
        incident: Number(row.is_incident || ['YC', 'RC', 'PEN', 'DNF'].includes(row.status)),
        margin: t.time ? clamp((middle - t.time) / 0.3) : null,
        best: relative(field.best, t.best), peak: relative(field.peak, t.peak),
        late: relative(field.penultimate, t.penultimate), kick: relative(field.lastTwo, t.lastTwo),
        speed: t.best ? clamp(((d === 500 ? 8.5 : 8.7) * adj - t.best) / 0.35) : null,
        finish: t.lastTwo ? clamp((8.7 * adj - t.lastTwo / 2) / 0.4) : null,
        launch: d === 500 && t.start ? clamp((7 * adj - t.start) / 0.25) : null,
        start: relative(field.start, t.start), firstTwo: relative(two, t.two),
        front: positions ? mean(positions) : null,
        opening: positions?.[0],
        direct: Number(q === 'Q'), timed: Number(q === 'q'), advanced: Number(q === 'ADV'),
        rep: Number(row.session_type === 'REPECHAGE'),
        viaRep: row.session_type === 'REPECHAGE' && row.round === 'semifinal' && ['Q', 'q', 'ADV'].includes(q),
      };
    }
    competition(group, prior);
  }
  return round;
}

// For each statistic keep a discounted numerator and its own observation
// count. Missing splits are not treated as slow laps or zero-second laps.
const deviations = ' winDelta cleanWinDelta surprise distanceDelta closeDelta';
const windows = {
  distance: [0.925, 2, 'form rank incident win margin front opening best speed finish launch track late'],
  career: [0.953, 3, 'form win success best peak late pace'],
  team: [0.986, 10, 'form rank'],
  season: [0.95, 1, 'form front firstTwo pace first' + deviations],
  current: [0.93, 1.3, 'form win first firstTwo late' + deviations],
  meet: [0.92, 0.9, 'track best firstTwo form first upset' + deviations],
  event: [1, 0.4, 'form track'],
};
const specs = Object.entries(windows).map(([type, [decay, prior, cols]]) =>
  ({ type, decay, prior, keys: cols.split(' ') }));

function identifiers(row, instance) {
  const id = row.gender + ':' + slotId(row.athlete_id);
  const disc = id + ':' + row.distance_m;
  return {
    distance: disc, career: id, team: row.gender + ':' + federationCode(row.country, row.athlete_id),
    season: disc, current: id, meet: id, event: disc + ':' + instance,
  };
}

// Keep separate evidence of selection and short recovery time. The absence
// of a line-up supplies neither evidence of a start nor a rest bonus.
function relayProfile(starts, before) {
  if (!starts || !Number.isFinite(before)) return {};
  const info = {};
  for (const { time, mixed } of starts) {
    if (!(time < before)) continue;
    const hrs = (before - time) / 3600000;
    const key = mixed ? 'mixed' : 'relay';
    const add = (name, value) => { info[key + name] = (info[key + name] ?? 0) + value; };
    add('Starts', 1);
    info[key + 'Selected'] = 1;
    add('Today', Number(hrs < 11));
    add('Recent', Math.exp(-hrs / 4));
    add('Quick', Math.exp(-hrs / 1.2));
  }
  return info;
}

export class SlotHistory {
  constructor(base = {}) {
    // Hydrate on write so a Worker request cannot mutate a shared checkpoint.
    this.base = base;
    this.data = Object.fromEntries(specs.map(({ type }) => [type, new Map()]));
    this.last = new Map();
    this.relays = new Map();
  }

  beginEvent(season, relays = []) {
    if (season !== this.season) {
      this.data.season.clear();
      this.data.current.clear();
      this.season = season;
    }
    this.data.event.clear();
    this.data.meet.clear();
    this.last.clear();
    this.relays.clear();
    for (const start of relays) {
      for (const id of new Set(start.ids.map(slotId))) {
        if (!this.relays.has(id)) this.relays.set(id, []);
        this.relays.get(id).push(start);
      }
    }
  }

  // A read-only feature lookup. Even if a caller passes a result row,
  // only identity and the pre-race clock are used here.
  profile(row, instance = 1) {
    const ids = identifiers(row, instance);
    const out = { prev: this.last.get(ids.event) ?? {},
      relays: relayProfile(this.relays.get(slotId(row.athlete_id)), Date.parse(row.start_time_utc)) };
    for (const { type, keys, prior } of specs) {
      const a = this.data[type].get(ids[type]) ?? this.base[type]?.[ids[type]];
      const values = { n: a?.[0] || 0 };
      if (a) {
        for (let j = 0; j < keys.length; j++) values[keys[j]] = a[2 + 2 * j] / (a[3 + 2 * j] + prior);
        values.days = Math.max(0, (Date.parse(row.start_time_utc) - a[1]) / dayMs) || 0;
      }
      out[type] = values;
    }
    return out;
  }

  observeRound(heats, prior) {
    if (!heats.length) return;
    const instance = heats[0].instance ?? 1;
    for (const { row, observation } of profileRound(heats, prior)) {
      const ids = identifiers(row, instance);
      const time = Date.parse(row.start_time_utc) || 0;
      this.last.set(ids.event, observation);
      for (const { type, keys, decay } of specs) {
        const key = ids[type], map = this.data[type];
        if (!map.has(key)) {
          const a = this.base[type]?.[key];
          map.set(key, a ? a.slice() : new Array(2 + 2 * keys.length).fill(0));
        }
        const a = map.get(key);
        a[0]++;
        a[1] = time;
        for (let j = 0; j < keys.length; j++) {
          const x = observation[keys[j]];
          a[2 + 2 * j] = decay * a[2 + 2 * j] + (known(x) ? x : 0);
          a[3 + 2 * j] = decay * a[3 + 2 * j] + Number(known(x));
        }
      }
    }
  }

  // Only long-term windows survive the boundary between seasons.
  checkpoint() {
    const out = {};
    for (const type of ['distance', 'career', 'team']) {
      out[type] = { ...this.base[type] };
      for (const [key, a] of this.data[type]) {
        out[type][key] = a.map(x => Math.round(x * 1e4) / 1e4);
      }
    }
    return out;
  }
}
