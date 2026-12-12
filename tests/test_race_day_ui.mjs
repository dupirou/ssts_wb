import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';

const load = (name) => readFile(new URL('../' + name, import.meta.url), 'utf8');
const [html, script, calendar, schedule, competition] = await Promise.all([
  load('web/index.html'),
  Promise.all(
    ['ui', 'navigation', 'portal', 'round-detail', 'app'].map((name) => load('web/' + name + '.js'))
  ).then((parts) => parts.join('\n')),
  load('dist/data/calendar.json').then(JSON.parse),
  load('dist/data/beijing.json').then(JSON.parse),
  load('dist/data/competitions/beijing/rounds.json').then(JSON.parse)
]);
const roundKey = '2026-12-06/repechage/men/1000/heats/-';
const heat = competition.items.find((item) => item.round_key === roundKey);
const replayHeat = competition.items.find(
  (item) => item.round_key === roundKey && item.id !== heat.id
);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 250; i++) {
    if (check()) return;
    await delay(5);
  }
  throw new Error('Race-day UI did not settle');
}

function station(t, host, query = {}, initial = '2026-12-06T06:10:00Z') {
  const url = new URL('/events/2026-27/beijing/', 'https://' + host);
  const dom = new JSDOM(html, {
    url: url.href + '?' + new URLSearchParams(query),
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  const w = dom.window;
  t.after(() => w.close());
  const state = { now: Date.parse(initial), changed: false, rounds: 0, schedule: 0 };
  w.Date.now = () => state.now;
  w.matchMedia = (q) => ({ matches: q === '(max-width: 680px)', addEventListener() {} });
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '');
  };
  w.HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
    this.dispatchEvent(new w.Event('close'));
  };
  w.fetch = async (arg) => {
    const { pathname } = new URL(arg, url);
    if (pathname === '/data/calendar.json') return Response.json(calendar);
    if (pathname === '/data/beijing.json') {
      state.schedule++;
      const data = structuredClone(schedule);
      if (state.changed) {
        const entry = data.entries.find((r) => r.round_key === roundKey);
        entry.utc_start = '2026-12-06T02:25:00Z';
        entry.local_time = '10:25';
        entry.beijing_time = '10:25';
      }
      return Response.json(data);
    }
    if (pathname === '/api/v1/events/beijing/rounds') {
      state.rounds++;
      const data = structuredClone(competition);
      if (state.changed)
        data.items.find((item) => item.id === heat.id).participants[0].result = '99.999';
      // The open detail must refresh independently of the current table filter.
      return Response.json({ ...data, schema_version: 1, event_id: 'beijing', resource: 'rounds' });
    }
    if (pathname === '/api/forecast')
      return Response.json([
        {
          id: heat.id,
          mode: 'lineup_changed',
          people: [{ id: heat.participants[0].athlete_id, first: 0.9 }]
        },
        {
          id: replayHeat.id,
          mode: 'replay',
          people: [{ id: replayHeat.participants[0].athlete_id, first: 0.6 }]
        }
      ]);
    return new Response(null, { status: 404 });
  };
  w.eval(script);
  return { w, d: w.document, state };
}

const launcher = '#r-2026-12-06-repechage-men-1000-heats-- .competition-open';

test('mobile race-day entry shows the last date, links to its latest result, and lets the reader restore all days', async (t) => {
  const { w, d } = station(t, 'stss.fusu.uk', {}, '2026-12-12T08:00:00Z');
  await until(() => d.querySelector('.race-glance-open'));
  assert.equal(d.querySelectorAll('.days .day').length, 1);
  assert.match(d.querySelector('.fbar [aria-pressed=true]').textContent, /12月6日|12\.6|12\/6/);
  d.querySelector('.race-glance-open').click();
  await until(() => d.querySelector('.competition-dialog[open]'));
  assert.ok(new URL(w.location).searchParams.has('round'));
  d.querySelector('button[aria-label="关闭比赛详情"]').click();
  await until(() => !new URL(w.location).searchParams.has('round'));
  d.querySelector('.fb-day').click();
  assert.equal(new URL(w.location).searchParams.get('day'), 'all');
  assert.equal(d.querySelectorAll('.days .day').length, 3);
});

