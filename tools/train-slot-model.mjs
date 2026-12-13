import { writeFile } from 'node:fs/promises';
import { train } from './prediction/train.mjs';
import { medalTerms, slotTerms, termName } from '../src/prediction/slot-features.mjs';

const until = process.argv[2] || '2026-12-06';
if (!/^\d{4}-\d\d-\d\d$/.test(until) || until < '2026-03-15' || until >= '2027-07-01') {
  throw new Error('Expected final training date, e.g. node tools/train-slot-model.mjs 2026-12-06');
}
const model = await train({ until, onEvent(event, prior, history, samples) {
  console.log('Before', event.id, samples.length, 'senior heats');
} });
model.features = { slot: slotTerms.map(termName), medal: medalTerms.map(termName) };
// Keep each skater's state on its own line. Incremental checkpoints then
// produce reviewable diffs without changing any numeric values.
function format(value, indent = '') {
  const compact = JSON.stringify(value);
  if (compact.length <= 360) return compact;
  const next = indent + '  ';
  const wrap = (start, items, end) => start + '\n' + next + items.join(',\n' + next) + '\n' + indent + end;
  if (!Array.isArray(value)) {
    return wrap('{', Object.entries(value).map(([k, v]) => JSON.stringify(k) + ': ' + format(v, next)), '}');
  }
  if (value.length && typeof value[0] === 'object') return wrap('[', value.map(x => format(x, next)), ']');
  const parts = [];
  for (let i = 0; i < value.length; i += 12) parts.push(JSON.stringify(value.slice(i, i + 12)).slice(1, -1));
  return wrap('[', parts, ']');
}
const source = '// Generated offline by tools/train-slot-model.mjs. Select by through date before scoring.\n' +
  'export default ' + format(model) + ';\n';
await writeFile(new URL('../src/prediction/slot-parameters.mjs', import.meta.url), source);
console.log('Saved', model.checkpoints.map(c => c.through).join(' '), source.length, 'bytes');
