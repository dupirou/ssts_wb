import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { passages } from '../tools/build_profiles.mjs';

const model = globalThis.SSTS.profileModel;
const source = (name) => new URL('../dist/' + name, import.meta.url);
const file = (name) => readFile(source(name), 'utf8');
const json = async (name) => JSON.parse(await file('data/' + name + '.json'));
const index = await json('athletes');
const targets = await json('profile-links');
const people = [...index.items, ...index.results_only];
const profiles = new Map();
for (const { id } of people) profiles.set(id, await json('profiles/' + id));
const byName = (name) => profiles.get(people.find((p) => p.name === name)?.id);
const total = (a) => a.reduce((x, y) => x + y, 0);

test('passage order uses full clocks, resolves the finish by official rank and keeps ties unknown', () => {
  const row = (rank, laps) => ({ status: 'OK', rank, time_s: total(laps), lap_times_s: laps });
  // Archived participants have no distance_m, only the parent heat does.
  const a = row(2, [8, 8, 8, 8, 9]);
  const b = row(1, [8, 8.1, 8.02, 8.13, 8]);
  const c = row(3, [8.1, 8.1, 8.1, 8.201, 9.1]);
  const dns = { status: 'DNS' };
  const [pa, pb, pc, pd] = passages([a, b, c, dns], 500);
  assert.deepEqual(pa.places, [null, 1, 1, 1, 2]);
  assert.deepEqual(pb.places, [null, 2, 2, 2, 1]);
  assert.deepEqual(pc.places, [3, 3, 3, 3, 3]);
  assert.equal(pb.gap, 250);
  assert.equal(pc.gap, 251);
  assert.equal(model.role(pa), 'front');
  assert.equal(model.role(pb), 'chase');
  assert.equal(model.role(pc), null);
  assert.equal(pd.places, undefined);
  assert.equal(model.signals({ ...pa, size: 3 }).start, null);
  assert.equal(model.signals({ ...pa, size: 3 }).gain, null);
  assert.equal(model.signals({ ...pb, size: 3 }).gain, true);
  assert.equal(model.signals({ ...pc, size: 3 }).hold, null);
  assert.deepEqual(model.signals({ ...pb, size: 2 }), {});
  for (const bad of [
    { ...c, status: 'PEN' },
    { ...c, rank: 0 },
    { ...c, time_s: c.time_s + 0.026 },
    { ...c, lap_times_s: [0, 15, 9, 9, 9] },
    { ...c, lap_times_s: [8, 9] },
    { ...c, lap_times_s: null }
  ]) {
    const [clean, , invalid] = passages([a, b, bad], 500);
    assert.equal(clean.laps.length, 5);
    assert.equal(clean.places, undefined);
    assert.equal(invalid.laps, undefined);
  }
  assert.ok(passages([a, b, { ...c, time_s: c.time_s + 0.025 }], 500)[0].places);
  assert.equal(passages([a, c], 500)[0].places, undefined);
  assert.equal(passages([a, b, c], 500, true)[0].places, undefined);
  assert.equal(passages([a, c], 1000)[0].laps, undefined);
  assert.equal(model.median([9030, 8520, 8720, 9130]), 8875);
  assert.equal(model.median([]), null);
});

test('direct qualification, podiums and comparable rival outcomes have separate denominators', () => {
  const heat = { status: 'OK', stage: 'heats', rank: 1, time: 41225, flag: 'Q' };
  const rows = [
    heat,
    { ...heat, flag: 'QA', rep: true },
    { ...heat, flag: 'q' },
    { ...heat, flag: 'ADV', status: 'ADV', time: 39999 },
    { ...heat, flag: 'QB' },
    { status: 'DNS' },
    { status: 'PEN' },
    { ...heat, stage: 'final', group: 'B', time: 41125 },
    { ...heat, stage: 'final', group: 'A', rank: 2 },
    { stage: 'final', group: 'A', status: 'DNS' },
    { stage: 'final', group: 'A', status: 'DNF', rank: 3 }
  ];
  const stats = model.stats(rows);
  assert.deepEqual(
    [stats.starts, stats.eligible, stats.q, stats.finals, stats.podium, stats.penalties],
    [9, 6, 2, 2, 1, 1]
  );
  assert.deepEqual(stats.medals, [0, 1, 0]);
  assert.equal(stats.best.time, 41125);
  const rival = {
    ...heat,
    others: [
      ['x', 2, 41600],
      ['tie', 1, 41225],
      ['no', 3, null]
    ]
  };
  const cross = model.headToHead([
    rival,
    { ...rival, status: 'ADV' },
    { ...rival, rank: 3, others: [['x', 1, 40200]] }
  ]);
  assert.deepEqual(
    cross.map((r) => [r.id, r.wins, r.losses]),
    [['x', 1, 1]]
  );
  const starter = { size: 5, places: [1, 2, 3, 4, 1] };
  const profile = {
    reference: {
      500: {
        '2026/27': model.counts([starter, ...Array(10).fill({ size: 5, places: [4, 4, 4, 4, 4] })])
      }
    }
  };
  const first = model.differences(profile, [starter], '2026/27', 500)[0];
  assert.deepEqual([first.rate, first.other, first.base], [1, 10, 0]);
  assert.equal(model.differences(profile, [], '2025/26', 500)[0].base, null);
});

