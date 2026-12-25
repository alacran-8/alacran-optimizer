// Molten backdrop behind the glass. Painted once and again after a resize;
// there is no render loop, so it costs nothing while the app is idle.

import { onThemeChange, themePaint } from "../theme";

function hash(x: number, y: number): number {
  let n = Math.imul(x, 374761393) + Math.imul(y, 668265263);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function noise(x: number, y: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const u = fx * fx * (3 - 2 * fx);
  const v = fy * fy * (3 - 2 * fy);
  const top = hash(ix, iy) * (1 - u) + hash(ix + 1, iy) * u;
  const bottom = hash(ix, iy + 1) * (1 - u) + hash(ix + 1, iy + 1) * u;
  return top * (1 - v) + bottom * v;
}

// Height of the melt: long diagonal folds, bent by broad noise.
function fold(x: number, y: number): number {
  const a = noise(x * 1.3 + 3, y * 1.3 + 6);
  const b = noise(x * 2.1 + 8, y * 2.1 + 9);
  const p = (x * 0.55 + y) * 11 + a * 7 + b * 1.6;
  return Math.sin(p) + 0.22 * Math.sin(p * 2.3 + b * 3);
}

/** The website's gold silk (assets/bg.js there), standing still, as light to add. */
function silk(x: number, y: number, w: number, h: number, out: number[]): void {
  const size = Math.max(h, w * 0.6) / 2.3;
  const u = (x - w / 2) / size;
  const v = (y - h / 2) / size;
  let px = 0.86 * u - 0.5 * v + 3.1;
  let py = 0.5 * u + 0.86 * v + 1.7;
  for (let i = 1; i < 5; i++) {
    px += (0.62 / i) * Math.sin(i * 1.25 * py + 0.96 + i * 1.7);
    py += (0.56 / i) * Math.cos(i * 1.1 * px - 0.78 + i * 2.6);
  }
  const turn = (px * 2.3 + py * 1.5) / (Math.PI * 2);
  const at = turn - Math.floor(turn);
  const ease = (k: number) => k * k * (3 - 2 * k);
  // One face of the fold brightens softly, the other ends in shadow.
  const lit = (ease(Math.min(1, at / 0.76)) * ease(Math.min(1, (1 - at) / 0.18))) ** 1.7;
  const glint = Math.exp(-(((at - 0.79) * 34) ** 2)) * 0.24;
  const far = 255 * (0.25 + 0.75 * (0.5 + 0.5 * Math.sin(py * 1.3 - px * 0.5 + 1)));
  const body = lit * 0.46;
  out[0] = ((0.5 + 0.5 * lit) * body + glint) * far;
  out[1] = ((0.3 + 0.48 * lit) * body + 0.88 * glint) * far;
  out[2] = ((0.04 + 0.22 * lit) * body + 0.5 * glint) * far;
}

/** Width of the glass edge around the window, in CSS px (--rim in app.css). */
const RIM = 9;
const CORNER = 22;

/** The window has square corners and no glass edge while it fills the screen. */
const fillsScreen = () =>
  window.outerWidth >= screen.availWidth && window.outerHeight >= screen.availHeight;

function paint(canvas: HTMLCanvasElement): void {
  const { base, heat: ramp } = themePaint();
  // Half resolution: the flow is soft and the upscale is invisible.
  const w = Math.max(2, Math.round(window.innerWidth / 2));
  const h = Math.max(2, Math.round(window.innerHeight / 2));
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const row = w + 1;
  const field = new Float32Array(row * (h + 1));
  for (let y = 0; y <= h; y++) {
    for (let x = 0; x <= w; x++) field[y * row + x] = fold(x / 330, y / 330);
  }
  const framed = !fillsScreen();
  document.documentElement.classList.toggle("framed", framed);
  const ww = w * 2;
  const wh = h * 2;
  const span = ww * 0.4226 + wh * 0.9063;
  const img = ctx.createImageData(w, h);
  const px = img.data;
  const gold = [0, 0, 0];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const cx = x * 2 + 1;
      const cy = y * 2 + 1;
      const qx = Math.abs(cx - ww / 2) - (ww / 2 - CORNER);
      const qy = Math.abs(cy - wh / 2) - (wh / 2 - CORNER);
      const depth = CORNER - Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) - Math.min(Math.max(qx, qy), 0);
      const rim = framed && depth < RIM;
      let j = y * row + x;
      if (rim) {
        // The bent edge shows the melt from further inside, squeezed together.
        const pull = 14 + 46 * (1 - Math.max(0, depth) / RIM) ** 2;
        const sx = x + Math.round(Math.sign(ww / 2 - cx) * (qx > -CORNER ? pull : 0));
        const sy = y + Math.round(Math.sign(wh / 2 - cy) * (qy > -CORNER ? pull : 0));
        j = Math.max(0, Math.min(h - 1, sy)) * row + Math.max(0, Math.min(w - 1, sx));
      }
      const i = (y * w + x) * 4;
      // Full heat behind the menu and hero, calm behind the lists.
      const along = ((cx - ww / 2) * 0.4226 + (cy - wh / 2) * 0.9063) / span + 0.5;
      const calm = rim ? 1 : 1 - 0.74 * Math.max(0, Math.min(1, (along - 0.34) / 0.44));
      px[i + 3] = 255;
      if (!ramp) {
        // The menu's small text sits on the brightest fold.
        const menu = 0.45 + 0.55 * Math.max(0, Math.min(1, (cx - 190) / 90));
        silk((j % row) * 2, Math.floor(j / row) * 2, ww, wh, gold);
        for (let c = 0; c < 3; c++) px[i + c] = base[c] + gold[c] * calm * (rim ? 1.3 : menu);
        continue;
      }
      const gx = (field[j] - field[j + 1]) * 20;
      const gy = (field[j] - field[j + row]) * 20;
      // Lit from the upper left, like the highlights on the panels and orbs.
      const lit = Math.max(0, (gx * -0.5 + gy * -0.66 + 0.56) / Math.hypot(gx, gy, 1));
      const gloss = lit ** 40 * Math.min(1, Math.hypot(gx, gy) * 1.2);
      // Hottest behind the menu glass, calmer where text sits straight on it.
      const live = 0.62 + 0.5 * Math.max(0, 1 - (x / w) * 3.6);
      const heat = Math.min(3.999, (lit ** 2.4 * 1.25 + gloss * 2.3) * (rim ? 1.25 : live) + (rim ? 0.35 : 0));
      const k = Math.floor(heat);
      const f = heat - k;
      for (let c = 0; c < 3; c++) {
        px[i + c] = base[c] + (ramp[k][c] * (1 - f) + ramp[k + 1][c] * f - base[c]) * calm;
      }
    }
  }
  ctx.putImageData(img, 0, 0);
}

export function mountBackdrop(): void {
  const canvas = document.createElement("canvas");
  canvas.className = "backdrop";
  canvas.setAttribute("aria-hidden", "true");
  // Darkens the melt behind text; see .calm in app.css.
  const veil = document.createElement("div");
  veil.className = "veil";
  veil.setAttribute("aria-hidden", "true");
  document.body.prepend(canvas, veil);
  const rim = document.createElement("div");
  rim.className = "window-rim";
  rim.setAttribute("aria-hidden", "true");
  document.body.append(rim);
  paint(canvas);
  onThemeChange(() => paint(canvas));
  let timer = 0;
  window.addEventListener("resize", () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => paint(canvas), 120);
  });
}
