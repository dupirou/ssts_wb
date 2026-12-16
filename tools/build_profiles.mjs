// Build one public, self-contained file per athlete. This compiler reads the
// staging directory, never a previous deployment or a remote service.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { isForecastResult } from '../src/forecast-archive.mjs';
import { normalizeLiveHeatRows } from '../src/prediction/live-heat.mjs';
import { observedRows, distinctHeats } from '../src/prediction/slot-observations.mjs';
import { slotId, verifiedLaps } from '../src/prediction/slot-history.mjs';
import { completeMontreal } from './prediction/protocol.mjs';

const json = async (file) => JSON.parse(await readFile(file, 'utf8'));
const source = (file) => json(new URL('../data/' + file, import.meta.url));
const positive = (value) => Number.isInteger(value) && value > 0;
const ms = (seconds) => Math.round(1000 * seconds);
const validId = /^ath-[a-f0-9]{20}$/;
const key = (gender, id) => gender + '/' + slotId(id);
const timed = (p) => p.status === 'OK' && positive(p.rank) && p.time_s > 0;
const unique = (values) => [...new Set(values)];
const compact = (value) => JSON.stringify(value) + '\n';

// Minimum roster sizes from the 2026 Montreal heat-detail audit. Some
// omissions come after the last recorded rank and cannot be detected from
// gaps in official ranks. Drop the guard automatically when the feed fills.
const montrealFields = new Map([
  [20405, 5],
  [20524, 5],
  [20419, 5],
  [20420, 5],
  [20421, 4],
  [20422, 4],
  [20423, 4],
  [20424, 4]
]);

function splits(row, meters) {
  // Archived distances live on the heat. The live normalizer also includes
  // them per participant, so supply the heat distance for both sources.
  const laps = verifiedLaps({ ...row, distance_m: meters ?? row.distance_m })?.map(ms);
  if (!timed(row) || !laps || !laps.every(positive)) return;
  if (Math.abs(laps.reduce((a, b) => a + b, 0) - ms(row.time_s)) > 25) return;
  return laps;
}

// Only a complete active field establishes passage order. No interpolation
// across missing laps. A clock tie is unknown, not an array-order tie break.
export function passages(rows, meters, partial = false) {
  const fields = rows.map((row) => ({ laps: splits(row, meters) }));
  const active = fields.filter((_, i) => rows[i].status !== 'DNS');
  if (
    partial ||
    active.length < 2 ||
    rows.some((p) => p.rank > active.length) ||
    active.some((p) => !p.laps || p.laps.length !== active[0].laps.length)
  )
    return fields;
  const elapsed = active.map(() => 0);
  for (let point = 0; point < active[0].laps.length - 1; point++) {
    for (const [i, p] of active.entries()) elapsed[i] += p.laps[point];
    const order = elapsed.slice().sort((a, b) => a - b);
    for (const [i, p] of active.entries()) {
      const pos = order.indexOf(elapsed[i]);
      const tied = order[pos + 1] === elapsed[i];
      (p.places ??= []).push(tied ? null : pos + 1);
      if (point === p.laps.length - 2 && pos > 0 && !tied) p.gap = elapsed[i] - order[pos - 1];
    }
  }
  for (const [i, p] of fields.entries()) {
    if (p.places) p.places.push(rows[i].rank);
  }
  return fields;
}

// Entry PDFs have name-derived site IDs. Prefer current numeric ISU evidence,
// then the archive's verified mappings. Never merge by surname or fuzzy text.
// These two PDF spellings lack a numeric ID. Limit each reviewed exception to
// its own meet and one exact pair of IDs, country, gender and ISU identifier.
const entryPairs = [
  ['vancouver', 'USA', 'women', 'ath-db28039908817b14b389', 'ath-e948029948fd80d8f376', 5881],
  ['seoul', 'KAZ', 'men', 'ath-077872580b1b8aae252d', 'ath-cddc13c7c1d1cd2cb0c7', 8118]
];

