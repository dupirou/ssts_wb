import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createWorker } from '../src/worker.mjs';

test('finished races retain their forecast on the independent site', async () => {
  const round = '2026-11-29/main/men/1000/final/-';
  const archive = JSON.parse(await readFile(
    new URL('../data/forecast-archive/2026-11-29.json', import.meta.url),
    'utf8',
  ));
  const worker = createWorker({ archive });
  const env = { ASSETS: { fetch: () => assert.fail('Archived forecasts should use the saved snapshot') } };
  const query = '/api/forecast?' + new URLSearchParams({ round });
  const response = await worker.fetch(new Request('https://forecast.fusu.uk' + query), env);
  assert.equal(response.status, 200);
  const groups = await response.json();
  assert.deepEqual(groups, archive[round]);
  assert.ok(groups.every(group => group.replay && group.people.every(person => Number.isFinite(person.first))));
  assert.ok(groups.some(group => group.people.some(person => person.medals?.length === 3)));
  assert.equal((await worker.fetch(new Request('https://stss.fusu.uk' + query), env)).status, 404);
});

test('new pre-race records serve the same public group array as legacy records', async () => {
  const round = '2026-12-04/main/men/500/heats/-';
  const groups = [{ id: 'heat', people: [{ id: 'skater', first: 0.75 }] }];
  const archive = { [round]: { mode: 'pre_race', lineupSource: 'official_start_list',
    generatedAt: '2026-12-04T00:10:00Z', groups } };
  const worker = createWorker({ archive });
  const response = await worker.fetch(new Request('https://forecast.fusu.uk/api/forecast?' +
    new URLSearchParams({ round })), {});
  assert.deepEqual(await response.json(), groups);
});
