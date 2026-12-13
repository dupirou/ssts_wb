// Selection is made before looking at labels. A tie straddling the cutoff
// consumes exactly the remaining slots in expectation, independent of row order.
export function slotShares(probabilities, k) {
  if (!Number.isInteger(k) || k < 0 || probabilities.some(p => !Number.isFinite(p) || p < 0 || p > 1 + 1e-12)) {
    throw new Error('Invalid slot count or forecast probability');
  }
  if (!k || k >= probabilities.length) return probabilities.map(() => Number(k > 0));
  const cutoff = probabilities.slice().sort((a, b) => b - a)[k - 1];
  // Lap and subset sums can differ in their last bits under permutation.
  const tied = p => Math.abs(p - cutoff) <= 1e-12;
  const remaining = k - probabilities.filter(p => !tied(p) && p > cutoff).length;
  const share = remaining / probabilities.filter(tied).length;
  return probabilities.map(p => tied(p) ? share : Number(p > cutoff));
}

export function scoreHeat(people, k) {
  const picks = slotShares(people.map(p => p.p), k);
  const rows = people.map((p, i) => ({ ...p, pick: picks[i] }));
  const hits = rows.reduce((a, p) => a + p.pick * Number(p.y), 0);
  return { rows, k, hits };
}

export function summarize(heats) {
  const out = { heats: heats.length, hits: 0, slots: 0, actual: 0, starts: 0, brier: 0, logLoss: 0 };
  for (const { rows, k, hits } of heats) {
    out.hits += hits;
    out.slots += k;
    for (const { y, p } of rows) {
      out.actual += Number(y);
      out.starts++;
      out.brier += (p - Number(y)) ** 2;
      out.logLoss -= Math.log(Math.max(1e-12, y ? p : 1 - p));
    }
  }
  out.accuracy = out.slots ? out.hits / out.slots : null;
  out.brier = out.starts ? out.brier / out.starts : null;
  out.logLoss = out.starts ? out.logLoss / out.starts : null;
  return out;
}

export function skaterMetrics(rows) {
  let hits = 0, actual = 0, picked = 0, expected = 0, brier = 0;
  const falsePickReasons = { timed: 0, advanced: 0, penalty: 0, dnf: 0, dns: 0, other: 0 };
  for (const { pick, p, y, q, adv, status } of rows) {
    if (!y && pick) {
      const reason = q ? 'timed' : adv ? 'advanced' : status === 'DNF' ? 'dnf' :
        status === 'DNS' ? 'dns' : status ? 'penalty' : 'other';
      falsePickReasons[reason] += pick;
    }
    picked += pick;
    expected += p;
    actual += Number(y);
    hits += pick * Number(y);
    brier += (p - Number(y)) ** 2;
  }
  return {
    starts: rows.length, actual, picked, hits, missed: actual - hits, falsePicks: picked - hits, falsePickReasons,
    precision: picked ? hits / picked : null, recall: actual ? hits / actual : null,
    expected, bias: rows.length ? (expected - actual) / rows.length : null,
    brier: rows.length ? brier / rows.length : null,
  };
}
