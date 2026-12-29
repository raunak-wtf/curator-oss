/** Fit a single changing RGB channel only for flat fields. Reject short, noisy
 * and ambiguous traces. This estimates a waveform, never the original shader. */
export function estimatePulse(trace: Record<string, unknown>[]) {
  if (trace.length < 7) return;
  const times = trace.map(t => Number(t.pageMs));
  if (times.some((t, i) => !Number.isFinite(t) || t < 0 || t > 600000 || (i && t <= times[i - 1]))) return;
  const duration = times.at(-1)! - times[0];
  if (duration < 1000 || trace.some(t => !/^#[\da-f]{6}$/i.test(String(t.center)))) return;
  const channels = [1, 3, 5].map(start => trace.map(t => Number.parseInt(String(t.center).slice(start, start + 2), 16)));
  const ranges = channels.map(series => Math.max(...series) - Math.min(...series));
  const index = ranges.findIndex(range => range >= 50);
  if (index < 0 || ranges.some((range, i) => i !== index && range > 2)) return;
  const values = channels[index];
  const mean = (a: number[]) => a.reduce((sum, v) => sum + v, 0) / a.length;
  const centered = (a: number[]) => {
    const avg = mean(a);
    return a.map(v => v - avg);
  };
  const dot = (a: number[], b: number[]) => a.reduce((sum, v, i) => sum + v * b[i], 0);
  const y = centered(values);
  let best;
  const minPeriod = Math.max(500, 2 * Math.max(...times.slice(1).map((t, i) => t - times[i])));
  for (let period = Math.ceil(minPeriod / 10) * 10; period <= Math.min(10000, duration * 2); period += 10) {
    const angles = times.map(t => 2 * Math.PI * t / period);
    const sin = angles.map(Math.sin), cos = angles.map(Math.cos);
    const a = centered(sin), b = centered(cos);
    const aa = dot(a, a), bb = dot(b, b), ab = dot(a, b);
    const determinant = aa * bb - ab * ab;
    if (determinant < 0.001) continue;
    const u = (dot(y, a) * bb - dot(y, b) * ab) / determinant;
    const v = (dot(y, b) * aa - dot(y, a) * ab) / determinant;
    const offset = mean(values) - u * mean(sin) - v * mean(cos);
    const amplitude = Math.hypot(u, v);
    if (offset - amplitude < -4 || offset + amplitude > 259) continue;
    const residual = y.map((value, i) => value - u * a[i] - v * b[i]);
    const error = Math.sqrt(mean(residual.map(x => x * x)));
    if (error <= 4 && (!best || error < best.error)) best = { error, period, amplitude, offset };
  }
  if (best) return { channel: "RGB"[index], periodMs: best.period, amplitude: Math.round(best.amplitude),
    midpoint: Math.round(best.offset), rmsError: Number(best.error.toFixed(2)) };
}