test('every directory card has a static deep link, a compact payload and resolvable comparisons', async () => {
  assert.equal(profiles.size, people.length);
  assert.equal((await readdir(source('data/profiles'))).length, profiles.size);
  for (const [alias, id] of Object.entries(targets)) {
    assert.match(alias, /^ath-[a-f0-9]{20}$/);
    assert.ok(profiles.has(id));
    assert.equal(targets[id], id);
  }
  const races = new Map();
  for (const [id, d] of profiles) {
    assert.equal(d.schema_version, 1);
    assert.equal(d.person.id, id);
    assert.equal(d.season, index.season);
    const page = await file('athletes/' + id + '/index.html');
    assert.ok(page.includes('<title>') && page.includes('运动员档案'));
    const block = page.match(
      /<script type="application\/json" id="athlete-data">([^<]+)<\/script>/
    );
    assert.ok(block && !page.includes('/data/profiles/'), id);
    assert.deepEqual(JSON.parse(block[1]), d, id);
    assert.ok(page.includes('href="/profile.css"') && page.includes('href="/profile-page.js"'));
    assert.ok(!page.includes('results-page.js'));
    assert.equal(new Set(d.relays.map((r) => r.key)).size, d.relays.length);
    for (const h of d.heats) {
      const k = h.meet + '/' + h.id;
      if (!races.has(k)) races.set(k, new Map());
      assert.ok(!races.get(k).has(id), k);
      races.get(k).set(id, h);
      assert.equal(d.meets[h.meet].season, h.season);
      assert.ok(h.day && [500, 1000, 1500].includes(h.distance));
      assert.ok(['preliminaries', 'heats', 'quarterfinal', 'semifinal', 'final'].includes(h.stage));
      assert.match(h.source, /^https:\/\//);
      if (h.laps) {
        assert.ok(model.clocked(h));
        assert.equal(h.laps.length, { 500: 5, 1000: 9, 1500: 14 }[h.distance]);
        assert.ok(h.laps.every((v) => Number.isInteger(v) && v > 0));
        assert.ok(Math.abs(total(h.laps) - h.time) <= 25);
      }
      if (h.places) {
        assert.equal(h.places.length, h.laps.length);
        assert.equal(h.places.at(-1), h.rank);
        assert.ok(h.places.every((v) => v === null || (v >= 1 && v <= h.size)));
      }
      for (const [other] of h.others || []) {
        assert.notEqual(other, id);
        assert.ok(d.rivals[other].name);
        if (other.startsWith('ath-')) assert.ok(profiles.has(other));
      }
    }
  }
  for (const group of races.values()) {
    for (const [id, h] of group) {
      // The current field is entirely in the directory. Recompute positions
      // independently from each participant's published segment clocks.
      if (h.season === index.season && h.places) {
        const field = [...group.values()].filter((r) => r.status !== 'DNS');
        assert.equal(field.length, h.size);
        assert.ok(field.every((r) => !r.partial && r.laps));
        for (let i = 0; i < h.laps.length - 1; i++) {
          const elapsed = (r) => total(r.laps.slice(0, i + 1));
          const mine = elapsed(h);
          const times = field.filter((r) => r !== h).map(elapsed);
          const ahead = times.filter((clock) => clock < mine);
          const expected = times.includes(mine) ? null : ahead.length + 1;
          assert.equal(h.places[i], expected);
          if (i === h.laps.length - 2) {
            const gap = expected > 1 ? mine - Math.max(...ahead) : undefined;
            assert.equal(h.gap, gap);
            assert.equal(model.role(h), expected === 1 ? 'front' : gap <= 250 ? 'chase' : null);
          }
        }
      }
      for (const [other, rank, time] of h.others || []) {
        if (!profiles.has(other)) continue;
        const opp = group.get(other);
        assert.equal(opp.rank, rank);
        assert.equal(opp.time, time);
        assert.ok(opp.others.some(([p, r, t]) => p === id && r === h.rank && t === h.time));
      }
    }
  }
});

test('current results, meet-only starters, variant names and Milan splits survive the join', async () => {
  const results = await json('results/index');
  assert.equal(results.profiles['isu-7792'], 'wu-dajing');
  if (index.season !== '2026/27') return;
  const firstFive = ['vancouver', 'montreal', 'seoul', 'shanghai', 'beijing'];
  const rows = [...profiles.values()].map((d) => d.heats.filter((h) => firstFive.includes(h.meet)));
  assert.equal(rows.filter((a) => a.some((h) => h.status !== 'DNS')).length, 233);
  assert.equal(
    total(
      rows.map((a) => new Set(a.filter((h) => h.status !== 'DNS').map((h) => h.distance)).size)
    ),
    588
  );
  assert.equal(new Set(rows.flat().map((h) => h.meet + '/' + h.id)).size, 923);
  assert.equal(rows.flat().length, 4948);
  const held = byName('孙龙');
  assert.equal(results.profiles['skater-long-sun'], held.person.id);
  assert.equal(results.profiles['skater-yuheng-li'], byName('李禹衡').person.id);
  assert.ok(byName('钟宇晨').heats.some((h) => h.season === '2022/23' && h.places?.length));
  assert.ok(held.heats.some((h) => h.season === '2024/25' && h.places?.length));
  assert.ok(held.heats.some((h) => h.season === held.season && h.places?.length));
  assert.ok(held.heats.some((h) => h.instance === 2));
  const double = model.series(
    held,
    held.heats.filter((h) => h.meet === '2023-24-worldcup-montreal-1' && h.distance === 1000)
  );
  assert.deepEqual(
    double.map((g) => [g.instance, g.rank]),
    [
      [1, 21],
      [2, 6]
    ]
  );
  const milan = model.series(
    held,
    held.heats.filter((h) => h.meet === '2025-26-olympics-milano-cortina' && h.distance === 1000)
  );
  assert.equal(milan[0].rank, 2);
  assert.equal(milan[0].meet.city, '米兰');
  const starts = rows.flat().filter((h) => h.status !== 'DNS');
  assert.ok(starts.filter((h) => h.laps).length >= 4468);
  const incomplete = rows.flat().filter((h) => h.partial);
  assert.ok(incomplete.every((h) => !h.places && !model.role(h)));
  assert.ok(incomplete.some((h) => h.id === 'isu-heat-20420' && h.laps));
  assert.ok(starts.filter((h) => h.places).length >= 3448);
  assert.ok(byName('钟宇晨').heats.some((h) => h.meet === 'beijing'));
  for (const [name, variant] of [
    ['Jiawei David WU', 'David WU JIA WEI'],
    ['Elizabeth RHODEHAMEL', 'Eliza RHODEHAMEL'],
    ['Sanzhar ZHANISSOV', 'Sanzhar ZHANNISOV'],
    ['Birgit RADT', 'Birgit Marja Maria RADT']
  ]) {
    const skater = byName(name);
    assert.ok(skater.person.aliases.includes(variant));
    assert.ok(skater.heats.some((h) => firstFive.includes(h.meet)));
  }
  // Check against published records, including all repeated-distance and
  // non-finishing rows. Seoul has one duplicate result with a second ISU id.
  for (const meet of firstFive) {
    const snapshot = await json('competitions/' + meet);
    const published = new Map(
      snapshot.rounds.items
        .filter(
          (h) =>
            h.format === 'individual' &&
            h.evidence === 'official_results' &&
            h.result_status === 'Official'
        )
        .map((h) => [h.id, h])
    );
    const projected = new Set();
    for (const [id, d] of profiles) {
      for (const row of d.heats.filter((h) => h.meet === meet)) {
        const group = published.get(row.id);
        const skater = group.participants.find((p) => targets[p.athlete_id] === id);
        assert.ok(skater);
        assert.equal(group.gender, d.person.gender);
        assert.equal(group.distance_m, row.distance);
        assert.equal(group.round, row.stage);
        assert.equal(skater.rank || null, row.rank || null);
        assert.equal(skater.country, d.person.country);
        assert.equal(row.size, group.participants.filter((p) => p.result !== 'DNS').length);
        if (row.stage !== 'final') assert.equal(row.flag || null, skater.qualification || null);
        projected.add(row.id);
      }
    }
    assert.equal(published.size - projected.size, meet === 'seoul' ? 1 : 0);
  }
});
