/* Site-level pages. Current event details keep their own schedule and roster views. */
(function () {
  'use strict';
  const site = (window.SSTS = window.SSTS || {});
  function header(h, title, description) {
    return h(
      'section',
      { class: 'season-head' },
      h('h1', { text: title }),
      description ? h('p', { class: 'lead', text: description }) : null
    );
  }
  function home(ctx, calendar, details) {
    const { h, root, nextCard, stationWindow, phase } = ctx;
    const stations = calendar.stations.map((st, i) => ({
      ...st,
      n: i + 1,
      detail: details[st.id]?.load_error ? null : details[st.id],
      dataError: Boolean(details[st.id]?.load_error),
      win: stationWindow(st, details[st.id]?.load_error ? null : details[st.id])
    }));
    const events = [
      ...stations,
      ...(calendar.championships || []).map((st) => ({
        ...st,
        isChampionship: true,
        win: stationWindow(st, null)
      }))
    ];
    const focus = site.ui.findFocus(events, phase);
    // Between stations the home page would otherwise forget the one that just finished.
    const last = stations.filter((st) => st.china_summary && phase(st.win) === 'done').at(-1);
    const recap = last && site.ui.chinaRecap(last.china_summary);
    root.replaceChildren(
      header(h, '短道速滑', calendar.season),
      focus
        ? nextCard(focus)
        : h(
            'section',
            { class: 'panel empty-state' },
            h('h2', { text: '本赛季比赛已结束' }),
            h('a', { class: 'btn', href: '/events/' }, '查看赛事')
          ),
      recap
        ? h(
            'section',
            { class: 'panel ticket-panel last-station', 'aria-label': last.city + '站中国队成绩' },
            h(
              'div',
              { class: 'ticket-copy' },
              h('p', { class: 'eyebrow', text: '上一站 · ' + last.city + '站 · 中国队' }),
              h('h2', { text: recap.medals || '未获奖牌' }),
              recap.podium.length
                ? h('p', { class: 'ticket-time', text: recap.podium.join(' · ') })
                : null,
              h('p', { class: 'ticket-time', text: recap.finals })
            ),
            h(
              'div',
              { class: 'ticket-actions' },
              h(
                'a',
                {
                  class: 'btn btn-ghost',
                  href: '/results/events/' + encodeURIComponent(last.results_event_id) + '/'
                },
                '查看成绩'
              )
            )
          )
        : null
    );
  }
  async function athletes(ctx, calendar) {
    const { h, root, fetchData } = ctx;
    root.replaceChildren(
      header(h, '运动员', calendar.season),
      h('p', { class: 'athlete-loading', role: 'status', text: '正在读取运动员名单…' })
    );
    try {
      const penalties = fetchData('penalties/index.json').catch(() => null);
      const index = await fetchData('athletes.json');
      const directory = [...index.items, ...(index.results_only || [])];
      const form = h('form', {
        class: 'directory-tools',
        role: 'search',
        'aria-label': '查找运动员'
      });
      const q = h('input', {
        type: 'search',
        name: 'q',
        placeholder: '姓名、头盔号或国家代码',
        'aria-label': '搜索运动员',
        autocomplete: 'off'
      });
      const country = h(
        'select',
        { name: 'country', 'aria-label': '运动员国家或地区' },
        h('option', { value: 'all', text: '全部国家 / 地区' }),
        [...new Set(directory.map((p) => p.country))]
          .sort()
          .map((c) => h('option', { value: c, text: c }))
      );
      const sex = h(
        'select',
        { name: 'gender', 'aria-label': '运动员性别' },
        [
          ['all', '全部'],
          ['women', '女子'],
          ['men', '男子']
        ].map(([value, text]) => h('option', { value, text }))
      );
      const params = new URLSearchParams(location.search);
      q.value = params.get('q') || '';
      if ([...country.options].some((o) => o.value === params.get('country')))
        country.value = params.get('country');
      if (['women', 'men'].includes(params.get('gender'))) sex.value = params.get('gender');
      const count = h('p', { class: 'directory-count faint', role: 'status' });
      // A retired skater's archive is separate from the current season's roster and count.
      const career = h(
        'a',
        { class: 'directory-career', href: '/athletes/wu-dajing/' },
        h('span', {}, '生涯档案', h('strong', { text: '武大靖' })),
        h('span', { text: '三届冬奥会 · 分项成绩与逐轮分析 →' })
      );
      const list = h('ul', { class: 'directory-grid' });
      const numberOf = (p) =>
        Number.isInteger(p.helmet_number) && p.helmet_number > 0
          ? p.helmet_number
          : Number.POSITIVE_INFINITY;
      const draw = () => {
        const query = q.value.trim().toLocaleLowerCase();
        career.hidden =
          !['all', 'CHN'].includes(country.value) ||
          !['all', 'men'].includes(sex.value) ||
          !query
            .split(/\s+/)
            .every((token) => '武大靖 wu dajing wudajing dajingwu chn 中国 主教练'.includes(token));
        const people = directory
          .filter(
            (p) =>
              (country.value === 'all' || p.country === country.value) &&
              (sex.value === 'all' || p.gender === sex.value) &&
              site.ui.athleteMatches(p, query)
          )
          .sort((a, b) => {
            const first = numberOf(a);
            const second = numberOf(b);
            // The Chinese team leads the directory; everyone else follows by helmet number.
            const home = Number(b.country === 'CHN') - Number(a.country === 'CHN');
            if (home) return home;
            return first === second
              ? (a.name_latin || a.name).localeCompare(b.name_latin || b.name) ||
                  a.id.localeCompare(b.id)
              : first - second;
          });
        count.textContent = '显示 ' + people.length + ' 人 · 共 ' + directory.length + ' 人';
        list.replaceChildren(
          ...people.map((p) =>
            h(
              'li',
              {},
              h(
                'a',
                {
                  class: 'panel directory-card',
                  href: p.id ? site.navigation.profileHref(p.id) : null,
                  'aria-label': p.name + ' · ' + p.country + ' · 查看档案'
                },
                h(
                  'div',
                  { class: 'directory-identity' },
                  Number.isInteger(p.helmet_number) && p.helmet_number > 0
                    ? h('span', {
                        class: 'directory-helmet num',
                        'aria-label': '赛季头盔号 ' + p.helmet_number,
                        text: String(p.helmet_number)
                      })
                    : null,
                  h('span', {
                    class: p.country === 'CHN' ? 'athlete-china' : 'athlete-nation',
                    text: p.country
                  }),
                  h('h2', { text: p.name }),
                  h(
                    'small',
                    { class: 'faint' },
                    p.gender === 'women' ? '女子' : '男子',
                    h('span', { class: 'directory-arrow', 'aria-hidden': 'true', text: '›' })
                  )
                ),
                p.season_rankings?.length
                  ? h(
                      'section',
                      { class: 'directory-rankings', 'aria-label': '单项排名' },
                      h(
                        'dl',
                        {},
                        p.season_rankings.map((r) =>
                          h(
                            'div',
                            {},
                            h('dt', { text: r.distance_m + 'm' }),
                            h('dd', {
                              class: 'num',
                              'aria-label': '第 ' + r.rank + ' 名',
                              text: r.rank + '名'
                            })
                          )
                        )
                      )
                    )
                  : null
              )
            )
          )
        );
        if (!people.length && career.hidden)
          list.append(h('li', { class: 'panel empty-state', text: '没有符合条件的运动员' }));
      };
      const update = () => {
        site.ui.writeFilters([q, country, sex]);
        draw();
      };
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        update();
      });
      q.addEventListener('input', update);
      country.addEventListener('change', update);
      sex.addEventListener('change', update);
      form.append(
        h(
          'label',
          { class: 'directory-search' },
          h('span', { class: 'sr-only', text: '姓名、头盔号或国家代码' }),
          q
        ),
        country,
        sex
      );
      const penaltySlot = h('div');
      const renderPenalties = (penaltyIndex) => {
        // Seven checkpoints represent official cumulative counts; only 3, 5 and 7 trigger restrictions.
        const penaltyThresholds = [3, 5, 7];
        const penaltyBar = (person) =>
          h(
            'span',
            { class: 'penalty-meter-wrap' },
            h(
              'span',
              {
                class: 'penalty-meter',
                role: 'progressbar',
                'aria-label': '有效累计判罚',
                'aria-valuemin': 0,
                'aria-valuemax': 7,
                'aria-valuenow': Math.min(person.total, 7),
                'aria-valuetext': person.total + ' 次有效判罚'
              },
              Array.from({ length: 7 }, (_, i) =>
                h('span', {
                  class:
                    'penalty-segment' +
                    (i < person.total ? ' is-filled' : '') +
                    (penaltyThresholds.includes(i + 1) ? ' is-threshold' : ''),
                  'aria-hidden': 'true'
                })
              )
            ),
            h(
              'span',
              { class: 'penalty-thresholds', 'aria-hidden': 'true' },
              penaltyThresholds.map((value) =>
                h('span', { class: 'penalty-threshold penalty-threshold-' + value, text: value })
              )
            )
          );
        const restrictionText = (restriction) => {
          const blocked = restriction?.blocked_individual_distances;
          if (!blocked) return '';
          if (restriction.distances_m?.length === 3) return '下站个人单项全部禁赛';
          if (restriction.distances_m?.length === blocked)
            return '下站禁报 ' + restriction.distances_m.map((m) => m + 'm').join('、');
          return '下站禁报排名最高的 ' + blocked + ' 项';
        };
        return penaltyIndex?.items?.length
          ? h(
              'details',
              { class: 'panel penalty-panel' },
              h('summary', {
                text:
                  '世巡赛累计判罚 · ' +
                  penaltyIndex.items.length +
                  ' 人 · 截至第 ' +
                  penaltyIndex.completed_events +
                  ' 站'
              }),
              penaltyIndex.detail_missing_event_ids?.length
                ? h('p', {
                    class: 'faint tiny',
                    text:
                      penaltyIndex.detail_missing_event_ids
                        .map((id) => calendar.stations.find((st) => st.id === id)?.city || id)
                        .join('、') + '站裁判明细待补，累计以正式报告为准。'
                  })
                : null,
              calendar.stations.filter((st) => Date.parse(st.date_end + 'T23:59:59Z') < Date.now())
                .length > penaltyIndex.completed_events
                ? h('p', {
                    class: 'faint tiny',
                    text: '后续已结束分站的官方 Protocol 尚未收录。这里只显示已核实的累计判罚；比赛结果里的 PEN 不直接计入累计。'
                  })
                : null,
              h(
                'ul',
                { class: 'penalty-list' },
                [...penaltyIndex.items]
                  .sort(
                    (a, b) =>
                      Number(b.country === 'CHN') - Number(a.country === 'CHN') ||
                      b.total - a.total ||
                      (a.name_latin || a.name).localeCompare(b.name_latin || b.name)
                  )
                  .map((person) =>
                    h(
                      'li',
                      { class: 'penalty-row' },
                      h(
                        'details',
                        { class: 'penalty-person' },
                        h(
                          'summary',
                          {},
                          h('span', {
                            class: 'penalty-name',
                            text: person.country + ' · ' + person.name
                          }),
                          h('b', { class: 'num penalty-count', text: person.total + ' 次' }),
                          penaltyBar(person),
                          person.next_restriction?.blocked_individual_distances
                            ? h('span', {
                                class: 'penalty-restriction',
                                text: restrictionText(person.next_restriction)
                              })
                            : null
                        ),
                        h(
                          'ul',
                          { class: 'penalty-details' },
                          (person.details || []).map((item) =>
                            h(
                              'li',
                              {},
                              h('span', {
                                text:
                                  (calendar.stations.find((st) => st.id === item.event_id)?.city ||
                                    item.event_id) +
                                  ' · ' +
                                  item.distance_m +
                                  'm ' +
                                  item.round_label
                              }),
                              h('b', { class: 'num', text: item.infringement_code }),
                              !item.counted
                                ? h('small', { class: 'faint', text: '不计入累计' })
                                : null
                            )
                          )
                        )
                      )
                    )
                  )
              ),
              h('a', {
                href: penaltyIndex.source_url,
                target: '_blank',
                rel: 'noopener noreferrer',
                class: 'faint tiny',
                text: '官方 Protocol'
              })
            )
          : null;
      };
      root.replaceChildren(
        header(h, '运动员', calendar.season),
        penaltySlot,
        form,
        career,
        index.items.some((p) => p.season_rankings?.length)
          ? h(
              'div',
              { class: 'directory-ranking-context' },
              h('h2', { text: '本赛季世巡赛排名' }),
              index.ranking_context
                ? h(
                    'span',
                    { class: 'faint tiny' },
                    'ISU 赛季榜 · 同步于 ' + index.ranking_context.synced_at.slice(0, 10),
                    ' · ',
                    h('a', {
                      href: index.ranking_context.source_url,
                      target: '_blank',
                      rel: 'noopener noreferrer',
                      text: '官方来源'
                    })
                  )
                : index.ranking_as_of?.length
                  ? h('span', {
                      class: 'faint tiny',
                      text: '截至' + index.ranking_as_of.map((e) => e.city + '站').join('、')
                    })
                  : null
            )
          : null,
        count,
        list
      );
      draw();
      penalties.then((index) => {
        if (penaltySlot.isConnected) site.ui.fill(penaltySlot, renderPenalties(index));
      });
    } catch (_) {
      root.replaceChildren(
        header(h, '运动员', calendar.season),
        h(
          'section',
          { class: 'panel empty-state' },
          h('h2', { text: '名单暂时无法加载' }),
          h(
            'button',
            { class: 'btn', type: 'button', onclick: () => athletes(ctx, calendar) },
            '重试'
          )
        )
      );
    }
  }
  site.portal = { home, athletes };
})();
