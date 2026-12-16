/* Join a small, reviewed supplement to the results archive. No mutation or upstream fetch. */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import '../web/results-model.js';

const { included, medalResult } = globalThis.SSTS.resultsModel;
const seasonOf = (date) => {
  const start = +date.slice(0, 4) - (date.slice(5, 7) < '07' ? 1 : 0);
  return start + '/' + String(start + 1).slice(-2);
};
const positive = (n) => Number.isInteger(n) && n > 0;
const stages = new Set(['P', 'H', 'E', 'RQ', 'RS', 'QF', 'SF', 'F', 'FA', 'FB', 'FC']);
function toMillis(value) {
  const [seconds, minutes = '0'] = value.split(':').reverse();
  return Math.round((Number(minutes) * 60 + Number(seconds)) * 1000);
}

export function projectCareer(catalog, supplement) {
  const { athlete, record, early, olympics, heats, opponents } = supplement;
  const entries = [];
  const seen = new Set();
  const roundIds = new Set();
  const byResult = new Map();
  const archive = catalog.events.filter((event) =>
    event.results.some((r) => r.athlete_id === athlete.id)
  );
  assert.equal(supplement.schema_version, 1);
  for (const heat of heats) {
    assert(
      positive(heat.heat) && positive(heat.round) && !roundIds.has(heat.heat),
      'Duplicate or missing heat ID'
    );
    roundIds.add(heat.heat);
    if (!byResult.has(heat.result)) byResult.set(heat.result, []);
    byResult.get(heat.result).push(heat);
    assert(
      heat.status
        ? ['PEN', 'DNS', 'NT'].includes(heat.status)
        : positive(heat.ms) && positive(heat.rank)
    );
    for (const [id, rank] of Object.entries(heat.rivals || {})) {
      assert(
        opponents[id] &&
          'isu-' + id !== athlete.id &&
          positive(rank) &&
          heat.ms &&
          rank !== heat.rank
      );
    }
  }

  function add(meta, row, id, rounds) {
    assert(!seen.has(id), 'Duplicate individual result ' + id);
    seen.add(id);
    const meters = row.distance_m;
    const rank = row.rank;
    assert([500, 1000, 1500].includes(meters) && (rank === null || positive(rank)));
    for (const { stage, passes, ms, status, rank: place } of rounds) {
      assert(stages.has(stage));
      assert(status ? !ms && !passes : positive(ms) && positive(place));
      if (!passes) continue;
      assert.equal(passes.length, { 500: 5, 1000: 9, 1500: 14 }[meters]);
      assert(
        passes.every(
          ([time, position], i) =>
            positive(time) && positive(position) && (!i || time > passes[i - 1][0])
        )
      );
      assert(Math.abs(passes.at(-1)[0] - ms) <= 25, 'Checkpoint and finish disagree');
    }
    // A DNS in a later round does not erase earlier starts in the same event.
    const started =
      rounds.some((r) => r.status !== 'DNS') ||
      (row.status !== 'DNS' && (positive(rank) || row.status === 'PEN'));
    const times = rounds.filter((r) => r.ms).map((r) => r.ms);
    if (meta.kind === 'olympics' && row.best_time)
      assert.equal(Math.min(...times), toMillis(row.best_time), 'Olympic time mismatch');
    if (id === record.result) {
      assert.equal(meters, 500);
      assert.equal(rank, 1);
      assert.equal(meta.city, record.city);
      assert.equal(meta.season, seasonOf(record.date));
      times.push(record.ms);
    }
    entries.push({
      ...meta,
      id,
      meters,
      race: row.race_number,
      rank,
      group: row.final_group || undefined,
      status: !started && row.status !== 'DNS' ? 'unconfirmed' : row.status,
      started,
      medal: started && medalResult(row),
      best: times.length ? Math.min(...times) : null,
      rounds
    });
  }

  // Supplement only predates the site's 2014/15 catalogue. Double races keep distinct IDs.
  for (const event of early) {
    assert(event.start < '2014-07-01' && !archive.some((e) => e.official_event_id === event.id));
    for (const r of event.entries) {
      add(
        {
          season: seasonOf(event.start),
          start: event.start,
          city: event.city,
          kind: event.kind,
          url: event.url + '&type=' + r.id
        },
        { rank: r.rank, race_number: r.race, distance_m: r.meters, status: 'classified' },
        r.id,
        byResult.get(r.id) || []
      );
    }
  }
  for (const event of archive) {
    if (event.kind === 'olympics') continue;
    for (const r of event.results) {
      if (r.athlete_id !== athlete.id || r.format !== 'individual' || !included(r)) continue;
      assert(positive(r.official_result_id) && r.rank_scope === 'overall');
      add(
        {
          season: event.season,
          start: event.date_start,
          city: event.title.split(' · ').at(-1),
          kind: event.kind,
          url: event.source.url + '&type=' + r.official_result_id,
          archive: event.id
        },
        r,
        r.official_result_id,
        byResult.get(r.official_result_id) || []
      );
    }
  }
  for (const id of [...byResult.keys(), record.result])
    assert(seen.has(id), 'Unmatched ISU result ' + id);

  // Olympedia provides the round sequences. Reconcile IOC rankings and relay appearances
  // against the existing archive for the Games it covers.
  const relays = [];
  for (const game of olympics) {
    const season = seasonOf(game.year + '-02-01');
    const event = archive.find((e) => e.kind === 'olympics' && e.season === season);
    const start = event?.date_start || game.start;
    assert(start && seasonOf(start) === season, 'Missing Olympic dates for ' + game.year);
    if (game.year >= 2018) assert(event, 'Missing IOC results for ' + game.year);
    for (const r of game.entries) {
      const relay = r.meters > 1500;
      const official = event?.results.find(
        (item) =>
          item.distance_m === r.meters &&
          (relay
            ? item.members?.some((m) => m.athlete_id === athlete.id && m.rounds?.length)
            : item.athlete_id === athlete.id)
      );
      if (event)
        assert.equal(
          official?.rank,
          r.rank,
          'Olympic result or roster mismatch ' + game.year + '/' + r.meters
        );
      if (relay) {
        assert(r.rounds.length && r.rounds.every((stage) => stages.has(stage)));
        assert(!relays.some((relay) => relay.year === game.year && relay.meters === r.meters));
        relays.push({ year: game.year, ...r });
      } else {
        const row = official || {
          distance_m: r.meters,
          rank: r.rank,
          status: 'classified',
          final_group: r.group
        };
        add(
          {
            season,
            start,
            city: game.city,
            kind: 'olympics',
            url: r.url,
            archive: event?.id
          },
          row,
          'og-' + game.year + '-' + r.meters,
          r.rounds
        );
      }
    }
  }
  entries.sort(
    (a, b) => b.start.localeCompare(a.start) || a.meters - b.meters || (a.race || 0) - (b.race || 0)
  );
  return { schema_version: 1, athlete, record, entries, relays, opponents };
}

export async function buildCareer(out, catalog) {
  const source = new URL('../data/careers/wu-dajing.json', import.meta.url);
  const projection = projectCareer(catalog, JSON.parse(await readFile(source, 'utf8')));
  const target = resolve(out, 'data/careers');
  await mkdir(target, { recursive: true });
  await writeFile(resolve(target, 'wu-dajing.json'), JSON.stringify(projection) + '\n');
  return projection.athlete.id;
}
