/* Shared DOM, filter and table primitives; no business data. */
(function () {
  'use strict';
  const SVGNS = 'http://www.w3.org/2000/svg';
  const site = (window.SSTS = window.SSTS || {});
  function h(name, props, ...kids) {
    const el = document.createElement(name);
    setProps(el, props);
    append(el, kids);
    return el;
  }
  function s(name, attrs, ...kids) {
    const el = document.createElementNS(SVGNS, name);
    for (const [k, v] of Object.entries(attrs || {})) if (v != null) el.setAttribute(k, String(v));
    append(el, kids);
    return el;
  }
  function setProps(el, props) {
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = String(v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k === 'style') {
        for (const [name, value] of Object.entries(v)) {
          if (name.startsWith('--')) el.style.setProperty(name, value);
          else el.style[name] = value;
        }
      } else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  function append(el, kids) {
    for (const kid of kids.flat(Infinity)) {
      if (kid == null || kid === false) continue;
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
  }
  // replaceChildren() would print null/false; fill() skips them like h().
  const fill = (el, ...kids) => {
    el.replaceChildren();
    append(el, kids);
    return el;
  };
  function select(h, name, label, values, value) {
    const el = h(
      'select',
      { name, 'aria-label': label },
      values.map(([value, text]) => h('option', { value, text }))
    );
    if (values.some(([id]) => id === value)) el.value = value;
    return el;
  }
  // Free-text lookup affects display only. The compiler joins results by ID.
  function athleteMatches(p, text) {
    const normal = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    const words = normal(text.trim()).split(/\s+/).filter(Boolean);
    if (!words.length) return true;
    const names = [p.name, p.name_latin, ...(p.aliases || [])].filter(Boolean).map(normal);
    const tokens = [...names, normal(p.country || ''), p.country === 'CHN' ? '中国' : ''];
    for (const name of names) {
      const parts = name.split(/[\s-]+/);
      if (parts.length > 1) {
        tokens.push(parts.join(''), parts.at(-1) + parts.slice(0, -1).join(''));
      }
    }
    return words.every((word) =>
      /^#?\d+$/.test(word)
        ? Number(word.replace('#', '')) === p.helmet_number
        : tokens.some((s) => s.includes(word))
    );
  }
  function writeFilters(controls, path) {
    const url = new URL(location.href);
    if (path) url.pathname = path;
    url.searchParams.delete('view');
    for (const el of controls) {
      if (el.value && el.value !== 'all') url.searchParams.set(el.name, el.value);
      else url.searchParams.delete(el.name);
    }
    window.history.replaceState(null, '', url);
  }
  const tableScroll = (h, table, label, cls = 'stats-scroll') =>
    h('div', { class: cls, tabindex: '0', 'aria-label': label }, table);
  // Shared event choice: prefer a genuinely live event, then the next dated event.
  const findFocus = (events, phase) =>
    events.find((event) => phase(event.win) === 'live') ||
    events.find((event) => phase(event.win) === 'upcoming');
  async function readResponse(url, options, read) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(url, { ...options, signal: controller.signal });
      if (!response.ok) throw new Error('数据请求失败: ' + response.status);
      return await read(response);
    } finally {
      clearTimeout(timeout);
    }
  }
  function requestJSON(url, options = {}) {
    return readResponse(url, options, (response) => response.json());
  }
  // A previously cached shell can be missing this block or belong to a
  // different athlete. Callers check both the schema and the requested ID.
  function embeddedAthlete(doc = document) {
    const block = doc.querySelector('script#athlete-data[type="application/json"]');
    if (!block) return null;
    try {
      return JSON.parse(block.textContent);
    } catch {
      return null;
    }
  }
  function requestAthletePage(path) {
    return readResponse(path, {}, async (response) => {
      const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
      return embeddedAthlete(doc);
    });
  }
  // One event's Chinese-team recap, from the compact summary the build attaches to lists.
  const MEDALS = ['金', '银', '铜'];
  const GENDERS = { women: '女子', men: '男子', mixed: '混合' };
  function chinaRecap(summary) {
    const medals = summary.medals
      .map((count, i) => (count ? count + ' ' + MEDALS[i] : null))
      .filter(Boolean)
      .join(' ');
    return {
      medals,
      podium: summary.podium.map(({ project, rank }) => {
        const [gender, distance] = project.split('-');
        return (
          MEDALS[rank - 1] +
          '牌 ' +
          GENDERS[gender] +
          ' ' +
          distance +
          ' 米' +
          (distance >= 2000 ? '接力' : '')
        );
      }),
      finals: 'A 组决赛 ' + summary.a_finals + ' · 前 8 名 ' + summary.top8
    };
  }
  const icons = {
    roster: [
      [
        'path',
        { d: 'M9 4.5H6a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-13a2 2 0 0 0-2-2h-3' }
      ],
      ['rect', { x: 9, y: 2.5, width: 6, height: 4, rx: 1 }],
      ['path', { d: 'M8 11h8M8 15h5' }]
    ]
  };
  site.ui = {
    h,
    s,
    append,
    fill,
    select,
    athleteMatches,
    writeFilters,
    tableScroll,
    findFocus,
    requestJSON,
    embeddedAthlete,
    requestAthletePage,
    chinaRecap,
    icons
  };
})();
