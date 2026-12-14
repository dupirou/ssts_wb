// Optional sensitivity check against the actual pre-race files. Read-only.
// Full Git history is required. Neither an incomplete draw nor an unpublished
// rule is counted as verified, even if the eventual result looks plausible.
import { execFileSync } from 'node:child_process';
import { forecastLineup, isForecastResult, isForecastStartList } from '../../src/forecast-archive.mjs';
import { observationTime, scheduleStart } from '../../src/prediction/slot-observations.mjs';
import { forecastRound } from '../../src/private-analysis.mjs';
import { startList, scoreRound, seasonRounds } from './replay.mjs';
import { comparison } from './report.mjs';

function git(...args) {
  return execFileSync('git', args, { cwd: new URL('../../', import.meta.url), encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024 }).trim();
}

function history(path) {
  const log = git('log', '--first-parent', '--format=%H %ct', '--', path);
  const records = log.split('\n').filter(Boolean).map(line => {
    const [sha, seconds] = line.split(' ');
    return { sha, time: Number(seconds) * 1000 };
  });
  let previous;
  return cutoff => {
    const record = records.find(r => r.time < cutoff);
    if (!record) return null;
    if (record.sha !== previous?.sha) {
      previous = { ...record, data: JSON.parse(git('show', record.sha + ':' + path)) };
    }
    return previous;
  };
}

export function sameDraw(heats, snapshots) {
  if (!heats.length || snapshots.length !== heats.length || !snapshots.every(isForecastStartList)) return false;
  return heats.every(h => {
    const matching = snapshots.filter(d => d.id === h.id);
    if (matching.length !== 1) return false;
    const roster = forecastLineup(h).roster;
    return roster && roster.every(([, lane]) => lane != null) &&
      JSON.stringify(roster) === JSON.stringify(forecastLineup(matching[0]).roster);
  });
}

// Some early builds could not abbreviate semifinal rules containing a B
// final clause. Reuse today's text-to-code translation only when the full
// wording was already present before the race, including the B final clause.
export function publishedRule(entry, rawRule, translation) {
  const printed = entry?.qualification?.code;
  if (printed) return { code: printed, origin: 'schedule' };
  const normalize = text => typeof text === 'string' ? text.trim().replace(/\s+/g, ' ') : '';
  const earlier = normalize(rawRule);
  if (!earlier || !translation?.code || normalize(translation.text) !== earlier) return null;
  return { code: translation.code, origin: 'ruleText' };
}

async function compare(round, candidate, before, after) {
  const { gender, distance_m } = round.results[0];
  for (const [context, output] of [[{ variant: 'v2' }, before], [candidate, after]]) {
    const forecast = await forecastRound({ ...round.context, ...context }, gender, distance_m, round.key);
    output.push(...scoreRound(round, forecast));
  }
}

function usingSchedule(round, schedule) {
  const { station, key, context } = round;
  const optional = path => path === '/data/' + station.id + '.json' ? schedule : context.optional(path);
  const rule = schedule.entries.find(e => e.round_key === key)?.qualification?.code;
  return { ...round, rule, context: { ...context, optional } };
}

// All ordinary scores are preserved. When an earlier plan differed, rescore
// that round with the last published K, with the original field unchanged.
export async function auditDraws({ until, keepDNS, candidate, baseline, current, state, details = false }) {
  if (git('rev-parse', '--is-shallow-repository') !== 'false') {
    throw new Error('--audit-draws requires the full Git history');
  }
  const verifiedV2 = [], verifiedCurrent = [], changedV2 = [], changedCurrent = [];
  const evidence = [], rules = [], changes = [], coverage = {};
  let lastId, competitions, schedules;
  for await (const round of seasonRounds({ until, keepDNS })) {
    const { station, key, cutoff, context } = round;
    const results = round.results.filter(h => h.group !== 'B');
    if (!results.length) continue;
    const id = station.id;
    if (id !== lastId) {
      lastId = id;
      competitions = history('data/competitions/' + id + '.json');
      schedules = history('dist/data/' + id + '.json');
    }
    const info = coverage[id] ??= { rounds: 0, heats: 0, ruleKnown: 0, matchingDraws: 0, verifiedHeats: 0 };
    info.rounds++;
    info.heats += results.length;
    const source = competitions(cutoff), schedule = schedules(cutoff);
    const entries = new Map((schedule?.data.entries ?? []).map(e => [e.round_key, e]));
    const entry = entries.get(key);
    const isFinal = results[0].group === 'A';
    if (!entry) continue;
    const planned = Math.min(cutoff, scheduleStart(entry) || Infinity);
    if (schedule.time >= planned) continue;
    const earlierText = source && source.time < planned ? source.data.rounds?.rules?.[key] : null;
    const rule = isFinal ? { code: null, origin: 'podium' } : publishedRule(entry, earlierText, round.qualification);
    if (!rule) continue;
    info.ruleKnown++;
    const raw = rule.origin === 'ruleText';
    const at = raw ? source : schedule;
    rules.push({ station: id, key, ...rule, sha: at.sha, cutoff: new Date(planned).toISOString() });
    const publishedSchedule = raw ? { ...schedule.data, entries: schedule.data.entries.map(e =>
      e === entry ? { ...e, qualification: { code: rule.code } } : e) } : schedule.data;
    const published = usingSchedule(round, publishedSchedule);
    if (!isFinal && published.rule !== round.rule) {
      changes.push({ station: id, key, published: published.rule, final: round.rule, sha: schedule.sha });
      await compare(published, candidate, changedV2, changedCurrent);
    }
    if (!source || source.time >= planned) continue;
    const snapshot = source.data.rounds?.items ?? [];
    const draw = snapshot.filter(h => h.round_key === key && h.group !== 'B');
    if (!sameDraw(results, draw)) continue;
    const start = Math.min(planned, ...draw.map(h => observationTime(h, entry)).filter(Number.isFinite));
    if (source.time >= start || schedule.time >= start) continue;
    const items = [];
    for (const heat of snapshot) {
      if (heat.round_key === key || !isForecastResult(heat)) continue;
      const time = observationTime(heat, entries.get(heat.round_key));
      if (time < start) items.push({ ...heat, source_start: new Date(time).toISOString() });
    }
    // Retain all starters, including DNS not known before the race.
    items.push(...draw.map(h => startList(h, start, true)));
    const sets = [...context.sets.slice(0, -1), { items }];
    await compare({ ...published, results, context: { ...published.context, sets } },
      candidate, verifiedV2, verifiedCurrent);
    info.matchingDraws++;
    info.verifiedHeats += results.length;
    evidence.push({ key, draw: source.sha, schedule: schedule.sha, cutoff: new Date(start).toISOString() });
  }
  const replace = (scores, changes) => {
    const byId = new Map(changes.map(h => [h.key + '/' + h.id, h]));
    return scores.map(h => byId.get(h.key + '/' + h.id) ?? h);
  };
  return {
    coverage, changes, evidence, rules,
    ...(details ? {
      changedHeats: { baseline: changedV2, candidate: changedCurrent },
      verifiedHeats: { baseline: verifiedV2, candidate: verifiedCurrent },
    } : {}),
    lastKnownRule: comparison(replace(baseline, changedV2), replace(current, changedCurrent), state),
    verified: comparison(verifiedV2, verifiedCurrent, state),
  };
}
