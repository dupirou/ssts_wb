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
;
/* Personal results and evidence, loaded only on an athlete's route. */
(function () {
  'use strict';
  const site = window.SSTS;
  const { h, s, fill, select, athleteMatches } = site.ui;
  const model = site.profileModel;
  const gapLimit = model.trailingGap / 1000 + ' 秒';
  const { profileHref } = site.navigation;
  const stages = {
    preliminaries: '初赛',
    heats: '预赛',
    quarterfinal: '1/4 决赛',
    semifinal: '半决赛',
    final: '决赛'
  };
  const flags = {
    Q: '直通',
    QA: '直通',
    q: '按成绩晋级',
    qA: '按成绩晋级',
    ADV: '判进',
    ADVA: '判进',
    ADVB: '判进 B 组',
    QB: '进 B 组',
    qB: '进 B 组'
  };
  const resultLabels = {
    PEN: '判罚',
    YC: '黄牌',
    RC: '红牌',
    DNF: '未完赛',
    DNS: '未起跑',
    NO_TIME: '无计时',
    ADV: '判进'
  };
  const colors = ['gold', 'silver', 'bronze'];
  const uniq = (items) => [...new Set(items)];
  const el = (tag, cls, ...kids) => h(tag, { class: 'sk-' + cls }, kids);
  const note = (...kids) => el('span', 'note', kids);
  const num = (text, cls = '') => h('b', { class: 'num ' + cls, text });
  const btn = (cls, props, ...kids) =>
    h('button', { type: 'button', class: 'sk-' + cls, ...props }, kids);
  const heading = (title, ...more) => el('div', 'heading', h('h2', { text: title }), more);
  const percent = (x) => (x == null ? '—' : Math.round(x * 100) + '%');
  const roundName = (r) =>
    r.group ? r.group + ' 组决赛' : (r.rep ? '复活赛 · ' : '') + stages[r.stage];
  const raceName = (g) => g.meet.title + (g.instance > 1 ? ' ②' : '');
  const geo = (p) =>
    h('span', { class: p.country === 'CHN' ? 'athlete-china' : 'sk-nation', text: p.country });
  function duration(ms) {
    if (!ms) return '—';
    const minutes = Math.floor(ms / 60000);
    const sec = ((ms % 60000) / 1000).toFixed(3);
    return minutes ? minutes + ':' + sec.padStart(6, '0') : sec;
  }
  function external(url, text) {
    if (typeof url !== 'string' || !url.startsWith('https://')) return null;
    return h(
      'a',
      { href: url, target: '_blank', rel: 'noopener noreferrer', class: 'sk-external' },
      text,
      ' ↗'
    );
  }
  function linkToList() {
    let target = '/athletes/';
    if (document.referrer) {
      const from = new URL(document.referrer);
      if (from.origin === location.origin && from.pathname === '/athletes/') target += from.search;
    }
    return h('a', { href: target, class: 'sk-back' }, glyph('back'), '运动员');
  }
  function glyph(name) {
    const paths = {
      back: 'M20 12H4m7-7-7 7 7 7',
      up: 'M12 20V4m-7 7 7-7 7 7',
      compare: 'M3 7h17l-4-4m5 14H4l4 4',
      chevron: 'm6 9 6 6 6-6',
      close: 'M6 6l12 12M6 18 18 6',
      copy: 'M9 9h11v12H9zM4 15H3V3h11v1',
      info: 'M12 11v5m0-9v.2M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0',
      time: 'M12 10v4l3 2M9 2h6M12 2v3m6 2 2-2M20 13a8 8 0 1 1-16 0 8 8 0 1 1 16 0',
      chart: 'm3 17 6-7 4 4 8-9m-6 0h6v6',
      list: 'M4 6h16M4 12h16M4 18h16'
    };
    return s(
      'svg',
      {
        viewBox: '0 0 24 24',
        width: 18,
        height: 18,
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': 1.8,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        'aria-hidden': true
      },
      s('path', { d: paths[name] })
    );
  }
  function panel(cls, ...kids) {
    return h('section', { class: 'panel sk-' + cls }, kids);
  }
  function track() {
    return s(
      'svg',
      {
        viewBox: '0 0 480 225',
        class: 'sk-track',
        'aria-hidden': true,
        fill: 'none',
        stroke: 'currentColor'
      },
      s(
        'g',
        { transform: 'rotate(-14 240 112)' },
        [0, 9, 18, 27].map((i) =>
          s('rect', {
            x: 28 + i,
            y: 14 + i,
            width: 424 - 2 * i,
            height: 196 - 2 * i,
            rx: 98 - i,
            opacity: i === 18 ? 0.42 : 0.18
          })
        ),
        s('path', {
          d: 'M248 32h106a80 80 0 0 1 80 80',
          stroke: 'var(--accent)',
          'stroke-width': 3,
          'stroke-linecap': 'round'
        }),
        s('circle', {
          cx: 434,
          cy: 112,
          r: 6,
          fill: 'var(--accent)',
          stroke: 'var(--panel)',
          'stroke-width': 2
        })
      )
    );
  }
  function titleBlock(p) {
    const name = p.name;
    return el(
      'div',
      'identity',
      el(
        'div',
        'meta',
        geo(p),
        p.gender === 'women' ? '女子' : '男子',
        p.helmet_number ? el('span', 'helmet', '头盔号 ', num(p.helmet_number)) : null
      ),
      el(
        'div',
        'name',
        h('h1', { class: name.length > 13 ? 'sk-long' : '', text: name }),
        p.name_latin && p.name_latin !== name ? el('span', 'latin', p.name_latin) : null
      )
    );
  }
  function standing(data) {
    const p = data.person;
    const ranks = p.season_rankings || [];
    if (!ranks.length) return null;
    return el(
      'div',
      'standings',
      el(
        'div',
        'meta',
        data.season + ' 世巡赛排名',
        data.asOf?.length ? note('截至' + data.asOf.join('、') + '站') : null
      ),
      h(
        'dl',
        {},
        ranks.map((r) =>
          h(
            'div',
            {},
            h('dt', { text: r.distance_m + ' 米' }),
            h('dd', {}, num(r.rank, r.rank <= 3 ? 'gold-text' : ''), ' 名')
          )
        )
      )
    );
  }
  function entryList(data) {
    const p = data.person;
    if (!p.events?.length) return null;
    return panel(
      'registration',
      heading('报名记录', note(data.season)),
      el(
        'div',
        'entry-list',
        p.events.map((ev) =>
          h(
            'a',
            {
              href:
                site.navigation.eventHref(ev.event_id, ev.season) +
                '?view=athletes&country=' +
                p.country +
                '#athlete-' +
                p.id
            },
            ev.city,
            note(ev.participation === 'substitute' ? '替补' : '报名'),
            ' ›'
          )
        )
      )
    );
  }
  function hero(data, scope, actions) {
    const p = data.person;
    const { stats, year, meters } = scope;
    const best = stats.best;
    const period =
      year === 'all' ? '所选项目最快' : year === data.season ? '赛季最快' : year + ' 最快';
    const right = best
      ? btn(
          'personal-best',
          {
            onclick: () => actions.reveal(best),
            'aria-label': meters + ' 米' + period + ' ' + duration(best.time) + '，查看该组'
          },
          track(),
          el('span', 'best-title', meters + ' 米 · ' + period),
          num(duration(best.time)),
          el('span', 'best-venue', data.meets[best.meet].city, ' · ', roundName(best), ' ›')
        )
      : null;
    return panel('hero', el('div', 'intro', titleBlock(p), standing(data)), right);
  }
  function totals(scope) {
    const { stats, games } = scope;
    const line = (title, value, sub) =>
      el('div', 'total', h('dt', { text: title }), h('dd', {}, value, sub ? note(sub) : null));
    const entered = games.filter((g) => g.starts > 0);
    const breakdown = stats.medals
      .map((n, i) => (n ? n + [' 金', ' 银', ' 铜'][i] : ''))
      .filter(Boolean)
      .join(' ');
    return h(
      'dl',
      { class: 'sk-totals' },
      line(
        '实际起跑',
        num(stats.starts + ' 组'),
        uniq(entered.map((g) => g.meet.id)).length + ' 站'
      ),
      line(
        '直通率',
        num(stats.eligible ? percent(stats.q / stats.eligible) : '—'),
        stats.eligible ? stats.q + ' / ' + stats.eligible + ' 组' : null
      ),
      line(
        'A 组决赛',
        num(stats.finals + ' 次'),
        entered.length ? '出赛 ' + entered.length + ' 次' : null
      ),
      line('登上领奖台', num(stats.podium + ' 次', stats.podium ? 'gold-text' : ''), breakdown)
    );
  }
  function segment(name, options, value, change) {
    return h(
      'div',
      { class: 'sk-segment', role: 'group', 'aria-label': name },
      options.map(([id, label]) =>
        btn(
          'option',
          { 'aria-pressed': String(value === id), onclick: () => change(id), 'data-value': id },
          label
        )
      )
    );
  }
  // HTML markers remain legible at any width. The line joining them is
  // decorative, and a missing result breaks the path.
  function chart(items, type, action) {
    const points = items.map((p) => p.value).filter(Number.isFinite);
    if (!points.length) return el('p', 'blank', '暂无成绩');
    const peak = Math.min(...points);
    const min = type === 'rate' ? -1 : peak;
    const max = type === 'rate' ? 0 : Math.max(...points);
    const coords = items.map((o, i) => ({
      x: ((i + 0.5) / items.length) * 100,
      y: o.value == null ? 50 : min === max ? 50 : 18 + ((o.value - min) / (max - min)) * 62
    }));
    const path = coords
      .map(({ x, y }, i) =>
        items[i].value == null ? '' : (i && items[i - 1].value != null ? 'L' : 'M') + x + ',' + y
      )
      .join(' ');
    const fillPath =
      items.every((p) => p.value != null) && points.length > 1
        ? path + ' L' + coords.at(-1).x + ',100 L' + coords[0].x + ',100 Z'
        : '';
    return el(
      'div',
      'scroll',
      h(
        'div',
        { class: 'sk-plot', style: { '--n': items.length } },
        s(
          'svg',
          { viewBox: '0 0 100 100', preserveAspectRatio: 'none', 'aria-hidden': true },
          s(
            'defs',
            {},
            s(
              'linearGradient',
              { id: 'sk-fade', x1: 0, x2: 0, y1: 0, y2: 1 },
              s('stop', { offset: '0%', 'stop-color': 'currentColor', 'stop-opacity': 0.19 }),
              s('stop', { offset: '100%', 'stop-color': 'currentColor', 'stop-opacity': 0 })
            )
          ),
          [18, 49, 80].map((y) =>
            s('line', {
              x1: 0,
              x2: 100,
              y1: y,
              y2: y,
              stroke: 'currentColor',
              'stroke-dasharray': '3 4',
              opacity: 0.27,
              'vector-effect': 'non-scaling-stroke'
            })
          ),
          fillPath ? s('path', { d: fillPath, fill: 'url(#sk-fade)' }) : null,
          s('path', {
            d: path,
            stroke: 'currentColor',
            fill: 'none',
            'stroke-width': 2.4,
            'vector-effect': 'non-scaling-stroke',
            'stroke-linejoin': 'round'
          })
        ),
        items.map((o, i) =>
          btn(
            'point',
            {
              title: o.title,
              'aria-label': o.title,
              onclick: () => action(o),
              style: { '--y': coords[i].y + '%' },
              'data-peak': o.value === peak ? 'yes' : null
            },
            el('span', 'point-inner', num(o.text), o.value != null ? el('i', 'dot') : null),
            el('span', 'tick', o.label)
          )
        )
      )
    );
  }

  function oneMeet(game, actions) {
    return panel(
      'one-meet',
      heading(raceName(game), game.rank ? note('单项第 ' + game.rank + ' 名') : null),
      el(
        'div',
        'rounds',
        game.rows.map((row) =>
          btn(
            'mini-heat',
            { onclick: () => actions.reveal(row) },
            h('span', { text: roundName(row) }),
            note(row.rank ? '组内第 ' + row.rank + ' 名' : stageResult(row)),
            num(duration(row.time), row === game.best ? 'sk-fast' : ''),
            glyph('chevron')
          )
        )
      )
    );
  }

  function trend(scope, actions) {
    const { games, year } = scope;
    if (games.length === 1) return oneMeet(games[0], actions);
    const byYear = year === 'all';
    const sets = byYear
      ? uniq(games.filter((g) => g.starts).map((g) => g.meet.season)).map((s) => ({
          label: s,
          year: s,
          rows: games.filter((g) => g.meet.season === s).flatMap((g) => g.rows)
        }))
      : games.map((g) => ({ label: g.meet.city + (g.instance > 1 ? ' ②' : ''), g, rows: g.rows }));
    const canRank = !byYear && games.some((g) => g.rank);
    const options = [
      ...(canRank ? [['rank', '名次']] : []),
      ['time', '最快用时'],
      ['rate', '直通率']
    ];
    const wrap = panel('trend');
    function draw(type) {
      const items = sets.map((a) => {
        const st = model.stats(a.rows);
        const value =
          type === 'rank'
            ? a.g.rank
            : type === 'time'
              ? st.best?.time
              : st.eligible
                ? -st.q / st.eligible
                : null;
        const text =
          value == null
            ? '—'
            : type === 'rank'
              ? value + ' 名'
              : type === 'time'
                ? duration(value)
                : percent(-value);
        return {
          ...a,
          value,
          text,
          title: (a.g ? raceName(a.g) : a.year) + ' · ' + text + '，查看明细'
        };
      });
      const canShow = items.some((p) => p.value != null);
      fill(
        wrap,
        heading(
          byYear ? '历季表现' : '分站表现',
          segment('走势指标', options, type, (newType) => {
            actions.trend(newType);
            draw(newType);
            wrap.querySelector('[aria-pressed="true"]').focus({ preventScroll: true });
          })
        ),
        chart(items, type, (item) => (item.g ? actions.station(item.g) : actions.year(item.year))),
        canShow
          ? el(
              'div',
              'trend-note',
              glyph('chart'),
              type === 'rank'
                ? '单项最终名次'
                : type === 'rate'
                  ? '直接晋级组数 / 非决赛起跑组数'
                  : '每' + (byYear ? '季' : '站') + '最快完赛时间',
              note(byYear ? '选择赛季查看' : '选择分站查看')
            )
          : null
      );
    }
    const initial = options.some(([type]) => type === scope.trend)
      ? scope.trend
      : canRank
        ? 'rank'
        : sets.some((a) => model.stats(a.rows).best)
          ? 'time'
          : 'rate';
    draw(initial);
    return wrap;
  }

  function explain() {
    return btn(
      'help',
      {
        'aria-haspopup': 'dialog',
        onclick: () =>
          dialog(
            '统计口径',
            el(
              'div',
              'definitions',
              h('p', {
                text: '直通按 Q 或 QA 统计，含复活赛，不含决赛和未起跑。领奖台只计 A 组前三。'
              }),
              h('p', {
                text: '位置由分圈累计用时推算，限全组起跑者分圈完整的比赛。并列点不分先后。'
              }),
              h('p', {
                text: '以下四项限至少三人起跑。参照值按所选赛季、同性别同距离的其他选手参赛人次计算。'
              }),
              h(
                'dl',
                {},
                model.metrics.map((m) =>
                  h('div', {}, h('dt', { text: m.name }), h('dd', { text: m.help }))
                )
              ),
              h('p', {
                text:
                  '进末圈时排第一记为领滑。落后前一名不超过 ' +
                  gapLimit +
                  '记为紧跟。两类分别取末圈中位用时。计时点无法判断全圈滑行位置或跟滑收益。'
              })
            )
          )
      },
      glyph('info'),
      '统计口径'
    );
  }
  function technique(data, scope, actions) {
    const { rows, year, meters } = scope;
    const metrics = model.differences(data, rows, year, meters).filter((m) => m.n);
    if (!metrics.length) return null;
    const line = (m) => {
      const label =
        m.name +
        ' ' +
        m.hits +
        ' / ' +
        m.n +
        ' 组' +
        (m.base != null ? '，其他选手 ' + percent(m.base) : '');
      return btn(
        'metric',
        {
          'data-signal': m.id,
          style: { '--value': percent(m.rate) },
          'aria-label': label + '，查看样本',
          title: label + ' · ' + m.help,
          onclick: () => actions.filter(m.id)
        },
        h('span', { text: m.name }),
        el(
          'span',
          'rail',
          el('i', 'bar'),
          m.base != null ? h('i', { class: 'sk-marker', style: { left: percent(m.base) } }) : null
        ),
        num(percent(m.rate)),
        note(m.hits + '/' + m.n),
        glyph('chevron')
      );
    };
    const body = el('div', 'metrics', metrics.map(line));
    // Highlight one observed contrast only when both rates have a denominator.
    // Never assign a permanent style to a skater on the strength of a few starts.
    const focus = metrics
      .filter((m) => m.n >= 5 && m.base != null && Math.abs(m.rate - m.base) >= 0.1)
      .sort((a, b) => Math.abs(b.rate - b.base) - Math.abs(a.rate - a.base))[0];
    return panel(
      'tech',
      heading('比赛特点', explain()),
      el(
        'div',
        'legend',
        h('span', {}, el('i', 'solid'), '本人'),
        h('span', {}, el('i', 'mark'), '同项其他选手'),
        note('次数 / 样本')
      ),
      body,
      focus
        ? el(
            'div',
            'contrast',
            h('b', { text: focus.name }),
            num(percent(focus.rate)),
            note('同项其他选手 ' + percent(focus.base))
          )
        : null
    );
  }
  function finish(scope, actions) {
    const roles = [
      ['front', '领滑', '守住第一'],
      ['chase', '紧跟', '提升名次']
    ].map(([id, label, verb]) => {
      const list = scope.rows.filter((h) => model.role(h) === id);
      const success = list.filter((h) => h.rank === 1 || h.rank < h.places.at(-2)).length;
      return { id, label, verb, list, success, time: model.median(list.map((h) => h.laps.at(-1))) };
    });
    if (!roles.some((r) => r.list.length)) return null;
    return panel(
      'bell',
      el('div', 'bell-head', h('h2', { text: '进入末圈' }), note('紧跟 ≤ ' + gapLimit)),
      roles.map((r) =>
        r.list.length
          ? btn(
              'role',
              {
                'data-signal': r.id,
                onclick: () => actions.filter(r.id),
                title: '查看' + r.label + '组'
              },
              el('span', 'role-label', r.label, note(r.list.length + ' 组')),
              el('span', 'role-clock', num(duration(r.time)), ' 秒', note('末圈中位数')),
              el('span', 'role-rate', r.verb, num(r.success + ' / ' + r.list.length)),
              glyph('chevron')
            )
          : null
      )
    );
  }

  // A compact view of the same positions as the accessible table below.
  // At a tied clock there is no measured order, so the line stops there.
  function positionTrace(row) {
    const { places, size } = row;
    if (!places) return null;
    const points = places.map((rank, i) => ({
      rank,
      x: (100 * (i + 0.5)) / places.length,
      y: rank ? 18 + (64 * (rank - 1)) / (size - 1) : 50
    }));
    const path = points
      .map(({ rank, x, y }, i) => (rank ? (i && points[i - 1].rank ? 'L' : 'M') + x + ',' + y : ''))
      .join(' ');
    const role = model.role(row);
    const bell =
      role === 'front'
        ? '领滑进入末圈'
        : role === 'chase'
          ? '进末圈落后前一名 ' + duration(row.gap) + ' 秒'
          : null;
    return el(
      'div',
      'passage',
      h(
        'div',
        { class: 'sk-trace', 'aria-hidden': 'true', style: { '--n': places.length } },
        s(
          'svg',
          {
            viewBox: '0 0 100 100',
            preserveAspectRatio: 'none',
            fill: 'none',
            stroke: 'currentColor'
          },
          [18, 50, 82].map((y) =>
            s('line', {
              x1: 0,
              x2: 100,
              y1: y,
              y2: y,
              opacity: 0.24,
              'stroke-dasharray': '2 4',
              'vector-effect': 'non-scaling-stroke'
            })
          ),
          s('path', { d: path, 'stroke-width': 2, 'vector-effect': 'non-scaling-stroke' })
        ),
        points.map(({ rank, x, y }) =>
          h('b', {
            class: 'num',
            style: { left: x + '%', top: y + '%' },
            'data-tie': rank ? null : 'yes',
            text: rank || '—'
          })
        )
      ),
      el('div', 'trace-caption', note('首段'), bell ? note(bell) : null, note('冲线'))
    );
  }
  function lapTable(hh) {
    let elapsed = 0;
    const fastest = Math.min(...hh.laps.slice(1));
    return h(
      'table',
      { class: 'sk-laps' },
      h(
        'thead',
        {},
        h(
          'tr',
          {},
          ['计时点', '分段 / 秒', '累计用时', ...(hh.places ? ['位置'] : [])].map((text) =>
            h('th', { scope: 'col', text })
          )
        )
      ),
      h(
        'tbody',
        {},
        hh.laps.map((v, i) => {
          elapsed += v;
          const last = i === hh.laps.length - 1;
          return h(
            'tr',
            {},
            h('th', {
              scope: 'row',
              text: last
                ? '冲线'
                : i === 0
                  ? '首段'
                  : i === hh.laps.length - 2
                    ? '进末圈'
                    : '第 ' + (i + 1) + ' 点'
            }),
            h(
              'td',
              { class: 'num' + (i > 0 && v === fastest ? ' sk-fast' : '') },
              i > 0 && v === fastest ? note('最快 ') : null,
              duration(v)
            ),
            h('td', { class: 'num', text: duration(elapsed) }),
            hh.places ? h('td', { class: 'num', text: hh.places[i] || '—' }) : null
          );
        })
      )
    );
  }
  function heatDetail(data, hh) {
    const others = hh.others || [];
    const othersTable = others.length
      ? el(
          'div',
          'field',
          h('h4', { text: '同组计时成绩' }),
          h(
            'ol',
            {},
            [[data.person.id, hh.rank, hh.time], ...others]
              .sort((a, b) => a[1] - b[1])
              .map(([id, rank, ms]) => {
                const own = id === data.person.id;
                const p = own ? data.person : data.rivals[id];
                const href = own ? null : profileHref(id, hh.distance, hh.season);
                return h(
                  'li',
                  { class: own ? 'sk-self' : '' },
                  num(rank),
                  geo(p),
                  href ? h('a', { href, text: p.name }) : h('span', { text: p.name }),
                  num(duration(ms))
                );
              })
          )
        )
      : null;
    return el(
      'div',
      'heat-detail',
      el(
        'div',
        'facts',
        h('time', { datetime: hh.day, text: hh.day }),
        hh.lane ? h('span', { text: '第 ' + hh.lane + ' 道' }) : null,
        h('span', { text: hh.partial ? '本组名单不全' : hh.size + ' 人起跑' }),
        hh.code ? h('span', { text: '判罚 ' + hh.code }) : null,
        external(hh.source, '官方成绩')
      ),
      !hh.laps && model.clocked(hh) ? el('p', 'timing-note', '本组暂无完整分圈') : null,
      hh.laps || othersTable
        ? el(
            'div',
            'breakdown',
            hh.laps
              ? el(
                  'div',
                  'timing',
                  el(
                    'div',
                    'subhead',
                    h('h4', { text: '分圈用时' }),
                    hh.places ? note('过线位置 · 计时推算') : null
                  ),
                  positionTrace(hh),
                  el('div', 'table-scroll', lapTable(hh))
                )
              : null,
            othersTable
          )
        : null
    );
  }
  function stageResult(r) {
    if (r.status === 'ADV') return flags[r.flag] || resultLabels.ADV;
    if (resultLabels[r.status]) return resultLabels[r.status] + (r.code ? ' ' + r.code : '');
    if (r.group === 'A' && model.clocked(r) && r.rank <= 3)
      return ['金牌', '银牌', '铜牌'][r.rank - 1];
    return flags[r.flag] || '—';
  }
  const heatId = (r) => r.meet + '_' + r.id;
  function sampleLine(r, filter) {
    const m = model.metrics.find((m) => m.id === filter);
    if (!m && filter !== 'front' && filter !== 'chase') return null;
    const from = m ? model.positions(r.places)[filter] : r.places.at(-2);
    const hit = m ? model.signals(r)[filter] : r.rank === 1 || r.rank < from;
    const text = (m?.from || '进末圈') + '第 ' + from + ' 名';
    return h(
      'span',
      { class: 'sk-sample-line' },
      h('b', {
        class: hit ? 'sk-q' : '',
        text: hit ? '✓' : '–',
        'aria-label': hit ? '符合' : '未达成'
      }),
      text,
      ['start', 'lead'].includes(filter) ? null : ' → 冲线第 ' + r.rank + ' 名',
      filter === 'chase' ? ' · 落后 ' + duration(r.gap) + ' 秒' : null,
      m ? null : ' · 末圈 ' + duration(r.laps.at(-1)) + ' 秒'
    );
  }
  function raceRow(data, r, actions, filter) {
    const details = h('details', { class: 'sk-heat', 'data-heat': heatId(r) });
    const medal = r.group === 'A' && model.clocked(r) && r.rank <= 3;
    const isPenalty = ['PEN', 'RC', 'YC'].includes(r.status);
    details.append(
      h(
        'summary',
        {},
        el('span', 'round', roundName(r), !r.group && r.no ? note('第 ' + r.no + ' 组') : null),
        el('span', 'race-place', r.rank ? '第 ' + r.rank + ' 名' : '—'),
        num(duration(r.time)),
        h('span', {
          class:
            'sk-flag' +
            (medal
              ? ' sk-' + colors[r.rank - 1]
              : isPenalty
                ? ' sk-incident'
                : model.qualified(r)
                  ? ' sk-q'
                  : ''),
          text: stageResult(r)
        }),
        glyph('chevron'),
        sampleLine(r, filter)
      )
    );
    details.addEventListener('toggle', () => {
      if (!details.isConnected) return;
      if (details.open && !details.querySelector('.sk-heat-detail'))
        details.append(heatDetail(data, r));
      actions.opened(r, details.open);
    });
    return details;
  }
  const filterNames = Object.fromEntries([
    ...model.metrics.map((m) => [m.id, m.name]),
    ['front', '进末圈领滑'],
    ['chase', '进末圈紧跟'],
    ['rep', '复活赛'],
    ['final', '决赛'],
    ['penalty', '判罚']
  ]);
  function contains(h, filter) {
    if (filter === 'all') return true;
    if (filter === 'rep') return h.rep;
    if (filter === 'penalty') return ['PEN', 'RC', 'YC'].includes(h.status);
    if (filter === 'final') return h.stage === 'final';
    if (['front', 'chase'].includes(filter)) return model.role(h) === filter;
    return model.signals(h)[filter] != null;
  }
  function raceGroup(data, g, actions, filter, open) {
    const list = g.rows.filter((h) => contains(h, filter));
    if (!list.length) return null;
    const details = h('details', { class: 'sk-meet', open, 'data-meet': g.id });
    const item = g.classification;
    const medal = g.medals.findIndex(Boolean);
    details.append(
      h(
        'summary',
        {},
        el(
          'span',
          'meet-title',
          h('b', { text: raceName(g) }),
          note(g.meet.date.replaceAll('-', '.'))
        ),
        el(
          'span',
          'meet-result',
          item ? '单项第 ' + item.rank + ' 名' : g.finals ? 'A 组决赛' : '',
          medal >= 0 ? el('i', colors[medal], ['金牌', '银牌', '铜牌'][medal]) : null
        ),
        note(list.length + ' 组'),
        glyph('chevron')
      )
    );
    const insert = () => {
      if (details.open && !details.querySelector('.sk-races')) {
        details.append(
          el(
            'div',
            'races',
            el(
              'div',
              'columns',
              h('span', { text: '轮次' }),
              h('span', { text: '组内' }),
              h('span', { text: '用时' }),
              h('span', { text: '结果' })
            ),
            list.map((r) => raceRow(data, r, actions, filter)),
            item?.source ? el('div', 'classification', external(item.source, '单项排名')) : null
          )
        );
      }
    };
    details.addEventListener('toggle', () => {
      insert();
      if (!details.open && details.isConnected) {
        for (const row of details.querySelectorAll('.sk-heat[open]')) row.open = false;
      }
    });
    insert();
    return details;
  }
  function history(data, scope, state, actions) {
    const groups = scope.games.slice().reverse();
    const choices = Object.entries(filterNames).filter(([id]) =>
      scope.rows.some((h) => contains(h, id))
    );
    const filter = select(h, 'sample', '筛选比赛', [['all', '全部轮次'], ...choices], state.sample);
    filter.addEventListener('change', () => actions.filter(filter.value, false));
    const count = scope.rows.filter((r) => contains(r, state.sample)).length;
    const matching = groups.filter((g) => g.rows.some((r) => contains(r, state.sample)));
    const selected = matching.some((g) => g.id === state.meet) ? state.meet : matching[0]?.id;
    const compact = state.sample !== 'all' && count <= 12;
    const expand = btn(
      'text',
      {
        onclick: () => {
          const all = Array.from(wrap.querySelectorAll('.sk-meet'));
          const change = all.some((d) => !d.open);
          all.forEach((d) => (d.open = change));
          expand.textContent = change ? '收起全部' : '全部展开';
        }
      },
      compact ? '收起全部' : '全部展开'
    );
    const stat = model
      .differences(data, scope.rows, scope.year, scope.meters)
      .find((m) => m.id === state.sample);
    const summary = stat
      ? el(
          'div',
          'sample-head',
          h('b', { text: stat.name + ' ' + stat.hits + '/' + count + ' 组' }),
          percent(stat.rate),
          stat.base == null ? null : note('同项其他选手 ' + percent(stat.base))
        )
      : null;
    const wrap = el(
      'div',
      'matches',
      el(
        'div',
        'tools',
        filter,
        stat ? null : note(count + ' 组'),
        matching.length > 1 ? expand : null
      ),
      summary,
      matching.map((g) => raceGroup(data, g, actions, state.sample, compact || g.id === selected))
    );
    return wrap;
  }
  function rivals(data, scope, actions) {
    const list = model.headToHead(scope.rows);
    if (!list.length) return el('p', 'blank', '暂无可比的同组成绩');
    const search = h('input', {
      type: 'search',
      'aria-label': '搜索交手选手',
      placeholder: '姓名或国家代码',
      autocomplete: 'off'
    });
    const results = el('div', 'opponents');
    const draw = () => {
      const items = list.filter((r) => {
        const p = data.rivals[r.id];
        return athleteMatches(p, search.value);
      });
      fill(
        results,
        items.map((r) => {
          const p = data.rivals[r.id];
          const href = profileHref(r.id, scope.meters, scope.year);
          const body = h(
            'details',
            { class: 'sk-opponent' },
            h(
              'summary',
              {},
              geo(p),
              h('b', { text: p.name }),
              note(r.races.length + ' 组'),
              el('span', 'record', num(r.wins), ' 胜 ', num(r.losses), ' 负'),
              glyph('chevron')
            )
          );
          body.addEventListener('toggle', () => {
            if (!body.open || body.children.length > 1) return;
            body.append(
              el(
                'div',
                'meetings',
                href
                  ? el(
                      'div',
                      'opponent-actions',
                      h('a', { href, text: '个人档案 ›' }),
                      btn('text', { onclick: () => actions.compare(r.id) }, '对比选手')
                    )
                  : null,
                r.races
                  .slice()
                  .reverse()
                  .map(({ h: row, rank }) =>
                    btn(
                      'meeting',
                      { onclick: () => actions.reveal(row) },
                      el('span', 'opponent-venue', data.meets[row.meet].city, note(row.day)),
                      roundName(row),
                      num(row.rank + ' : ' + rank),
                      glyph('chevron')
                    )
                  )
              )
            );
          });
          return body;
        }),
        !items.length ? el('p', 'blank', '没有符合条件的对手') : null
      );
    };
    search.addEventListener('input', draw);
    draw();
    return el(
      'div',
      'matches',
      el('div', 'tools', search, note('双方正常完赛 · 并列除外')),
      results
    );
  }
  function relays(data) {
    if (!data.relays.length) return el('p', 'blank', '暂无已确认的接力出场');
    return el(
      'div',
      'matches',
      el('div', 'tools', note(data.season + ' · 已确认出场 ' + data.relays.length + ' 组')),
      data.relays
        .slice()
        .sort((a, b) => b.day.localeCompare(a.day))
        .map((row) =>
          el(
            'div',
            'relay',
            el('span', 'opponent-venue', data.meets[row.meet].city, note(row.day)),
            el(
              'span',
              'relay-type',
              row.distance === 2000 ? '混合接力' : row.distance + ' 米接力',
              note(roundName(row))
            ),
            h('span', {
              text: row.rank
                ? '组内第 ' + row.rank + ' 名'
                : resultLabels[row.result] || row.result || '—'
            }),
            external(row.source, '成绩')
          )
        )
    );
  }

  function dialog(title, ...children) {
    const box = h('dialog', { class: 'sk-chooser', 'aria-label': title });
    document.body.append(box);
    const close = () => box.close();
    box.append(
      heading(title, btn('icon', { 'aria-label': '关闭', onclick: close }, glyph('close'))),
      ...children
    );
    box.addEventListener('close', () => box.remove(), { once: true });
    box.addEventListener('click', (e) => {
      if (
        e.target === box &&
        (e.clientX < box.getBoundingClientRect().left ||
          e.clientX > box.getBoundingClientRect().right ||
          e.clientY < box.getBoundingClientRect().top ||
          e.clientY > box.getBoundingClientRect().bottom)
      )
        close();
    });
    box.showModal();
    return box;
  }
  function chooser(data, scope, getIndex, pick) {
    const search = h('input', {
      type: 'search',
      placeholder: '姓名、头盔号或国家代码',
      'aria-label': '搜索对比选手',
      autocomplete: 'off'
    });
    const list = el('div', 'candidates', note('正在读取名单…'));
    const box = dialog('选择对比选手', search, list);
    const close = () => box.close();
    search.focus();
    async function load() {
      let index;
      try {
        index = await getIndex();
      } catch {
        fill(list, btn('text', { onclick: load }, '名单加载失败，重试'));
        return;
      }
      if (!box.isConnected) return;
      const count = new Map(model.headToHead(scope.rows).map((r) => [r.id, r.races.length]));
      const people = [...index.items, ...(index.results_only || [])]
        .filter((p) => p.id !== data.person.id && p.gender === data.person.gender)
        .sort(
          (a, b) =>
            (count.get(b.id) || 0) - (count.get(a.id) || 0) ||
            Number(b.country === 'CHN') - Number(a.country === 'CHN') ||
            a.name.localeCompare(b.name)
        );
      const draw = () => {
        const filtered = people.filter((p) => athleteMatches(p, search.value));
        fill(
          list,
          filtered.length
            ? filtered.map((p) =>
                btn(
                  'candidate',
                  {
                    onclick: () => {
                      close();
                      pick(p.id);
                    }
                  },
                  geo(p),
                  h('b', { text: p.name }),
                  note(
                    count.has(p.id)
                      ? '同组 ' + count.get(p.id) + ' 次'
                      : p.helmet_number
                        ? '#' + p.helmet_number
                        : ''
                  ),
                  glyph('chevron')
                )
              )
            : el('p', 'blank', '没有符合条件的选手')
        );
      };
      draw();
      search.addEventListener('input', draw);
    }
    load();
  }
  function comparison(data, other, scope, actions) {
    const { meters, year, rows } = scope;
    const peer = other.person;
    const title = heading(
      '单项对比',
      note(year === 'all' ? '全部赛季' : year, ' · ' + meters + ' 米'),
      btn(
        'icon',
        { 'aria-label': '结束对比', onclick: () => actions.compare(null) },
        glyph('close')
      )
    );
    const otherRows = other.heats.filter((r) => model.match(r, year, meters));
    const diff = model.stats(otherRows);
    const names = el(
      'div',
      'versus',
      h('b', { text: data.person.name }),
      note('同组交手'),
      h('a', { href: profileHref(peer.id, meters, year) }, peer.name, ' ›')
    );
    if (!diff.starts)
      return panel(
        'compare',
        title,
        names,
        el('p', 'blank', peer.name + ' 在所选范围内没有起跑记录'),
        btn('text', { onclick: actions.choose }, '换一位选手')
      );
    const pair = model.headToHead(rows).find((r) => r.id === peer.id);
    const vs = pair
      ? el(
          'div',
          'wins',
          num(pair.wins + ' 胜'),
          note(pair.races.length + ' 组'),
          num(pair.losses + ' 胜')
        )
      : el('p', 'blank', '暂无双方均有计时且名次不同的同组记录');
    function bySide(name, left, right) {
      return el('div', 'side-row', num(left), h('span', { text: name }), num(right));
    }
    const rate = (st) =>
      st.eligible ? percent(st.q / st.eligible) + ' (' + st.q + '/' + st.eligible + ')' : '—';
    const stats = scope.stats;
    const l = model.counts(rows),
      r = model.counts(otherRows);
    const pretty = ([hits, n]) => (n ? percent(hits / n) + ' (' + hits + '/' + n + ')' : '—');
    return panel(
      'compare',
      title,
      names,
      vs,
      el(
        'div',
        'comparison',
        bySide('最快用时', duration(stats.best?.time), duration(diff.best?.time)),
        bySide('起跑组数', stats.starts, diff.starts),
        bySide('直通率', rate(stats), rate(diff)),
        bySide('A 组决赛', stats.finals, diff.finals),
        bySide('领奖台', stats.podium, diff.podium),
        model.metrics
          .filter((m) => l[m.id][1] || r[m.id][1])
          .map((m) => bySide(m.name, pretty(l[m.id]), pretty(r[m.id])))
      ),
      pair
        ? h(
            'details',
            { class: 'sk-joint' },
            h('summary', {}, '交手明细', glyph('chevron')),
            pair.races
              .slice()
              .reverse()
              .map(({ h: race, rank, time }) =>
                btn(
                  'joint-row',
                  { onclick: () => actions.reveal(race) },
                  el(
                    'span',
                    'joint-rank',
                    num('第 ' + race.rank + ' 名'),
                    note(duration(race.time))
                  ),
                  el(
                    'span',
                    'joint-venue',
                    data.meets[race.meet].city + ' · ' + roundName(race),
                    note(race.day)
                  ),
                  el('span', 'joint-rank', num('第 ' + rank + ' 名'), note(duration(time)))
                )
              )
          )
        : null
    );
  }
  const tabs = { races: '逐轮成绩', opponents: '同组交手', relays: '接力出场' };
  function detail(data, scope, state, actions) {
    const views = Object.entries(tabs).filter(([id]) => id !== 'relays' || data.relays.length);
    return panel(
      'detail',
      h(
        'nav',
        { class: 'sk-tabs', 'aria-label': '档案明细' },
        views.map(([id, label]) =>
          btn(
            'tab',
            {
              onclick: () => actions.view(id),
              'aria-pressed': String(id === state.tab),
              'data-tab': id
            },
            label
          )
        ),
        btn(
          'up',
          {
            'aria-label': '回到顶部',
            onclick: () => {
              document.querySelector('.sk-back')?.focus({ preventScroll: true });
              window.scrollTo({
                top: 0,
                behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
              });
            }
          },
          glyph('up')
        )
      ),
      state.tab === 'opponents'
        ? rivals(data, scope, actions)
        : state.tab === 'relays'
          ? relays(data)
          : history(data, scope, state, actions)
    );
  }
  function summary(data, scope, actions) {
    const { meters, year } = scope;
    const first = trend(scope, actions);
    const second = technique(data, scope, actions);
    return h(
      'div',
      {
        class: 'sk-sections',
        'aria-label': (year === 'all' ? '全部赛季' : year) + ' · ' + meters + ' 米'
      },
      h('div', { class: 'sk-pair' + (!second ? ' sk-single' : '') }, first, second),
      finish(scope, actions)
    );
  }
  function controls(data, scope, years, distances, actions) {
    const year = select(
      h,
      'season',
      '选择赛季',
      years.map((v) => [v, v === 'all' ? '全部赛季' : v + ' 赛季']),
      scope.year
    );
    year.addEventListener('change', () => actions.year(year.value));
    return el(
      'div',
      'controls',
      segment(
        '比赛距离',
        distances.map((m) => [m, m + ' 米']),
        scope.meters,
        actions.distance
      ),
      el(
        'div',
        'options',
        year,
        btn(
          'compare-btn',
          { 'aria-haspopup': 'dialog', onclick: actions.choose },
          glyph('compare'),
          '对比选手'
        )
      )
    );
  }
  function scopeFor(data, meters, year) {
    const rows = data.heats.filter((r) => model.match(r, year, meters));
    return { meters, year, rows, stats: model.stats(rows), games: model.series(data, rows) };
  }
  function currentDistance(data) {
    const rows = data.heats.filter((r) => r.status !== 'DNS');
    const candidates = rows.some((h) => h.season === data.season)
      ? rows.filter((h) => h.season === data.season)
      : rows;
    const total = (m) => candidates.filter((h) => h.distance === m).length;
    const ranked = (data.person.season_rankings || [])
      .filter((r) => total(r.distance_m) > 0)
      .sort((a, b) => a.rank - b.rank || a.distance_m - b.distance_m);
    return (
      ranked[0]?.distance_m ??
      uniq(candidates.map((h) => h.distance)).sort((a, b) => total(b) - total(a) || a - b)[0]
    );
  }
  function attach(ctx, data) {
    const { root } = ctx;
    const p = data.person;
    document.title = p.name + ' · 运动员档案｜短道速滑';
    const url = new URL(location.href);
    const query = url.searchParams;
    const startRows = data.heats.filter((h) => h.status !== 'DNS');
    const distances = uniq(startRows.map((h) => h.distance)).sort((a, b) => a - b);
    const available = (m) =>
      uniq(startRows.filter((h) => h.distance === m).map((h) => h.season))
        .sort()
        .reverse();
    const meters = distances.includes(+query.get('distance'))
      ? +query.get('distance')
      : currentDistance(data);
    const season = (query.get('season') || '').replace('-', '/');
    const scopedYears = available(meters);
    const state = {
      meters,
      year:
        (season === 'all' && scopedYears.length > 1) || scopedYears.includes(season)
          ? season
          : scopedYears[0],
      tab:
        Object.hasOwn(tabs, query.get('tab')) &&
        (query.get('tab') !== 'relays' || data.relays.length)
          ? query.get('tab')
          : 'races',
      sample: 'all',
      trend: ['rank', 'rate', 'time'].includes(query.get('trend')) ? query.get('trend') : null,
      heat: null,
      meet: null,
      peer: null
    };
    const main = el('article', 'profile');
    const toast = h('span', { role: 'status', class: 'sk-notice' });
    const copy = btn(
      'share',
      {
        'aria-label': '复制档案链接',
        onclick: async () => {
          try {
            const shared = new URL(url.href);
            if (meters) {
              shared.searchParams.set('distance', state.meters);
              shared.searchParams.set('season', state.year.replace('/', '-'));
            }
            await navigator.clipboard.writeText(shared.href);
            toast.textContent = '已复制';
          } catch {
            toast.textContent = '可复制地址栏链接';
          }
          setTimeout(() => (toast.textContent = ''), 2400);
        }
      },
      glyph('copy'),
      '复制链接'
    );
    const top = el('div', 'top', linkToList(), toast, copy);
    fill(root, main);
    if (!meters) {
      fill(
        main,
        top,
        panel('hero', el('div', 'intro', titleBlock(p), standing(data))),
        data.relays.length ? panel('detail', heading('接力出场'), relays(data)) : null,
        entryList(data),
        el('p', 'blank', '暂无个人项目起跑记录')
      );
      return;
    }
    let scope,
      peerData,
      request = 0,
      lookup;
    const compareSlot = el('div', 'comparison-slot');
    const directory = () =>
      (lookup ??= ctx.fetchData('athletes.json').catch((e) => {
        lookup = null;
        throw e;
      }));
    const into = (el) => {
      if (!el) return;
      el.focus?.({ preventScroll: true });
      el.scrollIntoView?.({ block: 'start' });
    };
    const jump = (target) => {
      const r = main.querySelector(target);
      if (!r) return;
      if (r.matches('details')) into(r.querySelector('summary'));
      else {
        r.tabIndex = -1;
        into(r);
      }
    };
    const sync = () => {
      const set = (k, v) => (v ? query.set(k, v) : query.delete(k));
      set(
        'distance',
        state.meters === currentDistance(data) && !query.has('distance') ? null : state.meters
      );
      set(
        'season',
        state.year === available(state.meters)[0] && !query.has('season')
          ? null
          : state.year.replace('/', '-')
      );
      set('tab', state.tab === 'races' ? null : state.tab);
      set('sample', state.sample === 'all' ? null : state.sample);
      set('vs', state.peer);
      set('trend', state.trend);
      set('heat', state.heat);
      if (location.protocol.startsWith('http')) window.history.replaceState(null, '', url);
    };
    const drawCompare = () => {
      if (peerData) fill(compareSlot, comparison(data, peerData, scope, actions));
    };
    const choose = () => chooser(data, scope, directory, actions.compare);
    const compare = async (id, scroll = true) => {
      const serial = ++request;
      peerData = null;
      state.peer = null;
      if (!profileHref(id) || id === p.id) {
        fill(compareSlot);
        sync();
        return;
      }
      state.peer = id;
      sync();
      fill(compareSlot, el('p', 'blank', '正在读取对比数据…'));
      try {
        const other = await loadProfile(ctx, id, true);
        if (serial !== request) return;
        if (other.person.gender !== p.gender) throw new Error('Invalid comparison');
        peerData = other;
        drawCompare();
        if (scroll) jump('.sk-compare');
      } catch {
        if (serial !== request) return;
        fill(
          compareSlot,
          panel(
            'compare',
            heading(
              '对比选手暂时无法加载',
              btn('text', { onclick: () => compare(id) }, '重试'),
              btn('text', { onclick: () => compare(null) }, '关闭')
            )
          )
        );
      }
    };
    const redrawDetails = () => {
      state.heat = null;
      main.querySelector('.sk-detail').replaceWith(detail(data, scope, state, actions));
      sync();
    };
    function update(m, year, focus) {
      Object.assign(state, { meters: m, year, sample: 'all', meet: null, heat: null });
      if (state.tab === 'relays') state.tab = 'races';
      draw();
      main.querySelector(focus)?.focus({ preventScroll: true });
    }
    const actions = {
      choose,
      compare,
      trend: (type) => {
        state.trend = type;
        sync();
      },
      opened: (r, open) => {
        if (!open && state.heat !== heatId(r)) return;
        state.heat = open ? heatId(r) : null;
        sync();
      },
      year: (year) => update(state.meters, year, 'select[name="season"]'),
      distance: (m) => {
        if (m === state.meters) return;
        const years = available(m);
        update(
          m,
          (state.year === 'all' && years.length > 1) || years.includes(state.year)
            ? state.year
            : years[0],
          '.sk-controls [aria-pressed="true"]'
        );
      },
      view: (tab) => {
        const pinned = main.querySelector('.sk-tabs').getBoundingClientRect().top <= 1;
        state.tab = tab;
        redrawDetails();
        if (pinned) jump('.sk-detail');
        main.querySelector('[data-tab="' + tab + '"]').focus({ preventScroll: true });
      },
      filter: (sample, scroll = true) => {
        Object.assign(state, { sample, tab: 'races', meet: null });
        redrawDetails();
        main.querySelector('select[name="sample"]').focus({ preventScroll: true });
        if (scroll) jump('.sk-detail');
      },
      station: (g) => {
        Object.assign(state, { meet: g.id, sample: 'all', tab: 'races' });
        redrawDetails();
        jump('.sk-meet[open]');
      },
      reveal: (r, sample = 'all') => {
        Object.assign(state, { meet: model.raceKey(r), sample, tab: 'races' });
        redrawDetails();
        const row = Array.from(main.querySelectorAll('.sk-heat')).find(
          (d) => d.dataset.heat === heatId(r)
        );
        if (row) {
          row.open = true;
          into(row.querySelector('summary'));
        }
      }
    };
    function draw() {
      scope = scopeFor(data, state.meters, state.year);
      scope.trend = state.trend;
      const years = available(state.meters);
      if (years.length > 1) years.push('all');
      const status = data.penalty;
      const foot = el(
        'div',
        'foot',
        status && state.year === data.season
          ? external(
              status.source,
              '世巡赛有效累计判罚 ' +
                status.count +
                ' 次' +
                (status.asOf ? ' · 截至' + status.asOf + '站' : '')
            )
          : null,
        data.person.events.length && !startRows.some((h) => h.season === data.season)
          ? entryList(data)
          : null
      );
      fill(
        main,
        top,
        hero(data, scope, actions),
        controls(data, scope, years, distances, actions),
        compareSlot,
        totals(scope),
        summary(data, scope, actions),
        detail(data, scope, state, actions),
        foot
      );
      drawCompare();
      sync();
    }
    const vs = query.get('vs');
    const initialHeat = query.get('heat');
    const sample = query.get('sample');
    if (
      Object.hasOwn(filterNames, sample) &&
      data.heats.some((r) => model.match(r, state.year, meters) && contains(r, sample))
    )
      state.sample = sample;
    draw();
    if (vs) compare(vs, false);
    const linked =
      initialHeat && scope.rows.find((r) => heatId(r) === initialHeat && contains(r, state.sample));
    if (linked) actions.reveal(linked, state.sample);
  }
  async function loadProfile(ctx, id, compare = false) {
    const path = profileHref(id);
    if (!path) throw new Error('Invalid athlete ID');
    const valid = (d) => d?.schema_version === 1 && d.person?.id === id && Array.isArray(d.heats);
    if (!compare) {
      const local = site.ui.embeddedAthlete?.();
      if (valid(local)) return local;
    } else if (document.getElementById('athlete-data') && site.ui.requestAthletePage) {
      // The comparison uses the same cacheable URL as a direct visit. Read
      // only its non-executable data block; never mount the fetched markup.
      const peer = await site.ui.requestAthletePage(path).catch(() => null);
      if (valid(peer)) return peer;
    }
    // Backwards compatibility for older shells and the standalone archive.
    const data = await ctx.fetchData('profiles/' + id + '.json');
    if (!valid(data)) throw new Error('Invalid athlete profile');
    return data;
  }
  async function render(ctx, id) {
    let data;
    try {
      data = await loadProfile(ctx, id);
    } catch {
      fill(
        ctx.root,
        panel(
          'error',
          linkToList(),
          h('h1', { text: '运动员档案暂时无法加载' }),
          h('button', {
            type: 'button',
            class: 'btn',
            text: '重试',
            onclick: () => render(ctx, id)
          })
        )
      );
      return;
    }
    attach(ctx, data);
  }
  site.profile = { render };
})();