async function identities(index, snapshots) {
  const { mappings } = await source('heats/athlete_crosswalk.json');
  const people = new Map(index.items.map((p) => [p.id, p]));
  const evidence = new Map(),
    results = new Map();
  const add = (p, gender) => {
    if (!validId.test(p.athlete_id) || !positive(p.official_skater_id)) return;
    const id = p.athlete_id;
    if (!evidence.has(id)) evidence.set(id, new Set());
    evidence.get(id).add(key(gender, 'skr-' + p.official_skater_id));
  };
  for (const { station, rounds, entries } of snapshots) {
    for (const h of rounds) {
      if (h.format !== 'individual' || !isForecastResult(h)) continue;
      for (const p of h.participants) {
        add(p, h.gender);
        const old = results.get(p.athlete_id);
        if (!old || old.p.result === 'DNS') results.set(p.athlete_id, { p, gender: h.gender });
      }
    }
    const list = await source('distance_entries/' + station.id + '.json').catch((e) => {
      if (e.code !== 'ENOENT') throw e;
    });
    if (list?.event_id === station.id)
      for (const l of list.lists) {
        for (const p of l.participants)
          if (people.get(p.athlete_id)?.country === p.country) add(p, l.gender);
      }
    for (const [event, country, gender, id, other, official] of entryPairs) {
      if (index.season !== '2026/27' || event !== station.id || people.has(other)) continue;
      const listed = entries.some(
        (p) => p.athlete_id === id && p.country === country && p.gender === gender
      );
      const published = rounds.some(
        (h) =>
          h.format === 'individual' &&
          h.gender === gender &&
          isForecastResult(h) &&
          h.participants.some(
            (p) =>
              p.athlete_id === other && p.official_skater_id === official && p.country === country
          )
      );
      if (listed && published) add({ athlete_id: id, official_skater_id: official }, gender);
    }
  }
  const link = new Map(),
    aliases = new Map(),
    keys = new Map();
  function bind(person) {
    const { id, gender } = person;
    assert(validId.test(id), 'Unexpected athlete route ID');
    const proof = evidence.get(id);
    const mapping = mappings[id];
    // Existing reviewed crosswalk for entrants without a new official ID.
    // A current numeric ID always supersedes the older name-based link.
    const verified = ['rounds_official_skater_id', 'normalized_name_country_gender'].includes(
      mapping?.source
    );
    const token =
      proof?.size === 1
        ? [...proof][0]
        : !proof && verified
          ? key(gender, mapping.athlete_id)
          : null;
    const stable = token?.startsWith(gender + '/') ? token : key(gender, id);
    const existing = link.get(stable);
    if (existing && existing.country === person.country && existing.gender === gender) {
      aliases.set(id, existing.id);
      existing.aliases = unique(
        [...(existing.aliases || []), person.name, person.name_latin].filter(
          (s) => s && s !== existing.name
        )
      );
      return existing;
    }
    keys.set(id, stable);
    link.set(stable, person);
    return person;
  }
  for (const p of people.values()) bind(p);
  // Do not inflate the official entry list with a late starter found only in results.
  index.results_only = [];
  for (const [id, { p, gender }] of results) {
    if (people.has(id) || !validId.test(id)) continue;
    const added = {
      id,
      name: p.name,
      name_latin: p.name_latin,
      country: p.country,
      gender,
      events: []
    };
    if (bind(added) === added) {
      index.results_only.push(added);
      people.set(id, added);
    }
  }
  for (const [id, canonical] of aliases) {
    if (people.has(id)) keys.set(id, keys.get(canonical));
  }
  const canonical = (id) => aliases.get(id) || id;
  const lookup = (id, gender, official) => {
    const k = keys.get(canonical(id));
    return k?.startsWith(gender + '/')
      ? k
      : key(gender, positive(official) ? 'skr-' + official : id);
  };
  return { people, keys, link, aliases, canonical, lookup };
}

