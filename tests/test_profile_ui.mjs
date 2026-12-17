import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';

const file = (name) => readFile(new URL('../dist/' + name, import.meta.url), 'utf8');
const [shell, profilePage, index] = await Promise.all([
  file('site.js'),
  file('profile-page.js'),
  file('data/athletes.json').then(JSON.parse)
]);
const roster = [...index.items, ...index.results_only];
const lookup = (name) => roster.find((p) => p.name === name);
const path = (name) => '/athletes/' + lookup(name).id + '/';
const inSeason = (name, run) => test(name, { skip: index.season !== '2026/27' }, run);
const tick = async (check) => {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('Expected profile state did not appear');
};

async function open(t, route, { failed = '', shellData } = {}) {
  const html = await file(route.split('?')[0].slice(1) + 'index.html');
  const dom = new JSDOM(html, {
    url: 'https://skating.test' + route,
    referrer: 'https://skating.test/athletes/?q=Li&country=CHN',
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  const w = dom.window;
  t.after(() => w.close());
  const one = (selector) => w.document.querySelector(selector);
  if (shellData === null) one('#athlete-data').remove();
  else if (shellData !== undefined) one('#athlete-data').textContent = shellData;
  const all = (selector) => [...w.document.querySelectorAll(selector)];
  const query = (key) => new URL(w.location.href).searchParams.get(key);
  const change = (selector, value, event = 'change') => {
    const item = one(selector);
    item.value = value;
    item.dispatchEvent(new w.Event(event));
  };
  const requests = [],
    copied = [];
  w.matchMedia = () => ({ matches: false, addEventListener() {} });
  w.HTMLElement.prototype.scrollIntoView = function () {};
  w.HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  w.HTMLDialogElement.prototype.close = function () {
    this.open = false;
    this.dispatchEvent(new w.Event('close'));
  };
  w.navigator.clipboard = { writeText: async (v) => copied.push(v) };
  w.fetch = async (input) => {
    const { pathname } = new URL(input, w.location.href);
    requests.push(pathname);
    if (failed && pathname.includes(failed)) {
      failed = '';
      return new Response('', { status: 503 });
    }
    return new Response(
      await file(pathname.slice(1) + (pathname.endsWith('/') ? 'index.html' : ''))
    );
  };
  const head = w.document.head;
  const append = head.append.bind(head);
  head.append = (node, ...rest) => {
    append(node, ...rest);
    if (node.tagName === 'SCRIPT' && node.getAttribute('src') === '/profile-page.js') {
      requests.push('/profile-page.js');
      w.eval(profilePage);
      node.onload();
    }
  };
  w.eval(shell);
  await tick(() => !one('#app[aria-busy]'));
  return { w, one, all, query, change, requests, copied };
}

inSeason(
  'a direct page only loads that athlete and keeps distance, filters and chart positions separate',
  async (t) => {
    const { w, one, all, change, requests, query, copied } = await open(
      t,
      path('孙龙') + '?distance=1000'
    );
    assert.match(w.document.title, /孙龙/);
    assert.match(one('.sk-back').href, /athletes\/\?q=Li&country=CHN/);
    assert.deepEqual(requests, ['/profile-page.js']);
    assert.equal(all('link[href="/profile.css"]').length, 1);
    assert.equal(one('.sk-controls button[aria-pressed=true]').dataset.value, '1000');
    assert.match(one('.sk-personal-best').textContent, /1:24\.802/);
    assert.equal(one('.sk-plot').style.getPropertyValue('--n'), String(all('.sk-point').length));
    assert.ok(new Set(all('.sk-point').map((p) => p.style.getPropertyValue('--y'))).size > 1);
    assert.equal(all('.sk-point').filter((p) => p.title.includes('北京')).length, 1);
    one('.sk-trend [data-value=time]').click();
    assert.equal(query('trend'), 'time');
    one('.sk-personal-best').click();
    await tick(() => one('.sk-heat-detail') && query('heat'));
    assert.match(one('.sk-heat[open]').textContent, /1:24\.802/);
    assert.equal(all('.sk-laps tbody tr').length, 9);
    assert.deepEqual(
      all('.sk-trace b').map((n) => n.textContent),
      all('.sk-laps tbody tr td:last-child').map((n) => n.textContent)
    );
    assert.ok(one('.sk-field a').href.includes('?distance=1000&season=2026-27'));
    one('.sk-share').click();
    const share = new URL(copied[0]);
    assert.equal(share.searchParams.get('distance'), '1000');
    assert.equal(share.searchParams.get('season'), '2026-27');
    const restored = await open(t, share.pathname + share.search);
    await tick(() => restored.one('.sk-heat-detail'));
    assert.equal(restored.one('.sk-heat[open]').dataset.heat, query('heat'));
    one('.sk-controls [data-value="1500"]').click();
    assert.equal(query('distance'), '1500');
    assert.equal(query('heat'), null);
    one('.sk-personal-best').click();
    await tick(() => one('.sk-heat-detail'));
    assert.ok(one('.sk-timing-note'), 'The fastest Seoul 1500 has no verified splits');
    one('.sk-point[title*="北京"]').click();
    one('.sk-meet[open] .sk-heat').open = true;
    await tick(() => one('.sk-laps'));
    assert.equal(all('.sk-laps tbody tr').length, 14);
    assert.equal(all('.sk-trace b').length, 14);
    change('select[name=season]', 'all');
    assert.ok(one('.sk-trend').textContent.includes('历季表现'));
    one('.sk-point').click();
    assert.notEqual(one('select[name=season]').value, 'all');
    assert.deepEqual(requests, ['/profile-page.js']);
  }
);

inSeason(
  'metric and bell selections expose the actual eligible heats, including unsuccessful attempts',
  async (t) => {
    const { one, all, change, query } = await open(
      t,
      path('孙龙') + '?distance=1000&season=2026-27'
    );
    const gain = one('[data-signal=gain]');
    assert.match(gain.textContent, /71%5\/7/);
    gain.click();
    assert.equal(query('sample'), 'gain');
    assert.equal(all('.sk-sample-line').length, 7);
    assert.equal(all('.sk-sample-line b.sk-q').length, 5);
    assert.match(one('.sk-sample-head').textContent, /同项其他选手/);
    assert.ok(all('.sk-sample-line').every((p) => p.textContent.includes('剩两圈')));
    one('[data-signal=chase]').click();
    assert.match(one('.sk-sample-line').textContent, /落后 .* 秒.*末圈/);
    one('[data-signal=front]').click();
    assert.match(one('.sk-sample-line').textContent, /进末圈第 1 名/);
    change('select[name=sample]', 'all');
    assert.equal(one('.sk-sample-line'), null);
    assert.equal(query('sample'), null);
    one('.sk-help').click();
    assert.match(one('dialog[open]').textContent, /0\.25 秒/);
    one('dialog .sk-icon').click();
    assert.equal(one('dialog'), null);
    one('[data-tab=relays]').click();
    assert.ok(all('.sk-relay').length > 0);
    assert.equal(query('tab'), 'relays');
    one('[data-tab=opponents]').click();
    change('.sk-tools input', 'zhang zixia', 'input');
    assert.equal(all('.sk-opponent').length, 1);
    one('.sk-opponent').open = true;
    await tick(() => one('.sk-meeting'));
    one('.sk-meeting').click();
    await tick(() => one('.sk-heat-detail'));
    assert.equal(query('tab'), null);
  }
);

inSeason(
  'compare is lazy, same-gender, shareable and limited to the selected event and season',
  async (t) => {
    const { one, all, change, requests, query, w } = await open(t, path('孙龙') + '?distance=1000');
    assert.ok(!requests.includes('/data/athletes.json'));
    one('.sk-compare-btn').click();
    await tick(() => one('.sk-candidate'));
    assert.ok(!all('.sk-candidate b').some((n) => ['孙龙', '公俐'].includes(n.textContent)));
    const rival = lookup('张子夏');
    change('dialog input', '#' + rival.helmet_number, 'input');
    assert.equal(all('.sk-candidate').length, 1);
    one('.sk-candidate').click();
    await tick(() => one('.sk-comparison'));
    assert.equal(query('vs'), rival.id);
    assert.match(one('.sk-versus').textContent, /孙龙.*张子夏/);
    assert.equal(all('.sk-joint-row').length, 3);
    assert.deepEqual(requests, ['/profile-page.js', '/data/athletes.json', path('张子夏')]);
    const other = await open(t, w.location.pathname + w.location.search);
    await tick(() => other.one('.sk-comparison'));
    assert.equal(other.one('.sk-wins').textContent, one('.sk-wins').textContent);
    change('select[name=season]', '2023/24');
    assert.match(one('.sk-compare').textContent, /没有起跑记录/);
    one('[aria-label="结束对比"]').click();
    assert.equal(query('vs'), null);
    assert.equal(one('.sk-compare'), null);
  }
);

inSeason(
  'a single meet uses round rows and an unused substitute has no invented performance',
  async (t) => {
    const sparse = await open(t, path('Viola SIMONINI'));
    assert.ok(sparse.one('.sk-mini-heat'));
    assert.equal(sparse.one('.sk-plot'), null);
    sparse.one('.sk-mini-heat').click();
    await tick(() => sparse.one('.sk-heat-detail'));
    const sub = await open(t, path('杨茸秒'));
    assert.match(sub.one('.sk-entry-list').textContent, /北京.*替补/);
    assert.equal(sub.one('.sk-totals'), null);
    assert.equal(sub.one('.sk-compare-btn'), null);
    assert.match(sub.one('.sk-blank').textContent, /暂无个人项目起跑记录/);
  }
);

inSeason(
  'missing payloads retry in place and invalid query values cannot request unrelated files',
  async (t) => {
    const { one, requests, query } = await open(
      t,
      path('李坤') + '?distance=666&season=2039&vs=..%2Fother&sample=__proto__&tab=constructor',
      { failed: '/data/profiles', shellData: null }
    );
    assert.match(one('.sk-error').textContent, /暂时无法加载/);
    one('.sk-error button').click();
    await tick(() => one('.sk-profile'));
    assert.equal(one('.sk-error'), null);
    assert.equal(query('sample'), null);
    assert.equal(query('vs'), null);
    assert.equal(query('tab'), null);
    assert.ok(requests.every((s) => !s.includes('other')));
    const blocked = await open(t, path('李坤') + '?vs=' + lookup('公俐').id);
    await tick(() => blocked.one('.sk-compare'));
    assert.equal(blocked.one('.sk-versus'), null);
    assert.ok(!blocked.one('.sk-comparison'));
  }
);

inSeason('a malformed or stale offline shell cannot show another athlete', async (t) => {
  const stale = await file('data/profiles/' + lookup('张子夏').id + '.json');
  for (const shellData of ['{', stale, '{"schema_version":2}']) {
    const { one, requests } = await open(t, path('孙龙'), { shellData });
    assert.equal(one('.sk-profile h1').textContent, '孙龙');
    assert.deepEqual(requests, [
      '/profile-page.js',
      '/data/profiles/' + lookup('孙龙').id + '.json'
    ]);
  }
});

inSeason('a missing comparison document falls back to the matching JSON only', async (t) => {
  const peer = lookup('张子夏').id;
  const { one, requests } = await open(t, path('孙龙') + '?vs=' + peer, { failed: path('张子夏') });
  await tick(() => one('.sk-comparison'));
  assert.match(one('.sk-versus').textContent, /孙龙.*张子夏/);
  assert.deepEqual(requests, [
    '/profile-page.js',
    path('张子夏'),
    '/data/profiles/' + peer + '.json'
  ]);
});
