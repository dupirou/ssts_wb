// Compare the serving code on identical, masked, chronological start lists.
// Run from the repository root. Never writes to the forecast archive.
import { parseArgs } from 'node:util';
import { requiredAsset } from './forecast-data.mjs';
import { auditDraws } from './prediction/draws.mjs';
import { replay } from './prediction/replay.mjs';
import { comparison } from './prediction/report.mjs';
import { train } from './prediction/train.mjs';
import { checkpointBefore } from '../src/prediction/slot-context.mjs';
import parameters from '../src/prediction/slot-parameters.mjs';

const { values } = parseArgs({ options: {
  until: { type: 'string', default: '2026-12-06' },
  'audit-draws': { type: 'boolean' },
  'keep-dns': { type: 'boolean' }, 'no-supplement': { type: 'boolean' },
  json: { type: 'boolean' }, details: { type: 'boolean' },
} });
const options = { until: values.until, keepDNS: !!values['keep-dns'] };
const supplement = !values['no-supplement'];
const state = await requiredAsset('/data/prediction_state.json');
const { stations } = await requiredAsset('/data/calendar.json');
if (!/^\d{4}-\d\d-\d\d$/.test(options.until)) throw new Error('Invalid --until date');
// The ablation also retrains later checkpoints without the supplemental splits.
const slotModel = supplement ? parameters : await train({ until: options.until, supplement });
const baseline = await replay({ ...options, context: { variant: 'v2' } });
const candidate = await replay({ ...options, context: { supplement, slotModel } });
if (!candidate.length) throw new Error('No scored heats');
const through = {};
for (const s of stations) {
  if (!candidate.some(h => h.station === s.id)) continue;
  const c = checkpointBefore(s.date_start, slotModel);
  if (!c || c.through >= s.date_start || slotModel.baseThrough !== state.through_timestamp_utc.slice(0, 10)) {
    throw new Error('Missing valid checkpoint for ' + s.id);
  }
  through[s.id] = c.through;
}
const scores = { options: { ...options, supplement }, through, ...comparison(baseline, candidate, state) };
if (values['audit-draws']) {
  scores.draws = await auditDraws({ ...options, details: values.details, baseline, current: candidate,
    candidate: { supplement, slotModel }, state });
}
if (values.details) scores.heats = { baseline, candidate };

if (values.json || values.details) {
  console.log(JSON.stringify(scores, null, 2));
} else {
  const show = s => s.slots ? s.hits + '/' + s.slots + ' (' + (100 * s.accuracy).toFixed(2) + '%)' : '—';
  // Use the same K throughout the station, development and China tables.
  // --audit-draws prioritizes the plan recorded before the draw was raced.
  const primary = scores.draws?.lastKnownRule ?? scores;
  const rows = [];
  const row = (scope, old, next) => {
    if (!next.all.slots) return;
    rows.push({ scope, directV2: show(old.direct), direct: show(next.direct), podiumV2: show(old.podium),
      podium: show(next.podium), combinedV2: show(old.all), combined: show(next.all) });
  };
  console.log(scores.draws ? 'Last known pre-race K with schedule fallback' : 'Stored schedule K');
  for (const scope of [...Object.keys(through), 'development', 'evaluation', 'overall']) {
    row(scope, ...[primary.v2, primary.current].map(v => v[scope] ?? v.stations[scope]));
  }
  if (scores.draws) {
    row('storedSchedule', scores.v2.overall, scores.current.overall);
    const { v2, current } = scores.draws.verified;
    row('verifiedDraws', v2.overall, current.overall);
    row('verifiedEvaluation', v2.evaluation, current.evaluation);
  }
  console.table(rows);
  const china = [];
  for (const scope of ['overall', 'evaluation']) {
    for (const [model, data] of [['V2', primary.v2], ['current', primary.current]]) {
      const direct = data[scope].china.direct;
      for (const [sample, c] of [['all',direct], ['newToDistance',direct.newToDistance], ['returning',direct.returning]]) {
        if (c.starts) china.push({ scope, model, sample, startsCHN: c.starts, actual: c.actual,
          picked: c.picked, hits: c.hits, missed: c.missed, falsePicks: c.falsePicks, brier: c.brier.toFixed(4) });
      }
    }
  }
  console.table(china);
}
