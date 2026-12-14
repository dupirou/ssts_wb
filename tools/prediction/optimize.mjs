/** A small, deterministic L-BFGS solver for the two offline convex fits. */
function dot(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

function addScaled(a, b, scale) {
  for (let i = 0; i < a.length; i++) a[i] += scale * b[i];
}

// The caller adds the gradient of the unpenalized objective to g.
// The Gaussian prior is centered at zero, or at the offset supplied by
// the model constructor when fitting residuals around a simpler model.
export function minimize(size, loss, ridge, { maxSteps = 100, tolerance = 1e-9 } = {}) {
  function evaluate(x) {
    const g = Float64Array.from(x, v => v * ridge);
    const value = loss(x, g) + 0.5 * ridge * dot(x, x);
    return { x, g, value };
  }
  let current = evaluate(new Float64Array(size));
  const memory = [];
  for (let step = 0; step < maxSteps; step++) {
    const d = current.g.slice();
    for (let i = memory.length - 1; i >= 0; i--) {
      const v = memory[i];
      v.alpha = dot(v.s, d) / v.sy;
      addScaled(d, v.y, -v.alpha);
    }
    const last = memory.at(-1);
    const scale = last ? last.sy / dot(last.y, last.y) : 1 / Math.max(1, ridge);
    for (let i = 0; i < size; i++) d[i] *= scale;
    for (const v of memory) addScaled(d, v.s, v.alpha - dot(v.y, d) / v.sy);
    const slope = dot(d, current.g);
    if (slope < tolerance) break;

    let next;
    for (let rate = 1; rate > 1e-12; rate *= 0.5) {
      const x = current.x.slice();
      addScaled(x, d, -rate);
      next = evaluate(x);
      if (next.value <= current.value - 1e-4 * rate * slope) break;
      next = null;
    }
    if (!next) throw new Error('Training step failed to reduce loss');
    const s = next.x.slice(), y = next.g.slice();
    addScaled(s, current.x, -1);
    addScaled(y, current.g, -1);
    const sy = dot(s, y);
    if (sy > 1e-12) memory.push({ s, y, sy });
    if (memory.length > 12) memory.shift();
    const change = current.value - next.value;
    current = next;
    if (change <= tolerance * Math.max(1, current.value)) break;
  }
  if (!Number.isFinite(current.value)) throw new Error('Non-finite fit');
  return current.x;
}
