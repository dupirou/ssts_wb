import { forecastHeatTime, isForecastResult } from '../forecast-archive.mjs';
import { liveAthleteId } from './live-heat.mjs';
import archivedSplits from './slot-laps.mjs';

// A bare date doesn't place a heat before another heat on the same day.
// Only use the official schedule or a timestamp including a clock.
const hasClock = s => typeof s === 'string' && /[T ]\d\d:\d\d/.test(s);

export function scheduleStart(entry) {
  return hasClock(entry?.utc_start) ? Date.parse(entry.utc_start) : NaN;
}

export function observationTime(heat, entry) {
  if (!hasClock(heat.source_start)) return scheduleStart(entry);
  return forecastHeatTime(heat, hasClock(entry?.utc_start) ? entry : undefined);
}

// Supplemental lap times may only augment an earlier *official result* with
// the same race, ISU identity and finish. The caller enforces the time cutoff.
// Never look up a split while normalizing a pending heat.
export function observedRows(heat, rows, supplement = true) {
  if (!isForecastResult(heat)) throw new Error('Not an official observation');
  const laps = supplement ? archivedSplits[heat.local_date + '/' + heat.id] : null;
  return rows.map((row, i) => {
    const person = heat.participants[i];
    if (row.status !== 'OK' || row.raw_athlete_id !== person?.athlete_id) return row;
    const archived = laps?.[person.official_skater_id];
    const splits = person.lap_times_s ?? archived?.map(ms => ms / 1000);
    // Length, validity and total are checked again in SlotHistory, for all sources.
    return Array.isArray(splits) ? { ...row, lap_times_s: splits } : row;
  });
}

// A published result can have multiple ISU IDs, e.g. the duplicated Seoul
// men's 1500 m B final. Deduplicate an exact copy only, never a re-skate.
export function distinctHeats(heats) {
  const seen = new Set();
  return heats.filter(h => {
    if (h.group == null) return true;
    const signature = JSON.stringify([h.key, h.group, h.time,
      h.rows.map(r => [r.athlete_id, r.starting_position, r.rank, r.status, r.time_s]).sort()]);
    if (seen.has(signature)) return false;
    seen.add(signature);
    return true;
  });
}

// A relay selection can be evidence of current form as well as added workload.
// Only credit confirmed starts, never the whole national roster or a DNS.
export function relayStarts(items, schedule, state, cutoff = Infinity) {
  const starts = [], seen = new Set();
  for (const heat of items) {
    if (heat.format !== 'relay' || ![2000, 3000, 5000].includes(heat.distance_m) || !isForecastResult(heat)) continue;
    const time = observationTime(heat, schedule.get(heat.round_key));
    if (!Number.isFinite(time) || !(time < cutoff)) continue;
    for (const team of heat.participants) {
      if (team.result === 'DNS' || team.members?.length !== 4 ||
          !team.members.every(p => Number.isInteger(p.official_skater_id) && p.official_skater_id > 0)) continue;
      const ids = team.members.map(p => liveAthleteId({ ...p, country: team.country }, state));
      const key = [time, heat.distance_m, team.country].join('/');
      if (new Set(ids).size !== 4 || seen.has(key)) continue;
      seen.add(key);
      starts.push({ time, mixed: heat.distance_m === 2000, ids });
    }
  }
  return starts;
}
