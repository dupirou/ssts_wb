import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.mjs';
import {readFile} from 'node:fs/promises';

const entry = {id:'ath-a', athlete_id:'ath-a', name:'Sample A', country:'CHN', gender:'women'};
const dataset = items => ({status:items.length ? 'available' : 'not_published', update_status:'ok',
  checked_at:new Date().toISOString(), updated_at:'2026-10-20T00:00:00Z', source_urls:[], items});
const heat = (id, evidence, people) => ({id, evidence, gender:'women', distance_m:500,
  round_key:'2026-10-23/qualifying/women/500/preliminaries/-', participants:people});
const person = (country, penalty = null) => ({athlete_id:country, name:country, country, rank:1, penalty});
const snapshot = {entries:dataset([entry]), rankings:dataset([]), rounds:dataset([
  heat('1','official_results',[person('CHN',{code:'PEN', infringement_code:null}), person('HKG')]),
  heat('2','official_start_list',[person('CHN')]),
])};
function envFor(obj = snapshot, archived = false) {
  return {ASSETS:{async fetch(request) {
    const path = new URL(typeof request === 'string' ? request : request.url || request).pathname;
    if (path.endsWith('/index.json')) return Response.json({schema_version:1, events:[{id:'vancouver', archived}]});
    for (const kind of ['entries','rounds','rankings']) {
      if (path === `/data/competitions/vancouver/${kind}.json`) return Response.json(obj[kind]);
    }
    return new Response('site asset', {status:path === '/' ? 200 : 404});
  }}};
}
const request = (path, env = envFor(), method = 'GET') => worker.fetch(new Request('https://example.test' + path, {method}), env);

