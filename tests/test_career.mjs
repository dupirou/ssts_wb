import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { projectCareer } from '../tools/build_career.mjs';

const file = (name) => readFile(new URL('../' + name, import.meta.url), 'utf8');
const [source, data, script, career, html] = await Promise.all([
  file('data/careers/wu-dajing.json').then(JSON.parse),
  file('dist/data/careers/wu-dajing.json').then(JSON.parse),
  file('dist/site.js'),
  file('dist/career-page.js'),
  file('dist/athletes/wu-dajing/index.html')
]);
const archive = JSON.parse(await file('dist/data/results.json'));
const row = (id) => data.entries.find((r) => r.id === id);
const read = (obj) => JSON.parse(JSON.stringify(obj));

test('career joins ISU IDs and Olympic starts, keeping races, medals and team results separate', () => {
  const original = JSON.stringify(archive);
  assert.deepEqual(read(projectCareer(archive, source)), data);
  assert.equal(JSON.stringify(archive), original);
  assert.equal(data.entries.length, 103);
  const starts = data.entries.filter((r) => r.started);
  assert.equal(starts.length, 101);
  assert.equal(new Set(starts.map((r) => r.start)).size, 49);
  assert.deepEqual(
    data.entries.filter((r) => !r.started).map((r) => [r.id, r.status]),
    [
      [7631, 'DNS'],
      [7150, 'unconfirmed']
    ]
  );
  assert.equal(row(3374).status, 'DNS');
  assert.equal(row(3374).started, true);
  assert.equal(row(3374).rounds.filter((h) => h.ms).length, 4);
  assert.equal(row(3374).rounds.at(-1).stage, 'FB');
  assert.equal(row(4758).started, true);
  assert.equal(row(4758).medal, false);
  assert.equal(row(4194).best, 39505);
  assert.equal(row(4194).rounds[0].ms, 39944);
  assert.deepEqual(
    [7460, 7703].map((id) => [row(id).race, row(id).rank]),
    [
      [1, 2],
      [2, 1]
    ]
  );
  assert.deepEqual(
    [500, 1000, 1500].map((m) => {
      const r = starts.filter((e) => e.meters === m);
      return [r.length, ...[1, 2, 3].map((n) => r.filter((e) => e.medal && e.rank === n).length)];
    }),
    [
      [54, 17, 10, 3],
      [40, 3, 0, 1],
      [7, 0, 0, 0]
    ]
  );
  assert.deepEqual(
    data.entries.filter((r) => r.kind === 'olympics' && r.medal).map((r) => r.rank),
    [1, 2]
  );
  assert.deepEqual(
    data.relays.map((r) => [r.year, r.meters, r.rank]),
    [
      [2014, 5000, 3],
      [2018, 5000, 2],
      [2022, 5000, 5],
      [2022, 2000, 1]
    ]
  );
  assert.equal(row('og-2022-500').rank, 6);
  assert.equal(row('og-2022-500').rounds.at(-1).rank, 1);
  assert.equal(row('og-2022-500').medal, false);
  assert.deepEqual(
    row('og-2018-500').rounds.map((r) => r.ms),
    [40264, 39800, 40087, 39584]
  );
});

test('inconsistent source data cannot silently change a career', () => {
  for (const corrupt of [
    (d) => d.heats.push(d.heats[0]),
    (d) => (d.heats[0].result = 999999),
    (d) => (d.heats.find((h) => h.passes).passes[1][0] = 0),
    (d) => (d.heats.find((h) => h.passes).passes.at(-1)[0] += 26),
    (d) => (d.heats.find((h) => h.rivals).rivals['7792'] = 2),
    (d) => (d.olympics[1].entries[0].rank = 3),
    (d) => (d.olympics[1].entries[0].rounds.at(-1).ms = 39000),
    (d) => d.olympics[2].entries.push(d.olympics[2].entries.at(-1)),
    (d) => (d.olympics[2].entries.at(-1).rank = 3),
    (d) => d.early.push(d.early[0])
  ]) {
    const changed = structuredClone(source);
    corrupt(changed);
    assert.throws(() => projectCareer(archive, changed));
  }
});

