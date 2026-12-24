// Liquid glass: refracts what is behind an element near its rounded edge.
// An SVG displacement map is built per element size and shared between
// elements of the same size.

const BAND = 20; // px of bent light along the edge
const SCALE = 64; // px of displacement at the very edge
const SVG = "http://www.w3.org/2000/svg";

/**
 * Displacement at pixel (x, y) of a w*h rounded rectangle, each axis in -1..1.
 * The flat middle does not move; the edge band pulls light in from the inside.
 */
export function lensOffset(
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): [number, number] {
  const px = x - w / 2;
  const py = y - h / 2;
  const qx = Math.abs(px) - (w / 2 - r);
  const qy = Math.abs(py) - (h / 2 - r);
  const corner = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const depth = r - corner - Math.min(Math.max(qx, qy), 0);
  if (depth >= BAND) return [0, 0];
  const pull = (1 - Math.max(0, depth) / BAND) ** 2;
  let nx: number;
  let ny: number;
  if (corner > 0) {
    nx = Math.max(qx, 0) / corner;
    ny = Math.max(qy, 0) / corner;
  } else {
    nx = qx > qy ? 1 : 0;
    ny = 1 - nx;
  }
  return [-Math.sign(px) * nx * pull, -Math.sign(py) * ny * pull];
}

function mapUrl(w: number, h: number, r: number): string {
  const c = document.createElement("canvas");
  c.width = Math.ceil(w / 2);
  c.height = Math.ceil(h / 2);
  const ctx = c.getContext("2d")!;
  const img = ctx.createImageData(c.width, c.height);
  for (let y = 0; y < c.height; y++) {
    for (let x = 0; x < c.width; x++) {
      const [dx, dy] = lensOffset(x * 2 + 1, y * 2 + 1, w, h, r);
      const i = (y * c.width + x) * 4;
      img.data[i] = 128 + dx * 127;
      img.data[i + 1] = 128 + dy * 127;
      img.data[i + 2] = 128;
      img.data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return c.toDataURL();
}

const filters = new Map<string, { node: SVGElement; users: number }>();
let defs: SVGElement | null = null;

function acquire(w: number, h: number, r: number): string {
  const id = `lens-${w}-${h}-${r}`;
  const hit = filters.get(id);
  if (hit) {
    hit.users++;
    return id;
  }
  if (!defs) {
    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("class", "glass-defs");
    svg.setAttribute("aria-hidden", "true");
    defs = svg;
    document.body.append(svg);
  }
  const make = (tag: string, attrs: Record<string, string | number>) => {
    const e = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
    return e;
  };
  const box = { x: 0, y: 0, width: w, height: h };
  const node = make("filter", {
    id,
    ...box,
    filterUnits: "userSpaceOnUse",
    "color-interpolation-filters": "sRGB",
  });
  node.append(
    make("feImage", { ...box, href: mapUrl(w, h, r), preserveAspectRatio: "none", result: "map" }),
    make("feDisplacementMap", {
      in: "SourceGraphic",
      in2: "map",
      scale: SCALE * 2,
      xChannelSelector: "R",
      yChannelSelector: "G",
    }),
  );
  defs.append(node);
  filters.set(id, { node, users: 1 });
  return id;
}

function release(id: string): void {
  const f = filters.get(id);
  if (f && --f.users <= 0) {
    f.node.remove();
    filters.delete(id);
  }
}

/** Turns `el` into a glass panel. Cleans up when it leaves the page. */
export function glass<T extends HTMLElement>(el: T): T {
  el.classList.add("glass");
  if (typeof ResizeObserver === "undefined") return el;
  if (window.matchMedia("(prefers-reduced-transparency: reduce)").matches) return el;
  let current = "";
  let timer = 0;
  const fit = () => {
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    if (!w || !h) return;
    const r = Math.min(parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0, w / 2, h / 2);
    const next = acquire(w, h, Math.round(r));
    if (current) release(current);
    current = next;
    el.style.backdropFilter = `blur(3px) url(#${next}) saturate(1.35)`;
  };
  const ro = new ResizeObserver(() => {
    window.clearTimeout(timer);
    if (!el.isConnected) {
      ro.disconnect();
      if (current) release(current);
      current = "";
    } else if (!current) {
      fit();
    } else {
      timer = window.setTimeout(fit, 80);
    }
  });
  ro.observe(el);
  return el;
}
