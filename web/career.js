/* The archive is loaded only on the athlete's career page. */
(function () {
  'use strict';
  const site = window.SSTS;
  const { h, s, fill, select } = site.ui;
  const kinds = { olympics: '冬奥会', worlds: '世锦赛', worldcup: '世界杯' };
  const stages = {
    P: '预赛',
    H: '小组赛',
    E: '八分之一决赛',
    QF: '四分之一决赛',
    SF: '半决赛',
    RQ: '复活赛四分之一决赛',
    RS: '复活赛半决赛',
    F: '决赛',
    FA: 'A 组决赛',
    FB: 'B 组决赛',
    FC: 'C 组决赛'
  };
  const medals = ['金牌', '银牌', '铜牌'];
  const stageFilters = [
    ['all', '全部轮次'],
    ['early', '四分之一决赛前及复活赛'],
    ['QF', '四分之一决赛'],
    ['SF', '半决赛'],
    ['finals', '所有决赛组别'],
    ['FA', '明确标注的 A 组决赛']
  ];
  const rivalNames = {
    307: '安贤洙',
    2341: '格里戈里耶夫',
    2470: '夏尔·阿默兰',
    2495: '韩天宇',
    3874: '郭润起',
    4311: '刘少昂',
    4313: '刘少林',
    6368: '石竟男',
    7635: '渡边启太'
  };
  const pct = (part, total) => (total ? ((100 * part) / total).toFixed(1) + '%' : '—');
  const time = (ms) => {
    if (!ms) return '—';
    const seconds = ((ms % 60000) / 1000).toFixed(3);
    return ms < 60000 ? seconds : Math.floor(ms / 60000) + ':' + seconds.padStart(6, '0');
  };
  const link = (href, text) => h('a', { href, text, target: '_blank', rel: 'noopener noreferrer' });
  const note = (text) => h('p', { class: 'career-note', text });
  const heading = (text, extra) => h('div', { class: 'career-heading' }, h('h2', { text }), extra);
  const meterLabel = (m) =>
    m === 2000 ? '混合 2000 米接力' : m === 5000 ? '男子 5000 米接力' : m + ' 米';
  const distanceLabel = (r) => meterLabel(r.meters) + (r.race ? '（' + r.race + '）' : '');
  const stageLabel = (r) => stages[r.stage] + (r.group ? ' 第 ' + r.group + ' 组' : '');
  const yearOf = (r) => Number(r.start.slice(0, 4));
  const groupLabel = (row, heat) =>
    yearOf(row) +
    ' ' +
    row.city +
    (row.race ? '（' + row.race + '）' : '') +
    ' · ' +
    stageLabel(heat) +
    ' ↗';
  const roundSource = (r, heat) => (heat.round ? r.url + '&round=' + heat.round : r.url);
  const resultLabel = (rank) => medals[rank - 1] || '第 ' + rank + ' 名';
  const raceTime = (r) =>
    r.status === 'PEN'
      ? '判罚'
      : r.status === 'DNS'
        ? '未起跑'
        : r.status === 'NT'
          ? '无计时'
          : time(r.ms);

  function totals(rows) {
    const starts = rows.filter((r) => r.started);
    const winners = starts.filter((r) => r.medal);
    const split = [1, 2, 3].map((rank) => winners.filter((r) => r.rank === rank).length);
    return {
      starts: starts.length,
      meets: new Set(starts.map((r) => [r.kind, r.city, r.start].join('/'))).size,
      podium: winners.length,
      gold: split[0],
      split
    };
  }
  function splitLabel(counts) {
    return counts.map((count, i) => count + ' ' + medals[i][0]).join('　');
  }

  function profile(data) {
    const { athlete, record, entries } = data;
    const all = totals(entries);
    const track = s(
      'svg',
      { viewBox: '0 0 410 210', class: 'career-track', 'aria-hidden': 'true' },
      s(
        'g',
        { transform: 'rotate(-12 205 105)', fill: 'none', stroke: 'currentColor' },
        [0, 9, 18, 27, 36].map((d) =>
          s('rect', {
            x: 52 - d,
            y: 42 - d,
            width: 306 + d * 2,
            height: 126 + d * 2,
            rx: 63 + d,
            opacity: d === 18 ? 0.65 : 0.18,
            'stroke-width': d === 18 ? 1.8 : 1
          })
        ),
        s('path', {
          d: 'M 115 24 H 295 a 81 81 0 0 1 81 81',
          stroke: 'var(--gold)',
          'stroke-width': 3
        }),
        s('circle', { cx: 376, cy: 105, r: 5, fill: 'var(--gold)', stroke: 'none' })
      )
    );
    return h(
      'header',
      { class: 'career-hero panel' },
      h(
        'div',
        { class: 'career-bio' },
        h(
          'div',
          { class: 'career-kicker' },
          h('a', { href: '/athletes/', text: '运动员' }),
          ' / 生涯档案'
        ),
        h('h1', {}, athlete.name, h('span', { text: athlete.latin, lang: 'en' })),
        h(
          'p',
          {},
          '中国男子短道速滑 · ',
          athlete.birth.replaceAll('-', '.'),
          ' · ',
          h('span', { class: 'nowrap', text: athlete.hometown })
        ),
        h('p', {}, link(athlete.appointment, '2026 年 8 月出任中国短道速滑队主教练 ↗'))
      ),
      h(
        'div',
        { class: 'career-record' },
        track,
        h('span', { text: '男子 500 米 · 创世界纪录' }),
        h('strong', { class: 'num' }, time(record.ms), h('small', { text: ' 秒' })),
        link(record.source, record.date.replaceAll('-', '.') + '　' + record.city + ' ↗')
      ),
      h(
        'div',
        { class: 'career-counts' },
        [
          [all.meets, '国际赛事'],
          [all.starts, '单项出赛'],
          [all.podium, '单项奖牌'],
          [all.gold, '单项金牌']
        ].map(([n, label]) =>
          h('div', {}, h('strong', { class: 'num', text: n }), h('span', { text: label }))
        )
      ),
      note(
        '收录 2011/12 至 2021/22 赛季的世界杯、世锦赛和冬奥会。单项仅统计 500、1000 和 1500 米，接力单列。'
      )
    );
  }

  function olympics(data) {
    const singles = data.entries.filter((r) => r.kind === 'olympics');
    const personal = singles.filter((r) => r.medal);
    const relay = data.relays.filter((r) => r.rank >= 1 && r.rank <= 3);
    const podium = [...personal, ...relay];
    const split = [1, 2, 3].map((rank) => podium.filter((r) => r.rank === rank).length);
    const years = [...new Set(singles.map(yearOf))].sort();
    return h(
      'section',
      { class: 'career-games' },
      heading(
        '三届冬奥会',
        h(
          'span',
          {},
          h('strong', { class: 'gold-text', text: splitLabel(split) }),
          '　个人 ' + personal.length + ' 枚 · 接力 ' + relay.length + ' 枚'
        )
      ),
      h(
        'div',
        { class: 'career-games-grid' },
        years.map((year) => {
          const rows = singles.filter((r) => yearOf(r) === year);
          const relays = data.relays.filter((r) => r.year === year);
          return h(
            'article',
            { class: 'career-game panel' },
            h('h3', {}, h('b', { class: 'num', text: year }), rows[0].city),
            [...rows, ...relays].map((r) =>
              h(
                'details',
                { class: 'career-olympic' },
                h(
                  'summary',
                  {},
                  meterLabel(r.meters),
                  h('b', {
                    class: 'career-place',
                    dataset: { place: r.rank },
                    text: resultLabel(r.rank)
                  })
                ),
                r.meters > 1500
                  ? h('p', {
                      text: '本人出场轮次　' + r.rounds.map((key) => stages[key]).join('、')
                    })
                  : r.rounds.map((t) =>
                      h(
                        'p',
                        {},
                        stages[t.stage],
                        h(
                          'span',
                          { class: 'num' },
                          t.rank ? '第 ' + t.rank + ' 名　' : '',
                          raceTime(t),
                          t.record ? ' ' + t.record : ''
                        )
                      )
                    ),
                link(r.url, '查看逐轮来源 ↗')
              )
            )
          );
        })
      ),
      note('展开项目可看每轮成绩或接力出场轮次。WR 表示当时刷新世界纪录，OR 表示刷新冬奥会纪录。')
    );
  }

  function distanceCard(meters, entries, choose) {
    const rows = entries.filter((r) => r.meters === meters);
    const t = totals(rows);
    const best = Math.min(...rows.filter((r) => r.best).map((r) => r.best));
    return h(
      'button',
      {
        type: 'button',
        class: 'career-distance',
        dataset: { meters },
        onclick: () => choose(meters)
      },
      h(
        'span',
        { class: 'career-distance-title' },
        h('b', { text: meterLabel(meters) }),
        h('strong', { class: 'num', text: pct(t.podium, t.starts) })
      ),
      h('span', { text: t.starts + ' 次出赛 · ' + t.podium + ' 次登台' }),
      h(
        'span',
        { class: 'career-meter', 'aria-hidden': 'true' },
        h('i', { style: { width: pct(t.podium, t.starts) } })
      ),
      h('span', { class: 'career-split', text: splitLabel(t.split) }),
      h('span', { class: 'career-best' }, '收录最快 ', h('b', { class: 'num', text: time(best) }))
    );
  }

  function seasonInsight(rows, meters) {
    const withRank = rows.filter((r) => r.started && r.rank && r.status === 'classified');
    const best = withRank.sort((a, b) => a.rank - b.rank)[0];
    if (meters === 500) {
      const peak = totals(rows.filter((r) => r.season >= '2016/17' && r.season <= '2018/19'));
      return (
        '2016/17 至 2018/19 三个赛季，' +
        peak.starts +
        ' 次 500 米出赛中有 ' +
        peak.podium +
        ' 次登上领奖台，其中 ' +
        peak.gold +
        ' 次夺冠。'
      );
    }
    if (meters === 1000) {
      const wins = rows.filter((r) => r.medal && r.rank === 1).reverse();
      return (
        '1000 米的 ' +
        wins.length +
        ' 次夺冠都在世界杯，分别是' +
        wins.map((r) => yearOf(r) + ' 年' + r.city + '站').join('、') +
        '。'
      );
    }
    return (
      '1500 米只收录 ' +
      totals(rows).starts +
      ' 次出赛，最好成绩是 ' +
      yearOf(best) +
      ' 年' +
      best.city +
      kinds[best.kind] +
      '第 ' +
      best.rank +
      ' 名。'
    );
  }

  function seasonsChart(seasons, rows, meters, choose) {
    const groups = seasons.map((season) => ({
      season,
      ...totals(rows.filter((r) => r.season === season))
    }));
    const max = Math.max(1, ...groups.map((g) => g.starts));
    return h(
      'section',
      { class: 'career-trend panel' },
      h(
        'div',
        { class: 'career-heading' },
        h('h3', { text: meterLabel(meters) + ' · 赛季走势' }),
        h(
          'span',
          { class: 'career-key' },
          ['金牌', '银牌或铜牌', '其他出赛'].map((label, i) =>
            h('span', { class: 'career-block-' + i, text: label })
          )
        )
      ),
      h('p', { class: 'career-insight', text: seasonInsight(rows, meters) }),
      h(
        'div',
        { class: 'career-columns' },
        groups.map((g) =>
          h(
            'button',
            {
              type: 'button',
              class: 'career-season',
              disabled: !g.starts,
              dataset: { season: g.season },
              'aria-label':
                g.season +
                ' 赛季' +
                (g.starts ? '，出赛 ' + g.starts + ' 次，' + splitLabel(g.split) : '，未收录出赛'),
              onclick: () => choose(g.season)
            },
            h(
              'span',
              { class: 'career-bar' },
              h('span', { class: 'num', text: g.starts || '—' }),
              [g.starts - g.podium, g.podium - g.gold, g.gold].map((n, i) =>
                n
                  ? h('i', {
                      class: 'career-block-' + (2 - i),
                      style: { height: (n / max) * 82 + '%' }
                    })
                  : null
              )
            ),
            h(
              'span',
              { class: 'num career-season-name' },
              g.season.slice(2, 4),
              h('span', { text: g.season.slice(4) })
            )
          )
        )
      ),
      note('柱顶为单项出赛次数，横线表示未收录。选择赛季可筛选下方分析与成绩，再选一次可取消。')
    );
  }

  function passingStats(rows) {
    const valid = rows.flatMap((r) => r.rounds).filter((r) => r.passes);
    const led = valid.filter((r) => r.passes[0][1] === 1);
    const behind = valid.filter((r) => r.passes[0][1] > 1);
    const won = (group) => group.filter((r) => r.rank === 1).length;
    return {
      n: valid.length,
      led: led.length,
      won: won(led),
      other: behind.length,
      caught: won(behind),
      swept: led.filter((r) => r.rank === 1 && r.passes.every(([, pos]) => pos === 1)).length
    };
  }
  function comebacks(rows, count) {
    if (!count) return null;
    const groups = rows.flatMap((row) =>
      row.rounds
        .filter((heat) => heat.passes && heat.passes[0][1] > 1 && heat.rank === 1)
        .map((heat) => ({ row, heat }))
    );
    const second = groups.filter(({ heat }) => heat.passes[0][1] === 2).length;
    return h(
      'details',
      { class: 'career-chase' },
      h('summary', {}, '首个计时点未领先，后来拿下第一的 ' + count + ' 组'),
      note('其中 ' + second + ' 组首个计时点排第二。数字按顺序列出各计时点的通过名次。'),
      groups.map(({ row, heat }) =>
        h(
          'div',
          {},
          link(roundSource(row, heat), groupLabel(row, heat)),
          h('span', { class: 'num', text: heat.passes.map(([, rank]) => rank).join(' → ') })
        )
      )
    );
  }
  function analysis(rows) {
    const a = passingStats(rows);
    const starts = rows.filter((r) => r.rounds.some((t) => t.passes)).length;
    const stat = (label, value, count) =>
      h(
        'div',
        { class: 'career-stat' },
        h('span', { text: label }),
        h('span', { class: 'num', text: value + ' / ' + count }),
        h('b', { class: 'num', text: pct(value, count) }),
        h(
          'span',
          { class: 'career-meter', 'aria-hidden': 'true' },
          count ? h('i', { style: { width: pct(value, count) } }) : null
        )
      );
    return h(
      'section',
      { class: 'career-analysis panel' },
      h('h3', { text: '首个计时点与小组结果' }),
      !a.n
        ? note('此范围没有可用的完整计时点记录。')
        : [
            note('覆盖 ' + starts + ' 次单项出赛，共 ' + a.n + ' 组有完整计时和位置。'),
            stat('首个计时点领先', a.led, a.n),
            stat('领先时小组第一', a.won, a.led),
            stat('未领先时小组第一', a.caught, a.other),
            h('p', {
              class: 'career-finding',
              text:
                a.n < 5
                  ? '样本不足 5 组，百分比容易受单场结果影响。'
                  : '有 ' + a.swept + ' 组在每个计时点都排第一，并拿下小组第一。'
            }),
            note('小组第一按该轮组内名次计算。计时点之间可能发生超越。'),
            comebacks(rows, a.caught)
          ]
    );
  }
  function matchups(rows, names) {
    const opponents = new Map();
    for (const row of rows) {
      for (const heat of row.rounds) {
        for (const [id, rank] of Object.entries(heat.rivals || {})) {
          if (!opponents.has(id))
            opponents.set(id, { id, name: rivalNames[id] || names[id], matches: [], wins: 0 });
          const person = opponents.get(id);
          person.matches.push({ row, heat, rank });
          if (heat.rank < rank) person.wins++;
        }
      }
    }
    return [...opponents.values()].sort(
      (a, b) => b.matches.length - a.matches.length || Number(a.id) - Number(b.id)
    );
  }
  function rivals(rows, names) {
    const people = matchups(rows, names);
    const choice = select(
      h,
      'opponent',
      '选择同组对手',
      [
        ['all', '交手最多的 4 人'],
        ...people.map((p) => [p.id, p.name + ' · ' + p.matches.length + ' 组'])
      ],
      'all'
    );
    const list = h('div', { class: 'career-opponents' });
    const redraw = () => {
      const chosen =
        choice.value === 'all' ? people.slice(0, 4) : people.filter((p) => p.id === choice.value);
      fill(
        list,
        chosen.map((p) => {
          const n = p.matches.length;
          return h(
            'details',
            { open: choice.value !== 'all' },
            h(
              'summary',
              {},
              h('b', { text: p.name }),
              h('span', { class: 'num', text: p.wins + ' 胜 ' + (n - p.wins) + ' 负' })
            ),
            h('p', { class: 'career-note', text: names[p.id] + ' · 名次按武大靖、对手排列' }),
            p.matches.map(({ row, heat, rank }) =>
              h(
                'div',
                { class: 'career-versus' },
                link(roundSource(row, heat), groupLabel(row, heat)),
                h('span', {
                  class: heat.rank < rank ? 'ok-text num' : 'num',
                  text: heat.rank + ' 比 ' + rank
                })
              )
            )
          );
        })
      );
    };
    choice.addEventListener('change', redraw);
    redraw();
    return h(
      'section',
      { class: 'career-rivals panel' },
      h('h3', { text: '同组交手' }),
      people.length
        ? [
            choice,
            list,
            note('双方都有有效用时和名次才计入。胜负按同组排名先后计算，跳过判罚、未起跑及并列。')
          ]
        : note('此范围没有可比较的同组记录。')
    );
  }

  function roundAnalysis(rows, names, state, store) {
    // Round coverage is sparse. Filtering these observations must never change event totals.
    const starts = rows.filter((row) => row.started && row.kind !== 'olympics');
    const covered = starts.filter((row) => row.rounds.length);
    const stage = select(h, 'stage', '分析轮次', stageFilters, state.stage);
    const grid = h('div', { class: 'career-analysis-grid' });
    const hint = h('p', { class: 'career-note', role: 'status' });
    const redraw = () => {
      const matches = (heat) => {
        if (stage.value === 'all') return true;
        if (stage.value === 'early') return ['P', 'H', 'E', 'RQ', 'RS'].includes(heat.stage);
        if (stage.value === 'finals') return heat.stage.startsWith('F');
        return heat.stage === stage.value;
      };
      const scoped = covered.map((r) => ({ ...r, rounds: r.rounds.filter(matches) }));
      const gap =
        state.meters === 500 &&
        (state.season === 'all' || (state.season >= '2015/16' && state.season <= '2018/19'));
      hint.textContent =
        '世界杯和世锦赛共 ' +
        starts.length +
        ' 次出赛，其中 ' +
        covered.length +
        ' 次留有部分或全部逐轮记录。' +
        (gap ? '2015/16 至 2018/19 赛季缺少 500 米决赛的计时点。' : '部分轮次只保留了一个小组。') +
        (stage.value === 'finals' ? '含 A、B、C 及未注明组别的决赛。' : '');
      fill(grid, analysis(scoped), rivals(scoped, names));
    };
    stage.addEventListener('change', () => {
      state.stage = stage.value;
      redraw();
      store();
    });
    redraw();
    return h(
      'div',
      {},
      h('div', { class: 'career-round-tools' }, h('label', {}, '逐轮分析', stage), hint),
      grid
    );
  }
  function passages(round) {
    if (!round.passes) return null;
    return h(
      'div',
      {
        class: 'career-passes',
        dataset: { points: round.passes.length },
        role: 'group',
        'aria-label': '各计时点的名次与累计用时'
      },
      round.passes.map(([ms, place], i) =>
        h(
          'span',
          { class: 'num', dataset: { lead: place === 1 ? 'yes' : 'no' } },
          h('small', { text: '点 ' + (i + 1) }),
          h('b', { text: '第 ' + place + ' 名' }),
          time(ms)
        )
      )
    );
  }
  function classification(r) {
    if (!r.started) return r.status === 'DNS' ? '未起跑' : '出场待核';
    const label = r.medal ? resultLabel(r.rank) : r.rank ? '第 ' + r.rank + ' 名' : '';
    if (r.status === 'DNS') {
      const missed = r.rounds.find((heat) => heat.status === 'DNS');
      return label + ' · ' + (missed ? stages[missed.stage] : '后续轮次') + '未起跑';
    }
    if (r.status === 'PEN') return label + ' · 判罚';
    return label;
  }
  function individual(r, record) {
    return h(
      'details',
      { class: 'career-row', dataset: { id: r.id } },
      h(
        'summary',
        {},
        h(
          'span',
          { class: 'career-meet' },
          h('b', {}, r.city, h('span', { class: 'nowrap', text: kinds[r.kind] })),
          h('small', {}, r.season, ' ', h('span', { class: 'nowrap', text: distanceLabel(r) }))
        ),
        h('span', {
          class: 'career-place',
          dataset: { place: r.medal ? r.rank : '' },
          text: classification(r)
        }),
        h('span', { class: 'career-row-time num', text: time(r.best) })
      ),
      h(
        'div',
        { class: 'career-detail' },
        r.id === record.result
          ? h(
              'p',
              {},
              '盐湖城的 ' + time(record.ms) + ' 秒由世界纪录表补录。',
              link(record.source, '查看 ISU 成绩册 ↗')
            )
          : null,
        r.rounds.length
          ? [
              h('p', {
                class: 'career-note',
                text: '各轮次列出组内名次与用时。计时点下方为累计用时，最终名次按官方判定。'
              }),
              r.rounds.map((heat) =>
                h(
                  'div',
                  { class: 'career-heat' },
                  h(
                    'div',
                    {},
                    heat.round
                      ? link(roundSource(r, heat), stageLabel(heat) + ' ↗')
                      : h('span', { text: stageLabel(heat) }),
                    h('b', { text: heat.rank ? '第 ' + heat.rank + ' 名' : '' }),
                    h('span', {
                      class: 'num',
                      text: raceTime(heat) + (heat.record ? ' ' + heat.record : '')
                    })
                  ),
                  passages(heat)
                )
              )
            ]
          : note(
              r.started
                ? '已收录项目总名次，暂无逐轮计时。'
                : r.status === 'DNS'
                  ? '未起跑，未计入单项出赛。'
                  : '官方未列名次，也未查到逐轮出赛记录，未计入单项出赛。'
            ),
        h(
          'div',
          { class: 'career-links' },
          link(r.url, r.kind === 'olympics' ? 'Olympedia 逐轮成绩 ↗' : 'ISU 赛事成绩 ↗'),
          r.archive &&
            h('a', { href: '/results/events/' + r.archive + '/', text: '查看本站该站成绩 →' })
        )
      )
    );
  }

  function historyList(rows, record, state, change) {
    const kind = select(
      h,
      'kind',
      '赛事类型',
      [['all', '全部赛事'], ...Object.entries(kinds)],
      state.kind
    );
    const only = h('input', { type: 'checkbox', checked: state.medals });
    const list = h('div', { class: 'career-list' });
    const count = h('p', { class: 'career-note', role: 'status' });
    const more = h('button', { class: 'career-more', type: 'button' });
    const draw = (limit = 8) => {
      const filtered = rows.filter(
        (r) => (kind.value === 'all' || r.kind === kind.value) && (!only.checked || r.medal)
      );
      const total = totals(filtered);
      count.textContent =
        total.starts +
        ' 次出赛 · ' +
        total.podium +
        ' 枚奖牌' +
        (filtered.length > total.starts
          ? ' · 另有 ' + (filtered.length - total.starts) + ' 条未计入出赛'
          : '') +
        '　按赛事时间倒序';
      if (limit === 8) list.replaceChildren();
      if (!filtered.length) fill(list, note('此条件下没有成绩，请调整筛选条件。'));
      else
        list.append(
          ...filtered.slice(list.children.length, limit).map((r) => individual(r, record))
        );
      more.hidden = filtered.length <= limit;
      more.textContent = more.hidden
        ? ''
        : '再显示 ' + Math.min(8, filtered.length - limit) + ' 项';
      more.onclick = () => draw(limit + 8);
    };
    function update() {
      change(kind.value, only.checked);
      draw();
    }
    kind.addEventListener('change', update);
    only.addEventListener('change', update);
    draw();
    return h(
      'section',
      { class: 'career-history panel' },
      h(
        'div',
        { class: 'career-heading' },
        h('h3', { text: '单项成绩明细' }),
        h('div', { class: 'career-refine' }, kind, h('label', {}, only, '只看奖牌'))
      ),
      count,
      h(
        'div',
        { class: 'career-list-head', 'aria-hidden': 'true' },
        h('span', { text: '赛事与项目' }),
        h('span', { text: '总名次' }),
        h('span', { text: '收录最快' })
      ),
      list,
      more
    );
  }

  function methods(data) {
    return h(
      'details',
      { class: 'career-methods panel' },
      h('summary', { text: '数据范围与来源' }),
      h(
        'p',
        {},
        '武大靖的 ISU 编号为 7792。职业经历根据 ',
        link(data.athlete.profile, 'ISU 运动员资料 ↗'),
        ' 和 ',
        link(data.athlete.appointment, '新华社报道 ↗'),
        ' 核对。'
      ),
      h(
        'p',
        {},
        '收录成年国际比赛，未纳入国内赛、洲际赛、青少年赛事、全能和超级 3000 米。同站同距离的两次独立比赛分别计数。无出场证据的报名不计入，出场后被判罚或后续轮次未起跑仍计入出赛。'
      ),
      h(
        'p',
        {},
        '2014/15 赛季起沿用本站成绩库，早期世界杯、世锦赛由 ISU 赛事成绩补充。冬奥会结合本站档案及 ',
        link('https://www.olympedia.org/athletes/127580', 'Olympedia ↗'),
        ' 核对。接力只列本人有出场证据的冬奥项目，未合并到单项。'
      ),
      h(
        'p',
        {},
        '逐轮资料存在缺口。收录最快只取已核实的用时，可能漏掉其他轮次的更快成绩。领滑和同组交手限世界杯、世锦赛的有效记录，不能直接推算整段生涯的胜率。'
      )
    );
  }
  async function render({ root, fetchData }) {
    const record = site.ui.embeddedAthlete?.();
    const data =
      record?.schema_version === 1 &&
      record.athlete?.id === 'isu-7792' &&
      Array.isArray(record.entries)
        ? record
        : await fetchData('careers/wu-dajing.json');
    const { entries } = data;
    const years = entries.map((r) => Number(r.season.slice(0, 4)));
    const first = Math.min(...years);
    const seasons = Array.from(
      { length: Math.max(...years) - first + 1 },
      (_, i) => first + i + '/' + String(first + i + 1).slice(-2)
    );
    const params = new URLSearchParams(location.search);
    const distances = [500, 1000, 1500];
    const state = {
      meters: distances.includes(+params.get('distance')) ? +params.get('distance') : 500,
      season: seasons.includes(params.get('season')) ? params.get('season') : 'all',
      kind: Object.keys(kinds).includes(params.get('kind')) ? params.get('kind') : 'all',
      stage: stageFilters.find(([key]) => key === params.get('stage'))?.[0] || 'all',
      medals: params.get('medals') === '1'
    };
    const trend = h('div');
    const details = h('div', { class: 'career-focus' });
    const choices = distances.map((m) =>
      distanceCard(m, entries, (meters) => {
        state.meters = meters;
        state.season = 'all';
        draw();
      })
    );
    const store = () => {
      if (!/^https?:$/.test(location.protocol)) return;
      const url = new URL(location.href);
      for (const [k, v] of Object.entries({
        distance: state.meters,
        season: state.season,
        kind: state.kind,
        stage: state.stage,
        medals: state.medals ? '1' : 'all'
      })) {
        if (v === 'all') url.searchParams.delete(k);
        else url.searchParams.set(k, String(v));
      }
      window.history.replaceState(null, '', url);
    };
    function draw(fresh = true, save = true) {
      const rows = entries.filter((r) => r.meters === state.meters);
      const selectSeason = (season) => {
        state.season = state.season === season ? 'all' : season;
        draw(false);
      };
      for (const button of choices)
        button.setAttribute('aria-pressed', String(+button.dataset.meters === state.meters));
      if (fresh) fill(trend, seasonsChart(seasons, rows, state.meters, selectSeason));
      const columns = [...trend.querySelectorAll('.career-season')];
      if (!columns.some((el) => !el.disabled && el.dataset.season === state.season))
        state.season = 'all';
      for (const button of columns)
        button.setAttribute('aria-pressed', String(button.dataset.season === state.season));
      const filtered = rows.filter((r) => state.season === 'all' || r.season === state.season);
      const total = totals(filtered);
      fill(
        details,
        h(
          'div',
          { class: 'career-caption', role: 'status' },
          h('strong', {
            text:
              meterLabel(state.meters) +
              ' · ' +
              (state.season === 'all' ? '全部赛季' : state.season + ' 赛季')
          }),
          h('span', { text: total.starts + ' 次出赛　' + splitLabel(total.split) }),
          state.season !== 'all' &&
            h('button', {
              type: 'button',
              text: '清除赛季筛选 ×',
              onclick: () => selectSeason('all')
            })
        ),
        roundAnalysis(filtered, data.opponents, state, store),
        historyList(filtered, data.record, state, (kind, medals) => {
          state.kind = kind;
          state.medals = medals;
          store();
        })
      );
      if (save) store();
    }
    draw(true, false);
    const all = totals(entries);
    const sprint = totals(entries.filter((r) => r.meters === 500));
    root.replaceChildren(
      h(
        'div',
        { class: 'career' },
        profile(data),
        olympics(data),
        h(
          'section',
          { class: 'career-breakdown' },
          heading('单项表现', h('span', { text: '登台率 = 奖牌数 ÷ 出赛次数' })),
          h('p', {
            class: 'career-intro',
            text:
              all.podium +
              ' 枚单项奖牌中，' +
              sprint.podium +
              ' 枚来自 500 米。选择距离可切换下方分析。'
          }),
          h(
            'div',
            { class: 'career-distance-grid', role: 'group', 'aria-label': '按距离分析' },
            choices
          ),
          trend,
          details
        ),
        methods(data)
      )
    );
  }
  site.career = { render, totals, passingStats, matchups };
})();