async function page(t, path) {
  const dom = new JSDOM(
    path.startsWith('/athletes/wu-dajing') ? html : await file('dist/athletes/index.html'),
    {
      url: 'https://stss.test' + path,
      runScripts: 'outside-only',
      pretendToBeVisual: true
    }
  );
  const w = dom.window;
  t.after(() => w.close());
  w.matchMedia = () => ({ matches: false, addEventListener() {} });
  const requests = [];
  w.fetch = async (input) => {
    const { pathname } = new URL(input, w.location.href);
    requests.push(pathname);
    return new Response(await file('dist' + pathname));
  };
  const append = w.document.head.append.bind(w.document.head);
  w.document.head.append = (node, ...more) => {
    append(node, ...more);
    if (node.tagName === 'SCRIPT' && node.getAttribute('src') === '/career-page.js') {
      requests.push('/career-page.js');
      w.eval(career);
      node.onload();
    }
  };
  w.eval(script);
  for (let i = 0; i < 100; i++) {
    if (!w.document.querySelector('#app[aria-busy]')) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const one = (selector) => w.document.querySelector(selector);
  const all = (selector) => [...w.document.querySelectorAll(selector)];
  const change = (selector, value, event = 'change') => {
    const control = one(selector);
    control.value = value;
    control.dispatchEvent(new w.Event(event));
  };
  return { w, requests, one, all, change };
}

test('career loads its own data only, reports comparable heats, and preserves URL filters', async (t) => {
  assert.match(html, /stylesheet" href="\/career.css/);
  const { w, one, all, change, requests } = await page(t, '/athletes/wu-dajing/?theme=light');
  assert.deepEqual(requests, ['/career-page.js']);
  assert.deepEqual(JSON.parse(one('#athlete-data').textContent), data);
  assert.equal(one('body').dataset.page, 'career');
  assert.equal(one('a[aria-current="page"]').pathname, '/athletes/');
  assert.match(one('h1').textContent, /武大靖/);
  assert.equal(all('.career-olympic').length, 11);
  assert.equal(all('.career-season').length, 11);
  assert.equal(one('[data-season="2020/21"]').disabled, true);
  const sprints = data.entries.filter((r) => r.meters === 500);
  assert.deepEqual(read(w.SSTS.career.passingStats(sprints)), {
    n: 79,
    led: 60,
    won: 47,
    other: 19,
    caught: 7,
    swept: 47
  });
  assert.equal(all('.career-row').length, 8);
  one('.career-more').click();
  assert.equal(all('.career-row').length, 16);
  change('select[name="opponent"]', '4313');
  assert.equal(all('.career-versus').length, 15);
  assert.match(one('.career-analysis').textContent, /38 次单项出赛，共 79 组/);
  assert.equal(all('.career-chase a').length, 7);
  assert.match(one('.career-chase').textContent, /2014 首尔 · 半决赛 ↗2 → 2 → 2 → 2 → 1/);
  change('select[name="stage"]', 'SF');
  assert.match(one('.career-analysis').textContent, /19 \/ 24/);
  assert.match(one('.career-analysis').textContent, /16 \/ 19/);
  assert.equal(all('.career-row').length, 16);
  change('select[name="stage"]', 'finals');
  assert.match(one('.career-analysis').textContent, /20 组/);
  change('select[name="stage"]', 'FA');
  assert.match(one('.career-analysis').textContent, /15 组/);
  change('select[name="stage"]', 'all');
  change('select[name="opponent"]', '4313');
  assert.match(one('.career-opponents').textContent, /10 胜 5 负/);
  one('[data-season="2018/19"]').click();
  assert.equal(all('.career-row').length, 4);
  assert.match(one('.career-caption').textContent, /3 金/);
  one('[data-meters="1000"]').click();
  one('[data-season="2021/22"]').click();
  assert.match(one('[data-id="3374"] summary').textContent, /B 组决赛未起跑/);
  assert.equal(all('[data-id="3374"] .career-heat').length, 5);
  assert.equal(all('[data-id="3374"] [data-points="9"]').length, 4);
  change('select[name="kind"]', 'olympics');
  assert.equal(all('.career-row').length, 1);
  const saved = await page(t, w.location.pathname + w.location.search);
  assert.equal(saved.one('.career-row').dataset.id, 'og-2022-1000');
  assert.equal(new URLSearchParams(w.location.search).get('theme'), 'light');
  one('[data-meters="1500"]').click();
  assert.match(one('.career-analysis').textContent, /样本不足/);
  one('.career-refine input').click();
  assert.equal(all('.career-row').length, 0);
  assert.match(one('.career-history').textContent, /没有成绩/);
});

test('a retired athlete is searchable separately from current entries', async (t) => {
  const { one, all, change, requests } = await page(t, '/athletes/');
  const count = all('.directory-card').length;
  assert(count > 0);
  const link = one('.directory-career');
  assert.equal(link.pathname, '/athletes/wu-dajing/');
  for (const q of ['武大靖', 'Dajing WU', 'wu dajing', '主教练']) {
    change('input[name="q"]', q, 'input');
    assert.equal(link.hidden, false);
    assert.equal(all('.directory-card').length, 0);
    assert.equal(one('.directory-grid .empty-state'), null);
  }
  change('select[name="country"]', 'KOR');
  assert.equal(link.hidden, true);
  change('select[name="country"]', 'all');
  change('select[name="gender"]', 'women');
  assert.equal(link.hidden, true);
  change('select[name="gender"]', 'all');
  change('input[name="q"]', '李坤', 'input');
  assert.equal(link.hidden, true);
  change('input[name="q"]', '', 'input');
  assert.equal(all('.directory-card').length, count);
  assert(!requests.some((path) => path.includes('career')));
});
