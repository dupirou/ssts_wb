// Usage: node tools/score-forecast-archive.mjs [station-id]
import { readFile } from 'node:fs/promises';
import { archiveForHeat, buildForecastLineups, isForecastResult } from '../src/forecast-archive.mjs';
import { readAsset } from './forecast-data.mjs';

const load = async path => JSON.parse(await readFile(new URL('../' + path, import.meta.url), 'utf8'));
const { stations } = await readAsset('/data/calendar.json');
const selected = stations.filter(s => !process.argv[2] || s.id === process.argv[2]);
if (!selected.length) throw new Error('Unknown station: ' + process.argv[2]);
const dates = new Map();
const rows = [];
const probability = p => Number.isFinite(p) && p >= 0 && p <= 1;
const qualifies = new Set(['Q', 'q', 'QA', 'qA', 'ADV', 'ADVA']);

for (const station of selected) {
  const scores = new Map([
    'pre_race', 'legacy_pre_race', 'replay', 'legacy_replay', 'lineup_changed', 'rule_changed', 'timing_unverified', 'missing',
  ].map(mode => [
    mode, { station: station.id, mode, heats: 0, advancement: [0, 0], medals: [0, 0], unscored: 0,
      decisions: 0, brierSum: 0 },
  ]));
  const { items } = await readAsset('/data/competitions/' + station.id + '/rounds.json');
  const schedule = await readAsset('/data/' + station.id + '.json');
  const lineups = buildForecastLineups(items, schedule?.entries);
  for (const heat of items) {
    if (heat.format !== 'individual' || !isForecastResult(heat) || !heat.round_key) continue;
    if (heat.round === 'final' && heat.group !== 'A') continue;
    const day = heat.round_key.slice(0, 10);
    if (!dates.has(day)) {
      try {
        dates.set(day, await load('data/forecast-archive/' + day + '.json'));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        dates.set(day, {});
      }
    }
    const round = lineups[heat.round_key];
    const lineup = round.heats.find(group => group.id === heat.id);
    const saved = archiveForHeat(dates.get(day)[heat.round_key], lineup, round.cutoff, round.qualificationCode);
    const mode = saved.group && !saved.lineupVerified ? 'legacy_' + saved.mode : saved.mode;
    const row = scores.get(mode);
    row.heats++;
    const starters = heat.participants.filter(p => p.result !== 'DNS');
    const actualIds = new Set(starters.map(p => p.athlete_id));
    const final = heat.round === 'final';
    const actual = new Set(starters.filter(p => final
      ? !p.penalty && p.rank >= 1 && p.rank <= 3 && p.result !== 'DNF'
      : qualifies.has(p.qualification)
    ).map(p => p.athlete_id));
    const candidates = (saved.group?.people ?? []).filter(p => actualIds.has(p.id)).map(p => ({
      id: p.id, probability: final
        ? (p.medals?.length === 3 && p.medals.every(probability) ? p.medals.reduce((a, b) => a + b) : null)
        : p.totalAdvance,
    })).filter(p => Number.isFinite(p.probability)).sort((a, b) => b.probability - a.probability);
    if (!candidates.length || candidates.length !== actualIds.size) {
      row.unscored++;
      continue;
    }
    if (!final && candidates.every(p => probability(p.probability))) {
      row.decisions += candidates.length;
      row.brierSum += candidates.reduce((sum, p) => sum + (p.probability - Number(actual.has(p.id))) ** 2, 0);
    }
    if (!actual.size) {
      row.unscored++;
      continue;
    }
    // At the cutoff, split tied slots equally instead of using result order to break ties.
    const cutoff = candidates[actual.size - 1].probability;
    const above = candidates.filter(p => p.probability > cutoff);
    const tied = candidates.filter(p => p.probability === cutoff);
    const hits = list => list.filter(p => actual.has(p.id)).length;
    const tally = final ? row.medals : row.advancement;
    tally[0] += hits(above) + hits(tied) * (actual.size - above.length) / tied.length;
    tally[1] += actual.size;
  }
  rows.push(...scores.values());
}
const ratio = ([hits, total]) => total ? hits.toFixed(2) + '/' + total + ' (' + (100 * hits / total).toFixed(1) + '%)' : '—';
console.table(rows.map(({ brierSum, ...row }) => ({ ...row, advancement: ratio(row.advancement),
  medals: ratio(row.medals), brier: row.decisions ? (brierSum / row.decisions).toFixed(5) : '—' })));
