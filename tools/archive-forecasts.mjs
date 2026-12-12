import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { forecastRound, loadForecastData } from '../src/private-analysis.mjs';
import {
  appendForecastRevision, archiveRevisions, forecastHeatTime, forecastLineup, hasFullForecast,
  isForecastResult as official, isForecastStartList as startList, lineupFingerprint,
  matchForecastLineup, sameForecastObservation,
} from '../src/forecast-archive.mjs';
import { publicPrediction } from '../src/forecast-page.mjs';

import { readOptional, readAsset, requiredAsset } from './forecast-data.mjs';
const archive = new URL('../data/forecast-archive/', import.meta.url);
const historical = process.argv.includes('--backfill');
const now = Date.now();
const contexts = new Map();

const roundsPath = station => '/data/competitions/' + station.id + '/rounds.json';
const schedulePath = station => '/data/' + station.id + '.json';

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

function asStartList(heat) {
  // Whitelist the input from the lineup. Even the results table's row order can leak rank.
  const participants = heat.participants.map(({
    athlete_id, official_skater_id, name, name_latin, country, starting_position, result,
  }) => ({ athlete_id, official_skater_id, name, name_latin, country, starting_position,
    ...(result === 'DNS' ? { result } : {}),
  }))
    .sort((a, b) => (a.starting_position ?? Infinity) - (b.starting_position ?? Infinity) ||
      a.athlete_id.localeCompare(b.athlete_id));
  return { ...heat, evidence: 'official_start_list', result_status: null, participants };
}

const calendar = await readAsset('/data/calendar.json');
const state = await readAsset('/data/prediction_state.json');
const hash = body => createHash('sha256').update(body).digest('hex');
const files = (await readdir(new URL('../src/prediction/', import.meta.url)))
  .filter(file => file.endsWith('.mjs')).sort().map(file => 'prediction/' + file);
const engineSource = hash(Buffer.concat(await Promise.all(['private-analysis.mjs', 'sprint-model.mjs', ...files]
  .map(file => readFile(new URL('../src/' + file, import.meta.url))))));
const baseState = hash(JSON.stringify(state ?? null));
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
    const existing = archiveRevisions(saved[round]);
    // Preserve all previous forecasts and their original provenance. Post-race
    // reconstruction fills a missing round; it must not mask a changed old draw.
    if (complete && existing.length) continue;
    const lineup = heats.every(startList);
    const cutoff = Math.min(...heats.map(heat => forecastHeatTime(heat, entry)).filter(Number.isFinite));
    if (!Number.isFinite(cutoff)) continue;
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
        if (pending.length !== heats.length) continue;
        const matched = heats.map(heat => {
          const fingerprint = lineupFingerprint(forecastLineup(heat).roster);
          return fingerprint && pending.find(p => (p.id === heat.id || heat.alias_ids?.includes(p.id)) &&
            lineupFingerprint(forecastLineup(p).roster) === fingerprint);
        });
        if (matched.every(Boolean) && new Set(matched).size === heats.length) {
          previous = matched.map((heat, index) => ({ ...heat, id: heats[index].id }));
          break;
        }
      }
      if (previous) snapshotCount++;
      lineupSource = previous ? 'archived_start_list' : 'result_lineup';
      const before = [];
      for (const heat of snapshot.items) {
        if (heat.round_key === round || heat.format !== 'individual') continue;
        const time = forecastHeatTime(heat, times.get(heat.round_key));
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
    const activeHeats = new Map(input.items.filter(heat => heat.round_key === round)
      .map(heat => [heat.id, forecastLineup(heat)]));
    const groups = publicPrediction(await forecastRound({ ...context, sets }, gender, distance_m, round), complete)
      .map(group => {
        const field = activeHeats.get(group.id);
        // Use the actual modeled field, not a subset inferred from completed results.
        const lineupFingerprintValue = lineupFingerprint(field && Object.hasOwn(field, 'active') ? field.active : field?.roster);
        const recorded = { ...group, lineupFingerprint: lineupFingerprintValue };
        return lineupFingerprintValue && matchForecastLineup(recorded, field) && hasFullForecast(recorded) ? recorded : null;
      });
    if (groups.length !== heats.length || groups.some(group => !group) ||
        new Set(groups.map(group => group.id)).size !== heats.length) {
      throw new Error('Incomplete forecast for ' + station.id + ' ' + round);
    }
    const generatedAt = Date.now();
    if (!complete && generatedAt >= cutoff) continue;
    const revision = {
      mode: complete ? 'replay' : 'pre_race',
      generatedAt: new Date(generatedAt).toISOString(),
      cutoffAt: new Date(cutoff).toISOString(),
      qualificationCode: entry?.qualification?.code ?? null,
      lineupSource,
      engineSource,
      baseState,
      groups,
    };
    if (sameForecastObservation(existing.at(-1), revision)) continue;
    saved[round] = appendForecastRevision(saved[round], revision);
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
