import sharp from 'sharp';

const selector = 'canvas,lottie-player,dotlottie-player,dotlottie-wc,spline-viewer';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Measure the composited image. This works for WebGL even with preserveDrawingBuffer off.
function palette(buffer, width) {
  const colors = new Map();
  for (let i = 0; i < buffer.length; i += 3) {
    const rgb = buffer.readUIntBE(i, 3);
    if (!colors.has(rgb)) {
      if (colors.size >= 1024) return null; // Photographic or textured surface
      colors.set(rgb, { rgb: '#' + rgb.toString(16).padStart(6, '0'), count: 0, x: width, y: Infinity, right: 0, bottom: 0 });
    }
    const c = colors.get(rgb), x = i / 3 % width, y = Math.floor(i / 3 / width);
    c.count++;
    c.x = Math.min(c.x, x);
    c.y = Math.min(c.y, y);
    c.right = Math.max(c.right, x + 1);
    c.bottom = Math.max(c.bottom, y + 1);
  }
  return [...colors.values()].sort((a, b) => b.count - a.count).slice(0, 3);
}

function measure(previous, frame) {
  let changed = 0, x = 0, y = 0;
  for (let i = 0; i < frame.length; i += 3) {
    const delta = Math.max(...[0, 1, 2].map(c => Math.abs(frame[i + c] - previous[i + c])));
    if (delta < 18) continue;
    changed++;
    x += (i / 3) % 96;
    y += Math.floor(i / 288);
  }
  return {
    changedPct: Math.round(1000 * changed / (96 * 64)) / 10,
    ...(changed ? { xPct: Math.round(100 * x / changed / 96), yPct: Math.round(100 * y / changed / 64) } : {}),
  };
}

export async function surfaceMotion(page, saveSheet) {
  const candidates = await page.evaluate(query => Array.from(document.querySelectorAll(query)).map((el, index) => {
    const { width, height, top } = el.getBoundingClientRect();
    return { index, width, height, top: Math.round(top + scrollY), tag: el.localName };
  }).filter(el => el.width >= 48 && el.height >= 48).sort((a, b) => b.width*b.height - a.width*a.height), selector);
  const result = { total: candidates.length, samples: [], unavailable: Math.max(0, candidates.length - 2) };
  if (!candidates.length) return result;
  const frames = [];
  for (const candidate of candidates.slice(0, 2)) {
    try {
      const clip = await page.evaluate(({ query, index }) => {
        const el = document.querySelectorAll(query)[index];
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        const box = el.getBoundingClientRect();
        const x = Math.max(0, Math.ceil(box.left)), y = Math.max(0, Math.ceil(box.top));
        const width = Math.floor(Math.min(innerWidth, box.right)) - x;
        const height = Math.floor(Math.min(innerHeight, box.bottom)) - y;
        if (width < 48 || height < 48 || getComputedStyle(el).visibility === 'hidden') return null;
        const visible = [0.25, 0.75].every(t => {
          const hit = document.elementFromPoint(x + width*t, y + height/2);
          return hit === el || el.contains(hit);
        });
        return { x, y, width, height, visible };
      }, { query: selector, index: candidate.index });
      if (!clip) { result.unavailable++; continue; }
      const { visible, ...rect } = clip;
      if (!visible) result.unavailable++;
      const trace = [];
      let previous, colors;
      const start = Date.now();
      for (const [phase, delay, pointer] of [['start', 100], ['idle', 250], ['idle', 250],
        ['left', 120, .25], ['hold', 320], ['right', 90, .75], ['coast', 180], ['settle', 400]]) {
        if (pointer && visible) await page.mouse.move(rect.x + rect.width * pointer, rect.y + rect.height/2, { steps: 4 });
        await sleep(delay);
        const buffer = await page.screenshot({ clip: rect, timeout: 2000, caret: 'hide' });
        const ms = Date.now() - start;
        const pageMs = await page.evaluate(() => Math.round(performance.now()));
        if (!previous) colors = palette(await sharp(buffer).removeAlpha().toColourspace('srgb').raw().toBuffer(), rect.width);
        const pixel = await sharp(buffer).resize(96, 64, { fit: 'fill' }).removeAlpha().toColourspace('srgb').raw().toBuffer();
        const state = !visible ? 'idle' : phase;
        if (previous) trace.push({ phase: state, ms, pageMs, center: '#' + pixel.subarray(9360, 9363).toString('hex'), ...measure(previous, pixel) });
        previous = pixel;
        frames.push({ label: '#' + (candidate.index+1) + ' ' + state + ' ' + ms + 'ms',
          buffer: await sharp(buffer).resize(300, 220, { fit: 'inside' }).png().toBuffer() });
      }
      result.samples.push({ tag: candidate.tag, top: candidate.top, width: rect.width, height: rect.height, pointer: visible, colors, trace });
    } catch { result.unavailable++; }
  }
  await page.mouse.move(1, 1);
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await saveSheet('surface-motion', frames, { columns: 4, cellWidth: 300 });
  return result;
}
