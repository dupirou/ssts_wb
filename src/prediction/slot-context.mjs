import { isForecastResult } from '../forecast-archive.mjs';
import { SlotHistory } from './slot-history.mjs';
import { distinctHeats, observedRows, observationTime, relayStarts, scheduleStart } from './slot-observations.mjs';
import parameters from './slot-parameters.mjs';

export function checkpointBefore(day, model = parameters) {
  // Equality is unsafe. A meet ending today can still be in progress.
  return model.checkpoints.findLast(c => c.through < day);
}

function correctedTime(heat, schedule) {
  return observationTime(heat, schedule.get(heat.round_key));
}

// This is also the live prediction boundary. Don't assume every fixture
// handed to forecastRound has already had its future rows removed.
export async function slotContext({ stations, sets, optional, state, selected, roundKey, today,
  season, model = parameters, supplement = true }) {
  const target = selected[0]?.station;
  const day = roundKey.slice(0, 10);
  if (!target?.date_start || state.through_timestamp_utc?.slice(0, 10) !== model.baseThrough ||
      !/^\d{4}-\d\d-\d\d$/.test(day)) return null;
  const before = [today, target.date_start, day].filter(Boolean).sort()[0];
  const checkpoint = checkpointBefore(before, model);
  if (!checkpoint) return null;

  const schedules = await Promise.all(stations.map(async station => {
    if (station.date_start > day) return new Map();
    const data = await optional('/data/' + station.id + '.json');
    return new Map((data?.entries ?? []).map(e => [e.round_key, e]));
  }));
  const index = stations.findIndex(s => s.id === target.id);
  const schedule = schedules[index];
  const entry = schedule.get(roundKey);
  const times = [scheduleStart(entry), ...selected.map(x => correctedTime(x.heat, schedule))];
  const cutoff = Math.min(...times.filter(Number.isFinite));
  const relays = Number.isFinite(cutoff) ? relayStarts(sets[index].relays ?? [], schedule, state, cutoff) : [];
  const past = [];
  for (const [i, set] of sets.entries()) {
    const station = stations[i];
    if (station.date_start > day) continue;
    for (const heat of set.items) {
      if (heat.round_key === roundKey || !isForecastResult(heat)) continue;
      const date = heat.local_date || heat.round_key?.slice(0, 10);
      if (!date || date <= model.baseThrough || date > day || (today && date > today)) continue;
      const time = correctedTime(heat, schedules[i]);
      if (Number.isFinite(time) && Number.isFinite(cutoff)) {
        if (time >= cutoff) continue;
      } else if (date >= day) continue;
      const ts = Number.isFinite(time) ? new Date(time).toISOString() : date + 'T00:00:00Z';
      past.push({ heat, station, ts });
    }
  }
  const rounds = new Map();
  return {
    past, checkpoint, entry,
    start: Number.isFinite(cutoff) ? new Date(cutoff).toISOString() : day + 'T00:00:00Z',
    collect(heat, station, ts, rows) {
      const key = station.id + '/' + (heat.round_key || heat.id);
      if (!rounds.has(key)) rounds.set(key, { station, heats: [] });
      rounds.get(key).heats.push({ key, group: heat.group, time: Date.parse(ts),
        rows: observedRows(heat, rows, supplement) });
    },
    prepare() {
      const history = new SlotHistory(model.base);
      let current, prior;
      for (const { station, heats } of rounds.values()) {
        if (station.id !== current) {
          current = station.id;
          const sameMeet = current === target.id;
          history.beginEvent(season, sameMeet ? relays : []);
          // A past surprise is relative to the estimates *before that meet*.
          prior = (sameMeet ? checkpoint : checkpointBefore(station.date_start, model))?.prior;
        }
        history.observeRound(distinctHeats(heats), prior);
      }
      if (current !== target.id) history.beginEvent(season, relays);
      return history;
    },
  };
}
