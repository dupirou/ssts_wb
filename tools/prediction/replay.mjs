import { isForecastResult } from '../../src/forecast-archive.mjs';
import { observationTime, scheduleStart } from '../../src/prediction/slot-observations.mjs';
import { parseQualificationRule } from '../../src/prediction/live-heat.mjs';
import { forecastRound } from '../../src/private-analysis.mjs';
import { readAsset, requiredAsset } from '../forecast-data.mjs';
import { scoreHeat, slotShares } from './metrics.mjs';

// Active-field replay, with an optional sensitivity run retaining unknown DNS.
// No result rows, finishing order, lap times or qualification codes reach the model.
export function startList(heat, cutoff, keepDNS = false) {
  const participants = heat.participants.filter(p => keepDNS || p.result !== 'DNS').map(({
    athlete_id, official_skater_id, name, name_latin, country, starting_position,
  }) => ({ athlete_id, official_skater_id, name, name_latin, country, starting_position }))
    .sort((a, b) => (a.starting_position ?? Infinity) - (b.starting_position ?? Infinity) ||
      a.athlete_id.localeCompare(b.athlete_id));
  return { ...heat, evidence: 'official_start_list', result_status: null,
    source_start: new Date(cutoff).toISOString(), participants };
}

export async function* seasonRounds({ until, keepDNS = false } = {}) {
  const calendar = await requiredAsset('/data/calendar.json');
  const state = await requiredAsset('/data/prediction_state.json');
  const stations = [], sets = [];
  for (const station of calendar.stations.slice().sort((a, b) => a.date_start.localeCompare(b.date_start))) {
    if (until && station.date_start > until) break;
    const snapshot = await requiredAsset('/data/competitions/' + station.id + '/rounds.json');
    const heats = snapshot.items.filter(h => h.format === 'individual' && isForecastResult(h));
    if (!heats.length) continue;
    const schedule = await requiredAsset('/data/' + station.id + '.json');
    const entries = new Map(schedule.entries.map(e => [e.round_key, e]));
    const items = heats.map(h => {
      const time = observationTime(h, entries.get(h.round_key));
      if (!h.round_key || !Number.isFinite(time)) throw new Error('Missing cutoff for ' + h.id);
      return { ...h, source_start: new Date(time).toISOString() };
    }).sort((a, b) => a.source_start.localeCompare(b.source_start) || a.heat_number - b.heat_number);
    const relays = snapshot.items.filter(h => h.format === 'relay' && isForecastResult(h));
    const rounds = new Map();
    for (const h of items) {
      if (!rounds.has(h.round_key)) rounds.set(h.round_key, []);
      rounds.get(h.round_key).push(h);
    }
    for (const [key, results] of rounds) {
      if (until && key.slice(0, 10) > until) continue;
      const entry = entries.get(key);
      const cutoff = Math.min(scheduleStart(entry) || Infinity, Date.parse(results[0].source_start));
      if (Date.parse(state.through_timestamp_utc) >= cutoff) throw new Error('Future model state at ' + key);
      const before = items.filter(h => h.round_key !== key && Date.parse(h.source_start) < cutoff);
      for (const h of relays) if (observationTime(h, entries.get(h.round_key)) < cutoff) before.push(h);
      const pending = results.map(h => startList(h, cutoff, keepDNS));
      const context = {
        calendar, state, stations: [...stations, station], sets: [...sets, { items: [...before, ...pending] }],
        read: requiredAsset, optional: readAsset, today: key.slice(0, 10),
      };
      yield { station, key, cutoff, context, results, qualification: entry?.qualification, rule: entry?.qualification?.code };
    }
    stations.push(station);
    sets.push({ items });
  }
}

function medalWinner(p) {
  return !p.penalty && !['PEN', 'DNF', 'DNS', 'YC', 'RC', 'DQ'].includes(p.result) &&
    Number.isInteger(p.rank) && p.rank >= 1 && p.rank <= 3;
}

