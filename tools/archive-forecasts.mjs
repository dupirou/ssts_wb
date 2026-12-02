import { execFileSync } from 'node:child_process';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { forecastRound, loadForecastData } from '../src/private-analysis.mjs';
import { archivedRound } from '../src/forecast-archive.mjs';
import { publicPrediction } from '../src/forecast-page.mjs';

import { readOptional, readAsset, requiredAsset } from './forecast-data.mjs';
const archive = new URL('../data/forecast-archive/', import.meta.url);
const historical = process.argv.includes('--backfill');
const now = Date.now();
const contexts = new Map();

const roundsPath = station => '/data/competitions/' + station.id + '/rounds.json';
const schedulePath = station => '/data/' + station.id + '.json';
const official = heat => heat.evidence === 'official_results' && heat.result_status?.toLowerCase() === 'official';
const startList = heat => heat.evidence === 'official_start_list';
const ids = heat => heat.participants.map(p => p.athlete_id).sort().join(',');

function git(args) {
  return execFileSync('git', args, { cwd: new URL('../', import.meta.url), encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
}

function history(path) {
  if (!historical) return [];
  const file = 'dist' + path;
  return git(['log', '--first-parent', '--format=%H %ct', '--', file]).trim().split('\n').filter(Boolean)
    .map(line => {
      const [sha, timestamp] = line.split(' ');
      return { time: Number(timestamp) * 1000, read: () => JSON.parse(git(['show', sha + ':' + file])) };
    });
}

// ISU can use UTC syntax for venue wall time. Use the schedule's explicit offset when it
// yields the closer match, and compare raw heat times within the same round only afterwards.
function heatTime(heat, entry) {
  const scheduled = Date.parse(entry?.utc_start);
  const source = Date.parse(heat.source_start);
  if (!Number.isFinite(source)) return scheduled;
  if (!Number.isFinite(scheduled)) return source;
  const local = Date.parse(entry.local_start?.slice(0, 19) + 'Z');
  const adjusted = source - (local - scheduled);
  return Math.abs(adjusted - scheduled) < Math.abs(source - scheduled) ? adjusted : source;
}

function asStartList(heat) {
  // Whitelist the input from the lineup. Even the results table's row order can leak rank.
  const participants = heat.participants.map(({
    athlete_id, official_skater_id, name, name_latin, country, starting_position,
  }) => ({ athlete_id, official_skater_id, name, name_latin, country, starting_position }))
    .sort((a, b) => (a.starting_position ?? Infinity) - (b.starting_position ?? Infinity) ||
      a.athlete_id.localeCompare(b.athlete_id));
  return { ...heat, evidence: 'official_start_list', result_status: null, participants };
}

const calendar = await readAsset('/data/calendar.json');
const state = await readAsset('/data/prediction_state.json');
const dates = new Map();
const changed = new Set();
let savedCount = 0;
let replayCount = 0;
let snapshotCount = 0;

for (const station of calendar.stations) {
  const path = roundsPath(station);
  const snapshot = await readAsset(path);
  if (!snapshot) continue;
  const schedule = await readAsset(schedulePath(station));
  const times = new Map((schedule?.entries || []).filter(e => e.round_key).map(e => [e.round_key, e]));
  const byRound = new Map();
  for (const heat of snapshot.items) {
    if (heat.format !== 'individual' || !heat.round_key) continue;
    if (!byRound.has(heat.round_key)) byRound.set(heat.round_key, []);
    byRound.get(heat.round_key).push(heat);
  }
  const snapshots = history(path);
  const readSnapshots = new Map();
  for (const [round, heats] of byRound) {
    const day = round.slice(0, 10);
    if (!dates.has(day)) dates.set(day, await readOptional(new URL(day + '.json', archive)) ?? {});
    const saved = dates.get(day);
    const entry = times.get(round);
    const complete = heats.every(official);
    const existing = archivedRound(saved[round]);
    if (complete && existing?.mode === 'pre_race') continue;
    const lineup = heats.every(startList);
    const cutoff = Math.min(...heats.map(heat => heatTime(heat, entry)));
    if (!Number.isFinite(cutoff)) continue;
    if (complete && existing && heats.every(heat =>
      existing.groups.some(group => group.id === heat.id &&
        heat.participants.every(p => p.result === 'DNS' || group.people.some(q => p.athlete_id === q.id)),
      ))) continue;
    if (!complete && (!lineup || now >= cutoff)) continue;
    if (!state?.through_timestamp_utc || Date.parse(state.through_timestamp_utc) >= cutoff) continue;

    let input = snapshot;
    let lineupSource = 'official_start_list';
    if (complete) {
      let previous;
      for (const candidate of snapshots) {
        if (candidate.time >= cutoff) continue;
        if (!readSnapshots.has(candidate)) readSnapshots.set(candidate, candidate.read());
        const stored = readSnapshots.get(candidate);
        const pending = stored.items.filter(heat => heat.round_key === round && startList(heat));
        if (pending.length === heats.length && heats.every(heat =>
          pending.some(p => p.id === heat.id && ids(p) === ids(heat)),
        )) {
          previous = pending;
          break;
        }
      }
      if (previous) snapshotCount++;
      lineupSource = previous ? 'archived_start_list' : 'result_lineup';
      const before = [];
      for (const heat of snapshot.items) {
        if (heat.round_key === round || heat.format !== 'individual') continue;
        const time = heatTime(heat, times.get(heat.round_key));
        if (official(heat) && time < cutoff) {
          before.push({ ...heat, source_start: new Date(time).toISOString() });
        } else if (round.endsWith('/final/B') && heat.round_key === round.slice(0, -1) + 'A') {
          // B-final places are offset by the known size of the A-final lineup.
          before.push(asStartList(heat));
        }
      }
      const pending = (previous ?? heats.map(asStartList)).map(heat => ({
        ...heat, source_start: new Date(cutoff).toISOString(),
      }));
      input = { ...snapshot, items: [...before, ...pending] };
    }

    if (!contexts.has(day)) contexts.set(day, await loadForecastData(requiredAsset, readAsset, day));
    const context = contexts.get(day);
    const sets = context.stations.map((s, i) => s.id === station.id ? input : context.sets[i]);
    const [{ gender, distance_m }] = heats;
    const groups = publicPrediction(await forecastRound({ ...context, sets }, gender, distance_m, round), complete);
    if (groups.length !== heats.length || groups.some(group => !group.people.some(p => p.first != null))) {
      throw new Error('Incomplete forecast for ' + station.id + ' ' + round);
    }
    const mode = complete ? 'replay' : 'pre_race';
    const generatedAt = Date.now();
    if (!complete && generatedAt >= cutoff) continue;
    if (existing?.mode === mode && existing.lineupSource === lineupSource &&
        JSON.stringify(existing.groups) === JSON.stringify(groups)) continue;
    saved[round] = { mode, generatedAt: new Date(generatedAt).toISOString(), lineupSource, groups };
    changed.add(day);
    if (complete) replayCount++;
    else savedCount++;
  }
}

if (changed.size) await mkdir(archive, { recursive: true });
for (const day of changed) {
  const file = new URL(day + '.json', archive);
  const temp = new URL(file.href + '.tmp');
  const lines = Object.entries(dates.get(day)).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, groups]) => '  ' + JSON.stringify(key) + ': ' + JSON.stringify(groups));
  await writeFile(temp, '{\n' + lines.join(',\n') + '\n}\n');
  await rename(temp, file);
}
console.log('Forecast archive:', { saved: savedCount, replayed: replayCount, withStartLists: snapshotCount });