async function currentMeets(root, calendar) {
  const out = [];
  for (const station of [...calendar.stations, ...(calendar.championships || [])]) {
    const file = await json(resolve(root, 'competitions', station.id + '.json')).catch((e) => {
      if (e.code !== 'ENOENT') throw e;
    });
    if (!file) continue;
    out.push({
      station,
      rounds: file.rounds.items,
      rankings: file.rankings.items,
      entries: file.entries.items
    });
  }
  return out.sort((a, b) => a.station.date_start.localeCompare(b.station.date_start));
}

function recentHeats({ rounds, station }, ids, season) {
  const heats = [];
  for (const h of rounds) {
    if (
      !isForecastResult(h) ||
      h.format !== 'individual' ||
      ![500, 1000, 1500].includes(h.distance_m)
    )
      continue;
    const normalized = normalizeLiveHeatRows(h, station, {}, season);
    const rows = observedRows(h, normalized.rows).map((p, i) => {
      const raw = h.participants[i];
      return {
        ...p,
        athlete_id: ids.lookup(raw.athlete_id, h.gender, raw.official_skater_id).split('/')[1],
        qual_flag_raw: raw.qualification,
        penalty_code: raw.penalty?.infringement_code,
        name: raw.name
      };
    });
    heats.push({
      ...h,
      rows,
      key: h.round_key,
      time: h.source_start,
      final_group: h.group,
      session_type: normalized.session_type
    });
  }
  return distinctHeats(heats);
}

import '../web/profile-model.js';

function archiveDestinations(catalog, ids, links, archiveResults, profiles) {
  // The Chinese results archive uses its own permanent IDs. Include only
  // verified destinations, so viewing results never downloads the directory.
  const destinations = {};
  for (const athlete of catalog.athletes) {
    const matches = unique(
      [
        links[athlete.id],
        ...(athlete.official_skater_ids || []).map(
          (n) => ids.link.get(key(athlete.gender, 'skr-' + n))?.id
        )
      ].filter(Boolean)
    );
    // Some legacy Chinese index entries have no ISU number. This fallback
    // creates a link only. It never combines heat records or creates an ID.
    if (!matches.length && !athlete.official_skater_ids?.length) {
      const results = archiveResults.get(athlete.id);
      for (const p of ids.people.values()) {
        if (
          p.country !== 'CHN' ||
          p.gender !== athlete.gender ||
          !p.name_latin ||
          p.name !== athlete.name ||
          !athlete.aliases?.includes(p.name_latin)
        )
          continue;
        const data = profiles.get(ids.keys.get(p.id));
        if (
          results?.length >= 2 &&
          results.every(
            ([event, distance, rank]) => data.meets[event]?.ranks?.[distance]?.rank === rank
          )
        )
          matches.push(p.id);
      }
    }
    const p = ids.people.get(matches[0]);
    if (matches.length === 1 && p?.country === 'CHN' && p.gender === athlete.gender)
      destinations[athlete.id] = p.id;
  }
  return destinations;
}

