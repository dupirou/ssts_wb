/* Compile browser projections with the exact same pure model used by every results page. */
import {readFile,writeFile,mkdir,rm} from 'node:fs/promises';
import {resolve} from 'node:path';
import {buildCareer} from './build_career.mjs';
import {buildProfiles} from './build_profiles.mjs';
import '../web/results-model.js';
const model = globalThis.SSTS.resultsModel;
const out = resolve(process.argv[2] || 'dist');
const catalog = JSON.parse(await readFile(resolve(out,'data/results.json'),'utf8'));
const careerId = await buildCareer(out, catalog);
const target = resolve(out,'data/results');
await rm(target,{recursive:true,force:true});
await mkdir(resolve(target,'events'),{recursive:true});
await mkdir(resolve(target,'seasons'),{recursive:true});
const write = (path,value) => writeFile(resolve(target,path),JSON.stringify(value) + '\n');
const seasons = new Map();
const events = [];
const searchEvents = [];
const athletesById = new Map(catalog.athletes.map(person=>[person.id,person]));
for (const event of catalog.events) {
  // Summaries contain derived project states; full programme/diagnostics stay in details.
  const {results,programme,coverage_detail,...meta} = event;
  const detail_file = 'results/events/' + event.id + '.json';
  await write('events/' + event.id + '.json',{schema_version:2,...event});
  const search_rows = model.resultSearchRows(results,athletesById);
  events.push({...meta,source:{url:meta.source.url,kind:meta.source.kind},record_count:results.length,detail_file});
  searchEvents.push({id:event.id,search_rows});
  if (!seasons.has(event.season)) seasons.set(event.season,[]);
  const summary = model.summarize(event);
  seasons.get(event.season).push({id:event.id,summary});
  // Enough for a one-line recap on lists and the home page, without loading the season file.
  if (summary.totals.entries) events.at(-1).china_summary = {
    medals:summary.totals.medals,a_finals:summary.totals.a_finals,top8:summary.totals.top8,
    podium:Object.entries(summary.projects).flatMap(([project,{totals}])=>
      totals.medals.flatMap((count,i)=>Array.from({length:count},()=>({project,rank:i+1})))),
  };
}
for (const [season,items] of seasons) await write('seasons/' + season.replace('/','-') + '.json',{schema_version:2,season,items});
// Join current calendar events only when season, type and both dates identify one result.
const calendarPath = resolve(out, 'data/calendar.json');
const calendar = JSON.parse(await readFile(calendarPath, 'utf8'));
for (const [stations, kind] of [[calendar.stations || [], 'worldtour'], [calendar.championships || [], 'worlds']]) {
  for (const station of stations) {
    const matches = events.filter(event => event.season === calendar.season && event.kind === kind &&
      event.date_start === station.date_start && event.date_end === station.date_end);
    const matchingStations = stations.filter(item => item.date_start === station.date_start && item.date_end === station.date_end);
    if (matches.length !== 1 || matchingStations.length !== 1) continue;
    station.results_event_id = matches[0].id;
    if (matches[0].china_summary) station.china_summary = matches[0].china_summary;
    matches[0].schedule_path = '/events/' + calendar.season.replace('/', '-') + '/' + station.id + '/';
  }
}
await writeFile(calendarPath, JSON.stringify(calendar, null, 2) + '\n');
const profiles = await buildProfiles(out,calendar,catalog);
profiles[careerId] = 'wu-dajing';
const inventory = catalog.inventory.map(({season,kind,official_event_ids}) => ({season,kind,official_event_ids}));
await write('search.json',{schema_version:2,search_version:1,events:searchEvents});
await write('index.json',{...catalog,schema_version:2,search_version:1,search_file:'results/search.json',current_season:process.argv[3],events,inventory,profiles});