test('entries, country filter, empty rankings and unknown events', async () => {
  const result = await request('/api/v1/events/vancouver/entries?country=CHN');
  assert.equal(result.status,200);
  assert.equal((await result.json()).total,1);
  assert.equal((await (await request('/api/v1/events/vancouver/entries?country=HKG')).json()).total,0);
  assert.equal((await (await request('/api/v1/events/vancouver/rankings')).json()).status,'not_published');
  assert.equal((await request('/api/v1/events/unknown/entries')).status,404);
  assert.equal((await request('/api/v1/unknown')).status,404);
});
test('round filter selects matching heats and retains opponents', async () => {
  const result = await (await request('/api/v1/events/vancouver/rounds?country=HKG')).json();
  assert.equal(result.total,1);
  assert.equal(result.items[0].participants.length,2);
});
test('AIN2 is a valid ISU code for filtering races and results', async () => {
  const obj = structuredClone(snapshot);
  obj.rounds.items[0].participants.push(person('AIN2'));
  const rounds = await (await request('/api/v1/events/vancouver/rounds?country=AIN2',envFor(obj))).json();
  assert.equal(rounds.total,1);
  assert.equal(rounds.items[0].participants.length,3);
  const results = await (await request('/api/v1/events/vancouver/results?country=AIN2',envFor(obj))).json();
  assert.equal(results.total,1);
  assert.equal(results.items[0].country,'AIN2');
  assert.equal((await request('/api/v1/events/vancouver/results?country=CN2',envFor(obj))).status,400);
});
test('results exclude start lists; penalties exclude nonpenalized opponents', async () => {
  const result = await (await request('/api/v1/events/vancouver/results')).json();
  assert.equal(result.total,2);
  assert.equal(new Set(result.items.map(i=>i.id)).size,2);
  const penalties = await (await request('/api/v1/events/vancouver/penalties?country=CHN')).json();
  assert.equal(penalties.total,1);
  assert.equal(penalties.items[0].penalty.code,'PEN');
  assert.equal(penalties.items[0].penalty.infringement_code,null);
});
test('fresh start lists do not pretend results have been published', async () => {
  const obj = structuredClone(snapshot);
  obj.rounds.items = [snapshot.rounds.items[1]];
  assert.equal((await (await request('/api/v1/events/vancouver/results',envFor(obj))).json()).status,'not_published');
});
test('malformed/duplicate/unknown filters and write methods rejected', async () => {
  for (const query of ['country=cn','country=CHN&country=CAN','unknown=1','gender=unknown','distance_m=42']) {
    assert.equal((await request('/api/v1/events/vancouver/entries?'+query)).status,400);
  }
  assert.equal((await request('/api/v1/events/vancouver/entries',envFor(),'POST')).status,405);
  assert.equal((await request('/api/v1/events/vancouver/entries',envFor(),'HEAD')).status,200);
  assert.equal(await (await request('/api/v1/events/vancouver/entries',envFor(),'HEAD')).text(),'');
  assert.equal(await (await request('/')).text(),'site asset');
});
test('upstream failure serves previous snapshot with stale flag', async () => {
  const obj = structuredClone(snapshot); obj.entries.update_status='error';
  const result = await (await request('/api/v1/events/vancouver/entries',envFor(obj))).json();
  assert.equal(result.stale,true);
  assert.equal(result.total,1);
  const broken = {ASSETS:{fetch:async()=>new Response('missing',{status:404})}};
  assert.equal((await request('/api/v1/events',broken)).status,503);
});
test('a verified archived event is not stale by age and uses its own check date', async () => {
  const obj = structuredClone(snapshot);
  obj.rounds.checked_at = '2026-10-31T00:00:00Z';
  const env = envFor(obj, true);
  let reads = 0;
  env.SYNC_HEALTH_KV = {get:async () => {reads++;return {checked_at:new Date().toISOString()};}};
  const result = await (await request('/api/v1/events/vancouver/rounds',env)).json();
  assert.equal(result.archived,true);
  assert.equal(result.checked_at,obj.rounds.checked_at);
  assert.equal(result.stale,false);
  assert.equal(result.freshness_degraded,false);
  assert.equal(reads,0);
});
test('built real snapshot and unconfigured event empty states are served', async () => {
  const realEnv = {ASSETS:{async fetch(request) {
    const pathname = new URL(request).pathname;
    try {return new Response(await readFile(new URL('../dist'+pathname,import.meta.url)));}
    catch {return new Response('not found',{status:404});}
  }}};
  const result = await (await request('/api/v1/events/vancouver/entries?country=CHN',realEnv)).json();
  const source = JSON.parse(await readFile(new URL('../data/competitions/vancouver.json',import.meta.url),'utf8'));
  assert.equal(result.total,source.entries.items.filter(p=>p.country==='CHN').length);
  assert.equal(result.status,'available');
  // Whichever stations ISU has not published yet: a named station would fail the day its data arrives.
  const index=await (await request('/api/v1/events',realEnv)).json();
  for (const event of index.events.filter(e=>e.rounds==='not_published')) {
    assert.equal((await (await request(`/api/v1/events/${event.id}/rounds`,realEnv)).json()).status,'not_published');
  }
});