export async function buildProfiles(out, calendar, catalog) {
  const root = resolve(out, 'data');
  const index = await json(resolve(root, 'athletes.json'));
  const snapshots = await currentMeets(root, calendar);
  const ids = await identities(index, snapshots);
  const registry = new Map((await source('heats/athletes.json')).items.map((p) => [p.id, p]));
  const china = new Map(
    catalog.athletes.flatMap((a) =>
      (a.official_skater_ids || []).map((i) => [key(a.gender, 'skr-' + i), a])
    )
  );
  const penalties = await json(resolve(root, 'penalties/index.json'));
  const protocols = await json(new URL('./prediction/montreal-960.json', import.meta.url));
  const meets = new Map(),
    startTimes = new WeakMap(),
    participation = new Map(),
    pool = new Map(),
    helmets = new Map(),
    profiles = new Map();
  const historic = new Map();
  const eventById = new Map(catalog.events.map((e) => [e.id, e]));
  for (const id of ids.people.keys()) {
    const k = ids.keys.get(id);
    profiles.set(k, { meets: {}, heats: [], rivals: {}, relays: [] });
  }

  function record(meet, h, rows, fallback) {
    const stage = h.round,
      group = h.final_group;
    const participants = rows.map((p) => {
      const k = key(h.gender, p.athlete_id);
      const person = ids.link.get(k);
      const entry = registry.get(p.athlete_id);
      return {
        key: k,
        id: person?.id || p.athlete_id,
        name: person?.name || china.get(k)?.name || entry?.name_zh || p.name || entry?.name,
        country: p.country
      };
    });
    const size = rows.filter((p) => p.status !== 'DNS').length;
    const expected =
      meet.id === 'montreal' && meet.season === '2026/27'
        ? montrealFields.get(Number(h.id.replace('isu-heat-', '')))
        : null;
    const partial = rows.length < (expected || 0) || rows.some((p) => p.rank > size);
    const passage = passages(rows, h.distance_m, partial);
    const aggregate = [h.gender, h.distance_m, meet.season].join('|');
    if (!pool.has(aggregate)) pool.set(aggregate, []);
    for (const [i, p] of rows.entries()) {
      const { key: k } = participants[i];
      const prof = profiles.get(k);
      const trace = { ...passage[i], size, partial: partial || undefined };
      pool.get(aggregate).push(trace);
      if (!prof) continue;
      prof.meets[meet.id] ??= { ...meet };
      const state = stage === 'final' ? null : p.qual_flag_raw || p.qual_type;
      const one = {
        meet: meet.id,
        season: meet.season,
        day: h.local_date,
        id: h.id,
        distance: h.distance_m,
        instance: h.event_distance_instance > 1 ? h.event_distance_instance : undefined,
        stage,
        group: group || undefined,
        rep: h.session_type === 'REPECHAGE' || undefined,
        no: h.heat_number,
        lane: positive(p.starting_position) ? p.starting_position : undefined,
        status: p.status,
        rank: positive(p.rank) ? p.rank : undefined,
        time: p.time_s > 0 ? ms(p.time_s) : undefined,
        flag: state && state !== 'OUT' ? state : undefined,
        code: p.penalty_code || undefined,
        ...trace,
        source: fallback?.has(p) ? protocols.url : h.source_url || meet.url
      };
      if (timed(p)) {
        one.others = [];
        for (const [j, q] of rows.entries()) {
          if (j === i || !timed(q)) continue;
          const { id, name, country } = participants[j];
          if (!name || id === participants[i].id) continue;
          const rival = ids.people.get(id);
          prof.rivals[id] = {
            name,
            country,
            name_latin: rival?.name_latin,
            aliases: rival?.aliases
          };
          one.others.push([id, q.rank, ms(q.time_s)]);
        }
      }
      startTimes.set(one, Date.parse(h.start_time_utc || h.source_start));
      prof.heats.push(one);
    }
  }
  for (const meta of (await source('heats/events.json')).items
    .slice()
    .sort((a, b) => a.date_start.localeCompare(b.date_start))) {
    if (meta.date_start < '2022-07-01' || meta.season >= calendar.season) continue;
    const file = await source('heats/' + meta.file);
    const event = completeMontreal(file);
    const old = event !== file ? new Set(file.heats.flatMap((h) => h.participants)) : null;
    const fromPdf = old
      ? new Set(event.heats.flatMap((h) => h.participants.filter((p) => !old.has(p))))
      : null;
    // The two catalogues sometimes use different slugs (e.g. Milano).
    // Require one season, event kind and exact date range for that fallback.
    const matches = catalog.events.filter(
      (e) =>
        e.season === meta.season &&
        e.kind === meta.kind &&
        e.date_start === meta.date_start &&
        e.date_end === meta.date_end
    );
    const official = eventById.get(meta.event_id) || (matches.length === 1 ? matches[0] : null);
    const title = official?.title || event.city;
    if (official) historic.set(meta.event_id, official);
    const meet = {
      id: meta.event_id,
      season: meta.season,
      city: title.split(' · ').at(-1),
      title,
      date: meta.date_start,
      kind: meta.kind,
      url: official?.source?.url || file.source?.url
    };
    meets.set(meet.id, meet);
    for (const h of event.heats) record(meet, h, h.participants, fromPdf);
  }

  const archiveResults = new Map();
  for (const snapshot of snapshots) {
    const { station, entries, rounds, rankings } = snapshot;
    const match = catalog.events.find(
      (e) =>
        e.season === calendar.season &&
        e.date_start === station.date_start &&
        e.date_end === station.date_end
    );
    for (const r of match?.results || []) {
      if (r.format !== 'individual' || !positive(r.rank)) continue;
      if (!archiveResults.has(r.athlete_id)) archiveResults.set(r.athlete_id, []);
      archiveResults.get(r.athlete_id).push([station.id, r.distance_m, r.rank]);
    }
    const meet = {
      id: station.id,
      season: calendar.season,
      city: station.city,
      title: match?.title || station.city,
      date: station.date_start,
      kind: match?.kind,
      url: station.source_url,
      live: true
    };
    meets.set(meet.id, meet);
    for (const h of recentHeats(snapshot, ids, calendar.season)) record(meet, h, h.rows);
    for (const h of rounds) {
      if (!isForecastResult(h)) continue;
      if (h.format === 'individual') {
        for (const p of h.participants) {
          const id = ids.canonical(p.athlete_id);
          if (!positive(p.helmet_number)) continue;
          if (!helmets.has(id)) helmets.set(id, new Map());
          helmets.get(id).set(station.id + '/' + p.helmet_number, p.helmet_number);
        }
      }
      if (h.format !== 'relay') continue;
      for (const team of h.participants) {
        if (team.result === 'DNS' || team.members?.length !== 4) continue;
        const members = team.members.map((m) => ids.canonical(m.athlete_id));
        if (new Set(members).size !== 4) continue;
        for (const member of members) {
          const person = ids.people.get(member);
          const prof = profiles.get(ids.keys.get(member));
          if (
            !prof ||
            person.country !== team.country ||
            (h.gender !== 'mixed' && h.gender !== person.gender)
          )
            continue;
          const token = [station.id, h.distance_m, h.source_start, h.round_key, h.heat_number].join(
            '/'
          );
          if (prof.relays.some((r) => r.key === token)) continue;
          prof.relays.push({
            key: token,
            meet: station.id,
            day: h.local_date,
            distance: h.distance_m,
            stage: h.round,
            group: h.group,
            rank: team.rank,
            result: team.result,
            source: h.source_url
          });
          prof.meets[meet.id] ??= { ...meet };
        }
      }
    }
    for (const p of entries) {
      participation.set(ids.canonical(p.athlete_id) + '/' + station.id, p.participation);
    }
    for (const r of rankings) {
      if (r.format !== 'individual' || !positive(r.rank)) continue;
      const id = ids.canonical(r.athlete_id);
      const p = ids.people.get(id);
      const prof = profiles.get(ids.keys.get(id));
      if (!prof || p.gender !== r.gender || p.country !== r.country) continue;
      if (r.ranking_type === 'event' && prof.meets[meet.id]) {
        const table = (prof.meets[meet.id].ranks ??= {});
        table[r.distance_m] = { rank: r.rank, source: r.source_url };
      }
      if (
        r.ranking_type === 'world_tour' &&
        index.ranking_as_of.some((e) => e.event_id === meet.id)
      ) {
        p.season_rankings ??= [];
        if (!p.season_rankings.some((a) => a.distance_m === r.distance_m))
          p.season_rankings.push({ distance_m: r.distance_m, rank: r.rank });
      }
    }
  }

  const reference = {};
  for (const [group, rows] of pool) {
    const [gender, distance, year] = group.split('|');
    const byDistance = (reference[gender] ??= {});
    (byDistance[distance] ??= {})[year] = globalThis.SSTS.profileModel.counts(rows);
  }
  const dir = resolve(root, 'profiles');
  await mkdir(dir, { recursive: true });
  const links = Object.fromEntries([...ids.people.keys()].map((id) => [id, id]));
  for (const [other, id] of ids.aliases) links[other] = id;
  const destinations = archiveDestinations(catalog, ids, links, archiveResults, profiles);
  // An event classification is independent of a heat's finishing place.
  // The older World Cups can stage a distance twice at the same venue.
  for (const [meet, official] of historic) {
    for (const r of official.results) {
      if (r.format !== 'individual' || r.rank_scope !== 'overall' || !positive(r.rank)) continue;
      const id = destinations[r.athlete_id];
      const data = profiles.get(ids.keys.get(id));
      if (!data || ids.people.get(id).gender !== r.gender) continue;
      const part = r.race_number || 1;
      if (
        !data.heats.some(
          (h) => h.meet === meet && h.distance === r.distance_m && (h.instance || 1) === part
        )
      )
        continue;
      const ranks = (data.meets[meet].ranks ??= {});
      const slot = globalThis.SSTS.profileModel.rankKey(r.distance_m, part);
      const sourceUrl = r.source_url?.includes('.pdf') ? r.source_url : official.source.url;
      const page =
        sourceUrl.endsWith('.pdf') && positive(r.source_page) ? '#page=' + r.source_page : '';
      assert(!ranks[slot], 'Duplicate historical classification');
      ranks[slot] = { rank: r.rank, source: sourceUrl + page };
    }
  }
  for (const [id, p] of ids.people) {
    const k = ids.keys.get(id);
    const data = profiles.get(k);
    // Keep the official events array intact, including athletes who never started.
    const numbers = unique([...(helmets.get(id)?.values() || [])]);
    if (!p.helmet_number && numbers.length === 1) {
      p.helmet_number = numbers[0];
      p.helmet_source_events = unique(
        [...helmets.get(id).keys()].map((key) => key.split('/')[0])
      ).sort();
    }
    p.season_rankings?.sort((a, b) => a.distance_m - b.distance_m);
    const distances = unique(
      data.heats.filter((h) => h.status !== 'DNS').map((h) => h.distance)
    ).sort((a, b) => a - b);
    const year = calendar.season;
    const penalty = penalties.items.find(
      (r) => ids.canonical(r.athlete_id) === id && p.country === r.country && p.gender === r.gender
    );
    const skater = {
      schema_version: 1,
      season: year,
      person: {
        ...p,
        events: p.events.map((e) => ({
          ...e,
          participation: participation.get(id + '/' + e.event_id)
        }))
      },
      asOf: index.ranking_as_of.map((s) => s.city),
      penalty: penalty
        ? {
            count: penalty.total,
            asOf: meets.get(penalties.through_event_id)?.city,
            source: penalties.source_url
          }
        : undefined,
      ...data,
      reference: Object.fromEntries(distances.map((d) => [d, reference[p.gender][d]]))
    };
    const stage = { preliminaries: 0, heats: 1, quarterfinal: 2, semifinal: 3, final: 4 };
    const order = (h) => (h.rep ? 2 + stage[h.stage] / 10 : stage[h.stage] * 2);
    data.heats.sort(
      (a, b) =>
        a.day.localeCompare(b.day) ||
        startTimes.get(a) - startTimes.get(b) ||
        order(a) - order(b) ||
        (a.no || 0) - (b.no || 0)
    );
    await writeFile(resolve(dir, id + '.json'), compact(skater));
  }
  await writeFile(resolve(root, 'profile-links.json'), compact(links));
  await writeFile(resolve(root, 'athletes.json'), JSON.stringify(index, null, 2) + '\n');
  return destinations;
}