test('round and heat links reopen the chosen public view, show provenance, suppress changed-lineup numbers, and leave main private', async (t) => {
  for (const host of ['forecast.fusu.uk', 'stss.fusu.uk']) {
    const { w, d } = station(t, host, { round: roundKey, heat: replayHeat.id, tab: 'forecast' });
    await until(() => d.querySelector('.competition-dialog[open] .heat-jump[aria-pressed=true]'));
    const active = d.querySelector('.competition-dialog[open] .heat-jump[aria-pressed=true]');
    assert.equal(active.dataset.heat, replayHeat.id);
    assert.ok(d.querySelector('.competition-dialog[open] .competition-toolbar'));
    if (host === 'forecast.fusu.uk') {
      await until(() => d.querySelector('.analysis-lineup-changed'));
      const changed = [...d.querySelectorAll('.competition-heat')].find(
        (el) => el.dataset.heat === heat.id
      );
      assert.match(changed.textContent, /名单已调整/);
      assert.equal(changed.querySelectorAll('.analysis-chip').length, 0);
      const lanes = [...changed.querySelectorAll('.result-rank')].map((el) =>
        Number(el.textContent)
      );
      assert.deepEqual(
        lanes,
        [...lanes].sort((a, b) => a - b)
      );
      assert.match(d.querySelector('.competition-dialog').textContent, /赛后回算/);
      d.querySelector('.competition-view button').click();
      assert.equal(new URL(w.location).searchParams.get('tab'), 'results');
      assert.equal(
        changed.querySelector('.result-rank').textContent,
        String(heat.participants[0].rank)
      );
      assert.equal(d.querySelector('.analysis-lineup-changed'), null);
    } else {
      assert.equal(d.querySelector('.competition-view'), null);
      assert.equal(d.querySelector('.analysis-chip'), null);
      assert.ok(d.querySelector('#competition-title button'));
    }
    d.querySelector('button[aria-label="关闭比赛详情"]').click();
    assert.equal(new URL(w.location).searchParams.get('round'), null);
  }
});

test('Back closes the detail, Forward restores its heat and view, and scheduled refresh updates the open detail without losing state', async (t) => {
  const { w, d, state } = station(t, 'forecast.fusu.uk');
  await until(() => d.querySelector(launcher));
  d.querySelector(launcher).click();
  await until(() => d.querySelector('.competition-dialog[open] .heat-jump'));
  d.querySelectorAll('.heat-jump')[1].click();
  d.querySelector('.competition-view button:last-child').click();
  assert.equal(new URL(w.location).searchParams.get('heat'), replayHeat.id);
  w.history.back();
  await until(() => !d.querySelector('.competition-dialog'));
  w.history.forward();
  await until(() => d.querySelector('.competition-dialog[open] .show-forecast'));
  assert.equal(d.querySelector('.heat-jump[aria-pressed=true]').dataset.heat, replayHeat.id);
  const dialog = d.querySelector('.competition-dialog');
  const body = dialog.querySelector('.competition-body');
  body.scrollTop = 200;
  state.now += 61000;
  state.changed = true;
  d.dispatchEvent(new w.Event('visibilitychange'));
  await until(() => dialog.textContent.includes('99.999'));
  assert.equal(state.rounds, 2);
  assert.equal(state.schedule, 2);
  assert.equal(d.querySelector('.competition-dialog'), dialog);
  assert.equal(dialog.querySelector('.competition-body'), body);
  assert.equal(body.scrollTop, 200);
  assert.equal(body.classList.contains('show-forecast'), true);
  assert.equal(d.querySelector('.heat-jump[aria-pressed=true]').dataset.heat, replayHeat.id);
  assert.match(d.querySelector(launcher).closest('tr').textContent, /10:25/);
});
