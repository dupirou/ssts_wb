// Determine the earliest possible start from the same schedule/snapshot in the writer,
// worker and scorer. ISU can encode venue wall time with a Z suffix.
export function forecastHeatTime(heat, entry) {
  const scheduled = Date.parse(entry?.utc_start);
  const source = Date.parse(heat.source_start);
  if (!Number.isFinite(source)) return scheduled;
  if (!Number.isFinite(scheduled)) return source;
  const local = Date.parse(entry.local_start?.slice(0, 19) + 'Z');
  const adjusted = source - (local - scheduled);
  return Math.abs(adjusted - scheduled) < Math.abs(source - scheduled) ? adjusted : source;
}

export const isForecastResult = heat =>
  heat.evidence === 'official_results' && heat.result_status?.toLowerCase() === 'official';
export const isForecastStartList = heat => heat.evidence === 'official_start_list';

function sortedIds(ids) {
  if (!ids.length || ids.some(id => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length) return null;
  return JSON.stringify(ids.slice().sort());
}

function roster(people) {
  if (!sortedIds(people.map(p => p.athlete_id))) return null;
  return people.map(p => [
    p.athlete_id,
    Number.isInteger(p.starting_position) && p.starting_position > 0 ? p.starting_position : null,
  ]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

export function forecastLineup(heat) {
  const participants = heat.participants ?? [];
  const active = participants.filter(p => p.result !== 'DNS');
  return {
    id: heat.id,
    ...(heat.alias_ids?.length ? { aliases: heat.alias_ids } : {}),
    roster: roster(participants),
    ...(active.length < participants.length ? { active: roster(active) } : {}),
  };
}

// A versioned, exact canonical key rather than a lossy name/number hash.
// The ID/lane order is independent of the display order or the finish order.
export function lineupFingerprint(roster) {
  return roster ? 'v1:' + JSON.stringify(roster) : null;
}

export function buildForecastLineups(items, scheduleEntries) {
  const schedule = new Map((scheduleEntries ?? []).filter(e => e.round_key).map(e => [e.round_key, e]));
  const rounds = Object.create(null);
  for (const heat of items) {
    const key = heat.round_key;
    if (!key || heat.format !== 'individual' || !(isForecastResult(heat) || isForecastStartList(heat))) continue;
    const entry = schedule.get(key);
    const round = rounds[key] ??= { heats: [], cutoff: null, qualificationCode: entry?.qualification?.code ?? null };
    const time = forecastHeatTime(heat, entry);
    if (Number.isFinite(time) && (round.cutoff === null || time < round.cutoff)) round.cutoff = time;
    round.heats.push(forecastLineup(heat));
  }
  return rounds;
}

// Earlier archives store the groups directly and only identify reconstructed forecasts.
export function archivedRound(entry) {
  if (!Array.isArray(entry)) return entry;
  const mode = entry.length && entry.every(group => group.replay) ? 'replay' : 'unknown';
  return { mode, generatedAt: null, lineupSource: null, groups: entry };
}

export function archiveRevisions(entry) {
  return (Array.isArray(entry?.revisions) ? entry.revisions : entry ? [entry] : [])
    .map(archivedRound).filter(revision => Array.isArray(revision?.groups));
}

export function appendForecastRevision(entry, revision) {
  const existing = Array.isArray(entry?.revisions) ? entry.revisions : entry ? [entry] : [];
  return { revisions: [...existing, revision] };
}

export function sameForecastObservation(previous, next) {
  return previous?.mode === next.mode && previous.lineupSource === next.lineupSource &&
    previous.cutoffAt === next.cutoffAt && previous.qualificationCode === next.qualificationCode &&
    previous.engineSource === next.engineSource && previous.baseState === next.baseState &&
    JSON.stringify(previous.groups) === JSON.stringify(next.groups);
}

export function matchForecastLineup(group, lineup) {
  if (!Array.isArray(group?.people) || !lineup) return null;
  const ids = sortedIds(group.people.map(p => p.id));
  if (!ids) return null;
  const chosen = [lineup.roster, lineup.active].filter(Boolean).find(list =>
    ids === sortedIds(list.map(([id]) => id)) &&
    (group.lineupFingerprint == null || group.lineupFingerprint === lineupFingerprint(list)));
  return chosen ? {
    lanesKnown: chosen.every(([, lane]) => lane !== null),
    fingerprint: lineupFingerprint(chosen),
  } : null;
}

export const hasFullForecast = group =>
  group?.people?.length > 0 && group.people.every(p => Number.isFinite(p.first) && p.first >= 0 && p.first <= 1);

function preRaceTimeVerified(revision, cutoff) {
  const generated = Date.parse(revision.generatedAt);
  const recordedCutoff = Date.parse(revision.cutoffAt);
  if (!Number.isFinite(generated) || !Number.isFinite(cutoff) || generated >= cutoff) return false;
  if (revision.cutoffAt != null && (!Number.isFinite(recordedCutoff) || generated >= recordedCutoff)) return false;
  // New records must carry the cutoff at generation too; old records only have generatedAt.
  return revision.cutoffAt != null || !revision.groups.some(group => group.lineupFingerprint != null);
}

export function archiveForHeat(entry, lineup, cutoff, qualificationCode = null) {
  const observations = archiveRevisions(entry).slice().reverse()
    .filter(revision => ['pre_race', 'replay'].includes(revision.mode))
    .map(revision => {
      const primary = revision.groups.filter(group => group.id === lineup.id);
      const groups = primary.length ? primary : revision.groups.filter(group => lineup.aliases?.includes(group.id));
      return { revision, groups };
    });
  // Once there is an exact roster/lane identity for this heat, don't fall back to an older
  // lane-unknown archive just because its skater IDs still match after a lane redraw.
  const signed = observations.some(({groups}) => groups.some(group => group.lineupFingerprint != null));
  let mismatch = false, changedRule = false, unverifiedTime = false;
  // A valid pre-race forecast beats any replay. Within each class use the most recent
  // matching observation; a superseded lineup remains stored, not served as current.
  for (const mode of ['pre_race', 'replay']) {
    for (const {revision, groups: candidates} of observations) {
      if (revision.mode !== mode) continue;
      const groups = signed ? candidates.filter(group => group.lineupFingerprint != null) : candidates;
      if (!groups.length) continue;
      const matches = groups.map(group => [group, matchForecastLineup(group, lineup)])
        .filter(([, match]) => match);
      if (matches.length !== 1) {
        mismatch = true;
        continue;
      }
      const [[group, match]] = matches;
      if (Object.hasOwn(revision, 'qualificationCode') && revision.qualificationCode !== qualificationCode) {
        changedRule = true;
        continue;
      }
      if (mode === 'pre_race' && !preRaceTimeVerified(revision, cutoff)) {
        unverifiedTime = true;
        continue;
      }
      if (!hasFullForecast(group)) continue;
      return {
        mode, group, recordedAt: revision.generatedAt ?? null,
        lineupVerified: group.lineupFingerprint != null && match.lanesKnown,
      };
    }
  }
  return { mode: unverifiedTime ? 'timing_unverified' : changedRule ? 'rule_changed' : mismatch ? 'lineup_changed' : 'missing' };
}