test('race-window cron: 10-min syncs around sessions, hourly between them, none outside windows', async () => {
  const {inRaceWindow, syncDecision} = await import('../src/worker.mjs');
  const stations = [{id:'vancouver', date_start:'2026-10-23', date_end:'2026-10-25'}, {id:'seoul', date_start:'2026-11-20', date_end:'2026-11-22'}];
  assert.equal(inRaceWindow(stations, Date.parse('2026-10-20T12:00:00Z')).length, 0);
  assert.equal(inRaceWindow(stations, Date.parse('2026-10-21T00:00:00Z'))[0].id, 'vancouver');
  assert.equal(inRaceWindow(stations, Date.parse('2026-10-28T00:00:00Z')).length, 0);

  const schedule = JSON.parse(await readFile(new URL('../dist/data/vancouver.json', import.meta.url), 'utf-8'));
  const assets = {fetch:async req => {
    const path = new URL(req.url).pathname;
    if (path === '/data/calendar.json') return Response.json({stations});
    if (path === '/data/vancouver.json') return Response.json(schedule);
    return new Response('missing', {status:404});
  }};
  const decide = time => syncDecision({ASSETS:assets}, Date.parse(time));
  // Day 1 runs from its first to its last round start (taken from the data: race-day corrections move them).
  const day1 = schedule.entries.filter(e => e.local_date === '2026-10-23').map(e => Date.parse(e.utc_start));
  const at = ms => new Date(ms).toISOString();
  assert.equal(await decide(at(Math.min(...day1) - 110 * 60_000)), 'session');   // 1h50 before first round
  assert.equal(await decide(at(Math.max(...day1) + 118 * 60_000)), 'session');   // 1h58 after last round
  assert.equal(await decide('2026-10-23T12:00:00Z'), 'hourly');
  assert.equal(await decide('2026-10-23T12:10:00Z'), 'skip');
  assert.equal(await decide('2026-10-21T09:00:00Z'), 'hourly');    // pre-event day, no sessions
  assert.equal(await decide('2026-11-19T00:10:00Z'), 'skip');       // Seoul window, no detailed schedule yet
  assert.equal(await decide('2026-11-19T01:00:00Z'), 'hourly');
  assert.equal(await decide('2026-11-05T00:00:00Z'), 'outside_window');

  // Count Vancouver-window dispatches per UTC day to keep ISU load visible in tests.
  let total = 0;
  for (let t = Date.parse('2026-10-21T00:00:00Z'); t < Date.parse('2026-10-28T00:00:00Z'); t += 600_000) {
    if (['session', 'hourly'].includes(await decide(new Date(t).toISOString()))) total++;
  }
  assert.ok(total < 400, 'dispatches in the Vancouver window: ' + total);

  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { calls.push({url, init}); return new Response(null, {status:204}); };
  const run = async (token, time) => {
    const pending = [];
    await worker.scheduled({scheduledTime:Date.parse(time)},
      {GITHUB_DISPATCH_TOKEN:token, SYNC_REPO:'dupirou/ssts_wb', SYNC_WORKFLOW:'sync.yml', ASSETS:assets},
      {waitUntil:p => pending.push(p)});
    await Promise.all(pending);
  };
  try {
    await run('t0k', '2026-10-24T18:00:00Z');
    await run('t0k', '2026-10-24T18:10:00Z');
    await run('t0k', '2026-10-24T13:10:00Z');
    await run('t0k', '2026-11-10T18:00:00Z');
    await run(undefined, '2026-10-24T18:00:00Z');
  } finally { globalThis.fetch = realFetch; }
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://api.github.com/repos/dupirou/ssts_wb/actions/workflows/sync.yml/dispatches');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer t0k');
  assert.deepEqual(JSON.parse(calls[0].init.body), {ref:'main', inputs:{sync_decision:'session'}});
  assert.deepEqual(JSON.parse(calls[1].init.body), {ref:'main', inputs:{sync_decision:'session', slow_sources:'skip'}});
});


test('calendar failure falls back to hourly dispatch and invalid start times are ignored', async () => {
  const {syncDecision, inRacingSession} = await import('../src/worker.mjs');
  const missing = {ASSETS:{fetch:async () => new Response('missing', {status:503})}};
  assert.equal(await syncDecision(missing,Date.parse('2026-10-24T16:00:00Z')),'hourly');
  assert.equal(await syncDecision(missing,Date.parse('2026-10-24T16:10:00Z')),'skip');
  const rows = [
    {local_date:'2026-10-24',utc_start:'invalid'},
    {local_date:'2026-10-24',utc_start:'2026-10-24T16:00:00Z'},
  ];
  assert.equal(inRacingSession(rows,Date.parse('2026-10-24T16:30:00Z')),true);
  assert.equal(inRacingSession(rows,Date.parse('2026-10-24T22:00:00Z')),false);
});

test('403 dispatch is rejected by waitUntil so the failure remains observable', async () => {
  const previous = globalThis.fetch;
  const assets = {fetch:async request => {
    const path = new URL(request.url).pathname;
    if (path === '/data/calendar.json') return Response.json({stations:[{id:'vancouver',date_start:'2026-10-23',date_end:'2026-10-25'}]});
    return new Response('not found',{status:404});
  }};
  const pending = [];
  globalThis.fetch = async () => new Response('permission denied',{status:403});
  try {
    await worker.scheduled({scheduledTime:Date.parse('2026-10-24T18:00:00Z')},
      {GITHUB_DISPATCH_TOKEN:'dummy',SYNC_REPO:'dupirou/ssts_wb',SYNC_WORKFLOW:'sync.yml',ASSETS:assets},
      {waitUntil:promise => pending.push(promise)});
    await assert.rejects(Promise.all(pending),/GitHub dispatch failed: 403/);
  } finally {globalThis.fetch = previous;}
});


