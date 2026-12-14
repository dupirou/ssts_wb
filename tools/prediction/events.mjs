import { readFileSync } from 'node:fs';
import { completeMontreal } from './protocol.mjs';
import { isForecastResult } from '../../src/forecast-archive.mjs';
import { normalizeLiveHeatRows, parseQualificationRule } from '../../src/prediction/live-heat.mjs';
import { distinctHeats, observedRows, observationTime, relayStarts, scheduleStart } from '../../src/prediction/slot-observations.mjs';
import { requiredAsset } from '../forecast-data.mjs';

const relayArchive = JSON.parse(readFileSync(new URL('./relay-history.json', import.meta.url), 'utf8'));

function readHistory(file) {
  return JSON.parse(readFileSync(new URL('../../data/heats/' + file, import.meta.url), 'utf8'));
}

// Junior results only inform the pre-meet prior. They are never senior
// training targets, and are admitted after their entire event has ended.
export function* juniorEvents() {
  const read = file => JSON.parse(readFileSync(new URL('../../data/quota_roster/junior/' + file, import.meta.url), 'utf8'));
  for (const m of read('events.json').items) {
    if (!m.heat_count || m.date_start < '2022-07-01') continue;
    const e = read(m.file);
    const rounds = e.heats.map(h => [{
      group: h.round === 'final' ? 'A' : null,
      rows: h.participants.map(p => ({
        athlete_id: p.athlete_id, gender: h.gender, country: p.country, distance_m: h.distance_m,
        session_type: h.session_type, starting_position: p.lane, rank: p.rank,
        status: p.qualification_code?.startsWith('ADV') ? 'ADV' : p.status,
        qual_type: ['Q', 'QA'].includes(p.qualification_code) ? 'Q' : null,
      })),
    }]);
    yield { id: e.event_id, season: e.season, start: e.date_start, end: e.date_end, junior: true, rounds };
  }
}

function closingFour(p, d) {
  if (d !== 1500 || !Array.isArray(p.lap_times_s) || p.lap_times_s.length < 4) return null;
  const last = p.lap_times_s.slice(-4);
  return last.every(t => t > 0) ? last.reduce((a, b) => a + b, 0) : null;
}

function orderedRounds(heats) {
  const rounds = new Map();
  for (const h of heats) {
    if (!rounds.has(h.key)) rounds.set(h.key, []);
    rounds.get(h.key).push(h);
  }
  const byTime = (a, b) => a.time - b.time || a.number - b.number;
  return [...rounds.values()].map(r => r.sort(byTime)).sort((a, b) => byTime(a[0], b[0]));
}

// The archive labels old 1500 m qualifying quarterfinals MAIN, as does
// normalizeLiveHeatRows. Keep this convention for the legacy rating engine.
export function* historicalEvents() {
  for (const meta of readHistory('events.json').items.slice().sort((a, b) => a.date_start.localeCompare(b.date_start))) {
    if (meta.date_start < '2022-07-01' || meta.date_end >= '2026-07-01') continue;
    const event = completeMontreal(readHistory(meta.file));
    const heats = event.heats.map(h => {
      const rows = h.participants.map(p => ({
        ...p, event_id: event.event_id, season: event.season, city: event.city,
        local_date: h.local_date, start_time_utc: h.start_time_utc, gender: h.gender,
        distance_m: h.distance_m, session_type: h.session_type, round: h.round, round_key: h.round_key,
        heat_size: h.heat_size, last_four_seconds: closingFour(p, h.distance_m),
      }));
      return { key: h.round_key, id: h.id, time: Date.parse(h.start_time_utc), number: h.heat_number,
        group: h.final_group, instance: h.event_distance_instance, k: h.qualification?.big_q || 0, rows };
    });
    const relays = (relayArchive[meta.event_id] ?? []).map(([, clock, distance, skaters]) => ({
      time: Date.parse(clock), mixed: distance === 2000, ids: skaters.map(i => 'skr-' + i),
    }));
    yield { id: meta.event_id, relays, season: event.season, partial: event.coverage !== 'complete',
      start: meta.date_start, end: meta.date_end, rounds: orderedRounds(heats) };
  }
}

export async function* currentEvents(until, supplement = true) {
  const calendar = await requiredAsset('/data/calendar.json');
  const state = await requiredAsset('/data/prediction_state.json');
  for (const station of calendar.stations.slice().sort((a, b) => a.date_start.localeCompare(b.date_start))) {
    if (until && station.date_start > until) break;
    if (until && station.date_end > until) continue;
    const { items } = await requiredAsset('/data/competitions/' + station.id + '/rounds.json');
    const official = items.filter(h => h.format === 'individual' && isForecastResult(h));
    if (!official.length) continue;
    const schedule = await requiredAsset('/data/' + station.id + '.json');
    const entries = new Map(schedule.entries.map(e => [e.round_key, e]));
    const heats = official.map(h => {
      const entry = entries.get(h.round_key);
      const time = observationTime(h, entry);
      const k = parseQualificationRule(entry?.qualification?.code).big_q;
      if (!h.round_key || !Number.isFinite(time) || (h.round !== 'final' && !k)) {
        throw new Error('Incomplete round ' + h.id);
      }
      const { rows } = normalizeLiveHeatRows({ ...h, source_start: new Date(time).toISOString() },
        station, state, calendar.season);
      return { key: h.round_key, id: h.id, time, scheduled: scheduleStart(entry), number: h.heat_number, group: h.group, instance: 1, k,
        rows: observedRows(h, rows, supplement) };
    });
    yield { id: station.id, season: calendar.season, start: station.date_start, end: station.date_end,
      relays: relayStarts(items, entries, state), rounds: orderedRounds(distinctHeats(heats)) };
  }
}
