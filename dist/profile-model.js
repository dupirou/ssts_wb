/* Shared by the offline compiler and the athlete page. Times are integer ms. */
(function () {
  'use strict';
  const site = (globalThis.SSTS = globalThis.SSTS || {});
  const metrics = [
    { id: 'start', name: '首段前二', help: '首个计时点位列前二', from: '首段' },
    {
      id: 'lead',
      from: '中段',
      name: '中段领滑',
      help: '第 3 / 5 / 7 个计时点位列第一，分别对应 500 / 1000 / 1500 米'
    },
    { id: 'gain', name: '末两圈提位', help: '剩两圈时未领滑，冲线时名次提升', from: '剩两圈' },
    { id: 'hold', name: '末圈守住前二', help: '进入末圈时排前二，冲线仍在前二', from: '进末圈' }
  ];
  const trailingGap = 250;
  function positions(p) {
    return { start: p[0], lead: p[Math.floor((p.length - 1) / 2)], gain: p.at(-3), hold: p.at(-2) };
  }
  function signals({ places: p, size }) {
    if (!p || size < 3) return {};
    const { start, lead, gain, hold } = positions(p);
    return {
      start: start ? start <= 2 : null,
      lead: lead ? lead === 1 : null,
      gain: gain > 1 && p.at(-1) ? p.at(-1) < gain : null,
      hold: hold && hold <= 2 && p.at(-1) ? p.at(-1) <= 2 : null
    };
  }
  function role(h) {
    if (h.places?.at(-2) === 1) return 'front';
    if (h.places?.at(-2) > 1 && h.gap > 0 && h.gap <= trailingGap) return 'chase';
    return null;
  }
  function counts(rows) {
    const out = Object.fromEntries(metrics.map(({ id }) => [id, [0, 0]]));
    for (const row of rows) {
      for (const [id, hit] of Object.entries(signals(row))) {
        if (hit == null) continue;
        out[id][1]++;
        if (hit) out[id][0]++;
      }
    }
    return out;
  }
  function median(values) {
    if (!values.length) return null;
    const sorted = values.slice().sort((a, b) => a - b);
    return Math.round(
      (sorted[Math.floor((values.length - 1) / 2)] + sorted[Math.floor(values.length / 2)]) / 2
    );
  }
  const qualified = (heat) => heat.stage !== 'final' && (heat.flag === 'Q' || heat.flag === 'QA');
  const eligible = (heat) => heat.stage !== 'final' && heat.status !== 'DNS';
  const clocked = (heat) => heat.status === 'OK' && heat.time > 0 && heat.rank > 0;
  function stats(rows) {
    const starts = rows.filter((h) => h.status !== 'DNS');
    const finals = starts.filter((h) => h.group === 'A');
    const medals = [1, 2, 3].map(
      (rank) => finals.filter((h) => clocked(h) && h.rank === rank).length
    );
    const times = starts.filter(clocked);
    const best = times.reduce((a, h) => (!a || h.time < a.time ? h : a), null);
    return {
      starts: starts.length,
      eligible: starts.filter(eligible).length,
      q: starts.filter(qualified).length,
      podium: medals.reduce((a, b) => a + b, 0),
      medals,
      finals: finals.length,
      best,
      penalties: starts.filter((h) => ['PEN', 'YC', 'RC'].includes(h.status)).length
    };
  }
  function match(h, season, meters) {
    return (season === 'all' || h.season === season) && h.distance === meters;
  }
  // Two starts in the same round in the old World Cups are separate events.
  const raceKey = (h) => h.meet + '/' + h.distance + '/' + (h.instance || 1);
  const rankKey = (distance, instance) => String(distance) + (instance > 1 ? '/' + instance : '');
  function series(profile, rows) {
    const groups = new Map();
    for (const h of rows) {
      const id = raceKey(h);
      if (!groups.has(id))
        groups.set(id, {
          id,
          meet: profile.meets[h.meet],
          distance: h.distance,
          instance: h.instance || 1,
          rows: []
        });
      groups.get(id).rows.push(h);
    }
    return [...groups.values()].map((g) => {
      const classification = g.meet.ranks?.[rankKey(g.distance, g.instance)];
      return { ...g, ...stats(g.rows), classification, rank: classification?.rank || null };
    });
  }
  function differences(profile, rows, season, meters) {
    const own = counts(rows);
    const fields = Object.entries(profile.reference?.[meters] || {}).filter(
      ([s]) => season === 'all' || s === season
    );
    return metrics.map((m) => {
      const [hits, n] = own[m.id];
      let nh = 0,
        ns = 0;
      for (const [, data] of fields) {
        nh += data[m.id][0];
        ns += data[m.id][1];
      }
      // Exclude this skater from the reference field.
      const other = ns - n;
      return {
        ...m,
        hits,
        n,
        rate: n ? hits / n : null,
        base: other >= 10 ? (nh - hits) / other : null,
        other
      };
    });
  }
  function headToHead(rows) {
    const rivals = new Map();
    for (const h of rows) {
      if (!clocked(h)) continue;
      for (const [id, rank, time] of h.others || []) {
        if (!rank || rank === h.rank || !time) continue;
        if (!rivals.has(id)) rivals.set(id, { id, wins: 0, losses: 0, races: [] });
        const r = rivals.get(id);
        if (h.rank < rank) r.wins++;
        else r.losses++;
        r.races.push({ h, rank, time });
      }
    }
    return [...rivals.values()].sort(
      (a, b) =>
        b.races.length - a.races.length || b.races.at(-1).h.day.localeCompare(a.races.at(-1).h.day)
    );
  }
  site.profileModel = {
    metrics,
    positions,
    signals,
    counts,
    role,
    trailingGap,
    median,
    qualified,
    eligible,
    clocked,
    stats,
    match,
    raceKey,
    rankKey,
    series,
    differences,
    headToHead
  };
})();
