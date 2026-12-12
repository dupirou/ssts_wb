// Run before Wrangler bundles the Worker. Forecasts stay outside the public assets directory.
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { forecastRound, loadForecastData } from '../src/private-analysis.mjs';
import { buildForecastLineups } from '../src/forecast-archive.mjs';

import { requiredAsset, readAsset } from './forecast-data.mjs';

const output = new URL('../build/private-worker.mjs', import.meta.url);
const day = new Date().toISOString().slice(0, 10);
const calendar = await requiredAsset('/data/calendar.json');
let data;
const rounds = {};
const forecastLineups = {};
for (const station of calendar.stations) {
  const { items } = await requiredAsset('/data/competitions/' + station.id + '/rounds.json');
  const schedule = await readAsset('/data/' + station.id + '.json');
  const lineups = buildForecastLineups(items, schedule?.entries);
  for (const [key, lineup] of Object.entries(lineups)) {
    if (Object.hasOwn(forecastLineups, key)) throw new Error('Duplicate forecast round: ' + key);
    forecastLineups[key] = lineup;
  }
  if (station.date_end < day) continue;
  for (const heat of items) {
    if (heat.evidence !== 'official_start_list' || heat.format !== 'individual' || heat.local_date < day) continue;
    const args = [heat.gender, heat.distance_m, heat.round_key];
    const key = JSON.stringify(args);
    if (Object.hasOwn(rounds, key)) continue;
    data ??= await loadForecastData(requiredAsset, readAsset, day);
    const groups = await forecastRound(data, ...args);
    if (groups.length) rounds[key] = groups;
  }
}
const archiveDir = new URL('../data/forecast-archive/', import.meta.url);
const archive = {};
for (const file of (await readdir(archiveDir)).filter(name => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort()) {
  Object.assign(archive, JSON.parse(await readFile(new URL(file, archiveDir), 'utf8')));
}
const source = "import { createWorker } from '../src/worker.mjs';\n" +
  'export default createWorker(' + JSON.stringify({ day, rounds, archive, forecastLineups }) + ');\n';
await mkdir(new URL('.', output), { recursive: true });
const temp = new URL(output.href + '.tmp');
await writeFile(temp, source);
await rename(temp, output);
console.log('Prepared private predictions for', Object.keys(rounds).length, 'rounds.');
