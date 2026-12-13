import { readFileSync } from 'node:fs';

// Offline only. The public archive and the baseline keep the original ISU API
// response. This addendum is tied to that response, never to similarly named
// meets. C73 prints results but not lane assignments or individual lap times.
export function completeMontreal(event) {
  if (event.official_event_id !== '960' || event.coverage !== 'partial') return event;
  const extra = JSON.parse(readFileSync(new URL('./montreal-960.json', import.meta.url)));
  if (event.source.sha256 !== extra.partialSha256 || event.heats.length !== 222) {
    throw new Error('Reconcile Montréal 2025 #2 with the newer ISU data before training');
  }
  const byId = new Map(event.heats.map(h => [h.id, { ...h, participants: h.participants.slice() }]));
  // The entire sixth heat is missing. Use only the round's start time, as for
  // other fields in the same training round. Do not infer a clock from results.
  const first = event.heats.find(h => h.gender === 'men' && h.distance_m === 1000 &&
    h.round === 'preliminaries' && h.heat_number === 1);
  const id = 'protocol-960-93';
  byId.set(id, { ...first, id, heat_number: 6, heat_label: 'Heat 6', participants: [] });
  for (const [heatId, , , helmet_number, athlete_id, country, rank, result, flag] of extra.rows) {
    const h = byId.get(heatId);
    if (!h || h.participants.some(p => p.helmet_number === helmet_number || p.athlete_id === athlete_id)) {
      throw new Error('Unmatched or duplicate protocol entry in ' + heatId);
    }
    const qual_type = flag.startsWith('ADV') ? 'ADV' : flag === 'QA' ? 'Q' : flag === 'qA' ? 'q' :
      flag || (h.final_group ? null : 'OUT');
    const clock = /^(?:(\d):)?(\d{2}\.\d{3})$/.exec(result);
    const time_s = clock ? (60000 * Number(clock[1] || 0) + Math.round(Number(clock[2]) * 1000)) / 1000 : null;
    const status = qual_type === 'ADV' ? 'ADV' : clock ? 'OK' : result === 'No time' ? 'NO_TIME' : result;
    h.participants.push({ athlete_id, country, helmet_number, rank, time_s, qual_type, status,
      is_incident: ['DNF', 'PEN', 'YC', 'RC'].includes(status), starting_position: null });
    h.entered_size = h.participants.length;
    h.heat_size = h.participants.filter(p => p.status !== 'DNS').length;
  }
  const heats = [...byId.values()];
  if (heats.length !== 223 || heats.reduce((n, h) => n + h.participants.length, 0) !== 1216) {
    throw new Error('Incomplete protocol supplement');
  }
  return { ...event, coverage: 'complete', heats };
}