test('heartbeat requires a shared secret and rejects other methods', async () => {
  const secret = 'test-secret-with-at-least-32-characters';
  const writes=[];
  const env={HEARTBEAT_SECRET:secret,SYNC_HEALTH_KV:{put:async (...args)=>writes.push(args)}};
  const call = (method,token) => worker.fetch(new Request('https://example.test/internal/heartbeat',
    {method,headers:token?{Authorization:'Bearer '+token}:{}}),env);
  assert.equal((await call('POST','wrong')).status,401);
  assert.equal((await call('GET',secret)).status,405);
  assert.equal(writes.length,0);
  const result=await call('POST',secret);
  assert.equal(result.status,200);
  assert.equal(result.headers.get('Cache-Control'),'no-store');
  assert.equal(writes.length,1);
  assert.equal(writes[0][0],'sync:last_success');
  assert.ok(Number.isFinite(Date.parse(JSON.parse(writes[0][1]).checked_at)));
});

test('freshness uses current heartbeat, expires at 30 minutes in session, and falls back on KV failure', async () => {
  const now=Date.parse('2026-10-24T18:00:00Z');
  const sample=structuredClone(snapshot);
  sample.entries.checked_at=new Date(now-48*3600_000).toISOString();
  const mkEnv = (age, fail=false) => ({
    ...envFor(sample),
    SYNC_HEALTH_KV:{get:async()=>{
      if(fail)throw Error('KV outage');
      return {checked_at:new Date(now-age).toISOString()};
    }},
  });
  const original=globalThis.Date;
  const station={id:'vancouver',date_start:'2026-10-23',date_end:'2026-10-25'};
  const session=new Date('2026-10-24T18:00:00Z').getTime();
  const assets = age => ({...mkEnv(age), ASSETS:{fetch:async request => {
    const path=new URL(typeof request === 'string' ? request : request.url || request).pathname;
    if(path==='/data/calendar.json')return Response.json({stations:[station]});
    if(path==='/data/vancouver.json')return Response.json({entries:[{local_date:'2026-10-24',utc_start:'2026-10-24T18:00:00Z'}]});
    return mkEnv(age).ASSETS.fetch(request);
  }}});
  // Override the clock only inside this serial test to exercise the session threshold.
  class Clock extends original {constructor(...args){super(...(args.length?args:[session]));}static now(){return session;}}
  globalThis.Date=Clock;
  try {
    const fresh=await (await request('/api/v1/events/vancouver/entries',assets(20*60_000))).json();
    assert.equal(fresh.freshness_source,'heartbeat');
    assert.equal(fresh.freshness_degraded,false);
    assert.equal(fresh.stale,false);
    const expired=await (await request('/api/v1/events/vancouver/entries',assets(31*60_000))).json();
    assert.equal(expired.stale,true);
    const fallback=await (await request('/api/v1/events/vancouver/entries',mkEnv(0,true))).json();
    assert.equal(fallback.freshness_source,'snapshot');
    assert.equal(fallback.freshness_degraded,true);
    assert.equal(fallback.stale,true);
  } finally {globalThis.Date=original;}
});


test('unsupported resource filters reject instead of pretending to return zero matches', async () => {
  const combinations=[
    ['entries','round_key=x'],['rankings','round_key=x'],['results','ranking_type=world'],
    ['penalties','ranking_type=event'],['entries','distance_m=500'],
  ];
  for(const [resource,query] of combinations){
    const response=await request('/api/v1/events/vancouver/'+resource+'?'+query);
    assert.equal(response.status,400);
    assert.equal((await response.json()).error,'invalid_filter');
  }
  assert.equal((await request('/api/v1/events/worlds-2027')).status,404);
});

test('missing assets return 503, malformed runtime snapshot returns 500 with no private details', async () => {
  const bad=structuredClone(snapshot);
  delete bad.entries.items;
  const broken=await request('/api/v1/events/vancouver/entries',envFor(bad));
  assert.equal(broken.status,500);
  assert.deepEqual(await broken.json(),{error:'internal_error'});
  const missing=envFor();
  missing.ASSETS.fetch=async()=>new Response('missing',{status:404});
  assert.equal((await request('/api/v1/events/vancouver/entries',missing)).status,503);
});
