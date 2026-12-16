/* Shared page addresses and global navigation. Event query links remain valid. */
(function () {
  'use strict';
  const site = (window.SSTS = window.SSTS || {});
  const publicForecast = location.hostname === 'forecast.fusu.uk';
  const sections = [
    { id: 'home', label: '首页', href: '/', icon: 'home' },
    { id: 'events', label: '赛事', href: '/events/', icon: 'calendar' },
    { id: 'results', label: '成绩', href: '/results/', icon: 'history' },
    { id: 'athletes', label: '运动员', href: '/athletes/', icon: 'people' },
    { id: 'roster', label: '阵容', href: '/roster/', icon: 'roster' }
  ].filter((section) => !publicForecast || section.id !== 'roster');
  function resolve(input) {
    const url = new URL(input.href || input, location.origin);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (path === '/' && url.searchParams.has('station')) {
      return {
        page: 'event',
        section: 'events',
        event: url.searchParams.get('station'),
        legacy: true
      };
    }
    if (path === '/' && url.searchParams.get('view') === 'history')
      return { page: 'results', section: 'results', view: 'event', legacy: true };
    if (path === '/') return { page: 'home', section: 'home' };
    if (
      path === '/history' ||
      (path === '/results' &&
        ['view', 'cycle', 'season', 'event', 'kind', 'gender', 'distance', 'athlete'].some((key) =>
          url.searchParams.has(key)
        ))
    )
      return { page: 'results', section: 'results', view: 'event' };
    const results = path.match(/^\/results\/(events|seasons|cycles)(?:\/([a-z0-9-]+))?$/);
    if (results)
      return {
        page: 'results',
        section: 'results',
        view: { events: 'event', seasons: 'season', cycles: 'cycle' }[results[1]],
        id: results[2]
      };
    if (path === '/results/compare')
      return { page: 'results', section: 'results', view: 'compare' };
    if (path === '/athletes/wu-dajing') return { page: 'career', section: 'athletes' };
    const skater = path.match(/^\/athletes\/(ath-[a-f0-9]{20})$/);
    if (skater) return { page: 'profile', section: 'athletes', id: skater[1] };
    const section = sections.find((s) => s.href.replace(/\/$/, '') === path);
    if (section) return { page: section.id, section: section.id };
    const event = path.match(/^\/events\/(\d{4}-\d{2})\/([a-z0-9-]+)$/);
    if (event) return { page: 'event', section: 'events', season: event[1], event: event[2] };
    return { page: 'not-found', section: null };
  }
  const validProfile = (id) => /^ath-[a-f0-9]{20}$/.test(id);
  function profileHref(id, meters, season) {
    if (!validProfile(id)) return null;
    const path = '/athletes/' + id + '/';
    if (![500, 1000, 1500].includes(meters)) return path;
    const year = /^(all|\d{4}\/\d{2})$/.test(season) ? '&season=' + season.replace('/', '-') : '';
    return path + '?distance=' + meters + year;
  }
  // Some event rosters and classifications use different IDs. Enhance only
  // names with a published destination. Rendering never waits for this file.
  let links;
  function profileName(person, meters) {
    const { h, requestJSON } = site.ui;
    if (!validProfile(person.athlete_id)) return person.name;
    const label = h('span', { text: person.name });
    links ??= requestJSON('/data/profile-links.json').catch(() => {
      links = null;
      return null;
    });
    links.then((map) => {
      if (!label.isConnected) return;
      const href = profileHref(map?.[person.athlete_id], meters);
      if (href)
        label.replaceWith(
          h('a', { href, class: 'profile-name', text: person.name, title: '查看运动员档案' })
        );
    });
    return label;
  }
  function eventHref(id, season) {
    return (
      '/events/' + encodeURIComponent(season.replace('/', '-')) + '/' + encodeURIComponent(id) + '/'
    );
  }
  // Round selection is URL state on this host only. A main-site link never unlocks analysis.
  function roundLocation(href = location.href) {
    const query = new URL(href, location.origin).searchParams;
    const key = query.get('round');
    if (!key) return null;
    return {
      key,
      heat: query.get('heat') || null,
      tab:
        publicForecast && ['results', 'forecast'].includes(query.get('tab'))
          ? query.get('tab')
          : null
    };
  }
  function roundHref(selection, href = location.href) {
    const url = new URL(href, location.origin);
    for (const field of ['round', 'heat', 'tab']) url.searchParams.delete(field);
    if (selection) {
      url.searchParams.set('round', selection.key);
      if (selection.heat) url.searchParams.set('heat', selection.heat);
      if (publicForecast && selection.tab) url.searchParams.set('tab', selection.tab);
    }
    return url;
  }
  function render(h, icon, route) {
    const nav = document.getElementById('site-nav');
    nav.replaceChildren(
      ...sections.map((s) =>
        h(
          'a',
          {
            href: s.href,
            class: 'site-nav-item',
            'aria-current': route.section === s.id ? 'page' : null
          },
          icon(s.icon),
          h('span', { text: s.label })
        )
      )
    );
  }
  site.navigation = {
    sections,
    resolve,
    profileHref,
    profileName,
    eventHref,
    roundLocation,
    roundHref,
    render,
    publicForecast
  };
})();