export function scoreRound({ station, key, rule, results }, forecasts) {
  const groups = new Map(forecasts.map(g => [g.id, g]));
  const scores = [];
  const [, session, gender, distance, round] = key.split('/');
  const final = round === 'final';
  const plan = parseQualificationRule(rule);
  const k = final ? 3 : plan.big_q;
  if (!(k > 0)) throw new Error('Missing pre-race rule ' + key);
  const smallQ = plan.small_q_planned;
  for (const h of results) {
    if (final && h.group !== 'A') continue;
    const group = groups.get(h.id);
    if (!group || (!final && group.qualificationRule.big_q !== k)) throw new Error('Unscored heat ' + h.id);
    const forecast = new Map(group.people.map(f => [f.id, f]));
    const rows = h.participants.filter(p => p.result !== 'DNS' || forecast.has(p.athlete_id)).map(p => {
      const f = forecast.get(p.athlete_id);
      if (!f) throw new Error('Incomplete lineup ' + h.id);
      const probability = final ? f.medals.reduce((a, b) => a + b, 0) : f.direct;
      return {
        id: p.athlete_id, official: p.official_skater_id, name: p.name_latin || p.name, country: p.country,
        y: final ? medalWinner(p) : ['Q', 'QA'].includes(p.qualification), p: probability,
        q: ['q', 'qA'].includes(p.qualification), adv: ['ADV', 'ADVA'].includes(p.qualification),
        pSmall: f.smallQ ?? 0, incident: f.incident, podium: f.medals, rank: medalWinner(p) ? p.rank : null,
        status: p.penalty?.code ?? (['DNS', 'DNF', 'PEN', 'DQ', 'YC', 'RC'].includes(p.result) ? p.result : null),
      };
    });
    if (forecast.size !== rows.length) throw new Error('Unexpected lineup ' + h.id);
    const score = scoreHeat(rows, k);
    if (final) {
      // Gold/silver/bronze are secondary. Rank the same podium picks by
      // descending podium probability, splitting equal scores across positions.
      score.orderedHits = [0, 1, 2].map(rank => {
        const probs = score.rows.map(p => p.p);
        const a = slotShares(probs, rank), b = slotShares(probs, rank + 1);
        return score.rows.reduce((sum, p, i) => sum + (p.rank === rank + 1 ? b[i] - a[i] : 0), 0);
      });
    }
    scores.push({ station: station.id, key, id: h.id, session, gender, distance: Number(distance), round,
      final, smallQ, ...score });
  }
  if (smallQ) {
    const rows = scores.flatMap(s => s.rows);
    const picks = slotShares(rows.map(p => p.pSmall), smallQ);
    rows.forEach((p, i) => { p.qPick = picks[i]; });
  }
  return scores;
}

// The season ablation varies only the pre-meet evidence. Keep this station's
// official results and give every variant the same published K as the main run.
export function replayInputs(round, { resetHistory, publishedRules } = {}) {
  const { context, station, key } = round;
  const rule = publishedRules?.get(key) ?? round.rule;
  const inputs = { ...context };
  if (resetHistory) {
    inputs.stations = [station];
    inputs.sets = context.sets.slice(-1);
  }
  if (rule !== round.rule) {
    inputs.optional = async path => {
      const data = await context.optional(path);
      if (path !== '/data/' + station.id + '.json') return data;
      return { ...data, entries: data.entries.map(e => e.round_key !== key ? e :
        { ...e, qualification: { ...e.qualification, code: rule } }) };
    };
  }
  return { ...round, rule, context: inputs };
}

export async function replay(options = {}) {
  const scores = [];
  for await (const source of seasonRounds(options)) {
    if (source.results.every(h => h.round === 'final' && h.group !== 'A')) continue;
    const round = replayInputs(source, options);
    const { gender, distance_m } = round.results[0];
    const forecasts = await forecastRound({ ...round.context, ...options.context }, gender, distance_m, round.key);
    scores.push(...scoreRound(round, forecasts));
  }
  return scores;
}
