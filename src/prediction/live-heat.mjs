// Shared normalization for training, historical replay and the live Worker.
import openingSplitsMap from '../opening-splits.mjs';

export const key = (name, country) =>
  country +
  ':' +
  name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/['’]/g, '')
    .split(/[^A-Z]+/)
    .filter(Boolean)
    .sort()
    .join('-');

export const athlete = (p) => key(p.name_latin || p.name, p.country);

function parseTimeSeconds(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || /^(no\s*time|pen|yc|rc|dnf|dns|dq)/i.test(s)) return null;
  if (s.includes(':')) {
    const parts = s.split(':');
    const mins = Number(parts[0]);
    const secs = Number(parts[1]);
    return Number.isFinite(mins) && Number.isFinite(secs) ? mins * 60 + secs : null;
  }
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseLiveRoundContext(roundLabel, roundEnum) {
  const lbl = String(roundLabel || '');
  const isRep = /^rep\./i.test(lbl) || lbl.toLowerCase().includes('repechage');
  const lower = lbl.toLowerCase();
  let rnd = roundEnum || 'heats';
  let tier = 1;
  if (lower.includes('final') && !lower.includes('quarter') && !lower.includes('semi')) {
    rnd = 'final';
    tier = 5;
  } else if (lower.includes('semifinal')) {
    rnd = 'semifinal';
    tier = 3;
  } else if (lower.includes('quarterfinal')) {
    rnd = 'quarterfinal';
    tier = 2;
  } else if (lower.includes('prelim')) {
    rnd = 'preliminaries';
    tier = 0;
  }
  const session_type = isRep ? 'REPECHAGE' : rnd === 'preliminaries' || rnd === 'heats' ? 'PRELIM' : 'MAIN';
  return { session_type, round: rnd, round_tier: tier };
}

function normalizeLiveQualification(qualRaw, sessionType, round) {
  if (!qualRaw) return { qual_type: round === 'final' ? null : 'OUT', qual_target: null };
  const q = String(qualRaw).trim();
  if (q === 'p') return { qual_type: 'p', qual_target: null };
  if (q === 'Q' || q === 'QA') return { qual_type: 'Q', qual_target: round === 'semifinal' && sessionType === 'MAIN' ? 'FA' : 'NEXT' };
  if (q === 'q' || q === 'qA') return { qual_type: 'q', qual_target: round === 'semifinal' && sessionType === 'MAIN' ? 'FA' : 'NEXT' };
  if (q === 'QB' || q === 'qB') return { qual_type: q, qual_target: 'FB' };
  if (q.toUpperCase().startsWith('ADV')) {
    const u = q.toUpperCase();
    return { qual_type: 'ADV', qual_target: u === 'ADVB' ? 'FB' : u === 'ADVA' ? 'FA' : 'NEXT' };
  }
  return { qual_type: 'OUT', qual_target: null };
}

export function liveAthleteId(p, state) {
  const oid = p.official_skater_id;
  return state.crosswalk?.[p.athlete_id] ||
    (Number.isInteger(oid) && oid > 0 ? state.official_ids?.[oid] || `skr-${oid}` : null) ||
    state.name_lookup?.[athlete(p)] || p.athlete_id;
}

export function normalizeLiveHeatRows(heat, station, state, season) {
  const pending = heat.evidence === 'official_start_list';
  const { session_type, round, round_tier } = parseLiveRoundContext(heat.round_label, heat.round);
  const activeCount = (heat.participants || []).filter((p) => p.result !== 'DNS').length;
  const startUtc = heat.source_start || (heat.local_date ? `${heat.local_date}T00:00:00Z` : null);
  const city = station.city_en || station.city || station.id;

  const rows = (heat.participants || []).map((p) => {
    const cid = liveAthleteId(p, state);
    const time_s = pending ? null : parseTimeSeconds(p.result);
    const { qual_type, qual_target } = normalizeLiveQualification(pending ? null : p.qualification, session_type, round);
    let status = 'NO_TIME';
    if (p.result === 'DNS') status = 'DNS';
    else if (pending) status = 'NO_TIME';
    else if (p.penalty?.code === 'YC') status = 'YC';
    else if (p.penalty?.code === 'RC') status = 'RC';
    else if (p.penalty || p.result === 'PEN' || p.result === 'DQ') status = 'PEN';
    else if (p.result === 'DNF') status = 'DNF';
    else if (qual_type === 'ADV') status = 'ADV';
    else if (time_s != null) status = 'OK';

    const openingSplit = pending ? null :
      typeof p.opening_split_seconds === 'number'
        ? p.opening_split_seconds
        : openingSplitsMap[`${heat.id}/${p.athlete_id}`] ?? null;

    return {
      athlete_id: cid,
      raw_athlete_id: p.athlete_id,
      name: p.name_latin || p.name,
      country: p.country,
      starting_position: Number.isInteger(p.starting_position) && p.starting_position > 0 ? p.starting_position : null,
      heat_size: activeCount || (heat.participants || []).length,
      rank: !pending && Number.isInteger(p.rank) && p.rank > 0 ? p.rank : null,
      time_s,
      status,
      is_incident: status === 'PEN' || status === 'YC' || status === 'RC' || status === 'DNF',
      incident_type: status === 'DNF' ? 'DNF' : status === 'PEN' || status === 'YC' || status === 'RC' ? 'PEN' : null,
      qual_type,
      qual_target,
      is_repechage_qualifier: false,
      opening_split_s: openingSplit,
      lap_times_s: null,
      last_four_seconds: pending ? null : p.last_four_seconds ?? null,
      season,
      city,
      gender: heat.gender,
      distance_m: heat.distance_m,
      session_type,
      round,
      round_tier,
      round_key: heat.round_key,
      local_date: heat.local_date || (startUtc ? startUtc.slice(0, 10) : ''),
      start_time_utc: startUtc,
      heat_id: heat.id,
      heat_number: heat.heat_number ?? 0,
    };
  });

  return { rows, session_type, round, round_tier, startUtc, city };
}

export function parseQualificationRule(codeStr) {
  const m = /^(\d+)Q(?:\+(\d+)q)?/.exec(String(codeStr || '').trim());
  if (!m) return { code: codeStr || null, big_q: 0, small_q_planned: 0, small_q_from_place: 0 };
  const big_q = Number(m[1]);
  const small_q_planned = m[2] ? Number(m[2]) : 0;
  return {
    code: m[0],
    big_q,
    small_q_planned,
    small_q_from_place: small_q_planned > 0 ? big_q + 1 : 0,
  };
}
