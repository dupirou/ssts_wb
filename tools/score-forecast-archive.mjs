// Usage: node tools/score-forecast-archive.mjs [station-id]
import { readFile } from 'node:fs/promises';
import { archivedRound } from '../src/forecast-archive.mjs';

const load = async path => JSON.parse(await readFile(new URL('../' + path, import.meta.url), 'utf8'));
const { stations } = await load('dist/data/calendar.json');
const selected = stations.filter(s => !process.argv[2] || s.id === process.argv[2]);
if (!selected.length) throw new Error('Unknown station: ' + process.argv[2]);
const dates = new Map();
const rows = [];
for (const station of selected) {
  const scores = new Map(['pre_race', 'replay', 'unknown', 'missing'].map(mode => [
    mode, { station: station.id, mode, heats: 0, advancement: [0, 0], medals: [0, 0], unscored: 0 },
  ]));
  const { items } = await load('dist/data/competitions/' + station.id + '/rounds.json');
  for (const heat of items) {
    if (heat.format !== 'individual' || heat.evidence !== 'official_results' ||
        heat.result_status?.toLowerCase() !== 'official' || !heat.round_key) continue;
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
    const entry = archivedRound(dates.get(day)[heat.round_key]);
    const group = entry?.groups.find(g => g.id === heat.id);
    const row = scores.get(group ? entry.mode : 'missing');
    row.heats++;
    const final = heat.round === 'final';
    const actual = new Set(heat.participants.filter(p => final
      ? !p.penalty && p.rank >= 1 && p.rank <= 3 && !['DNS', 'DNF'].includes(p.result)
      : ['Q', 'q', 'QA', 'qA', 'ADV', 'ADVA'].includes(p.qualification)
    ).map(p => p.athlete_id));
    const candidates = (group?.people ?? []).map(p => ({
      id: p.id, probability: final
        ? (p.medals?.length === 3 && p.medals.every(Number.isFinite) ? p.medals.reduce((a, b) => a + b) : null)
        : p.totalAdvance,
    })).filter(p => Number.isFinite(p.probability)).sort((a, b) => b.probability - a.probability);
    if (!actual.size || candidates.length < actual.size) {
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
console.table(rows.map(row => ({ ...row, advancement: ratio(row.advancement), medals: ratio(row.medals) })));
