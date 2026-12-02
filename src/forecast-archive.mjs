// Earlier archives store the groups directly and only identify reconstructed forecasts.
export function archivedRound(entry) {
  if (!Array.isArray(entry)) return entry;
  const mode = entry.length && entry.every(group => group.replay) ? 'replay' : 'unknown';
  return { mode, generatedAt: null, lineupSource: null, groups: entry };
}
