// The five colour themes. CSS colours are in app.css under [data-theme];
// the numbers here are for the two painted pictures: backdrop and water.
export const THEMES = ["gold", "black", "lava", "ice", "violet"] as const;
export type Theme = (typeof THEMES)[number];

interface Paint {
  /** Same colour as --base. */
  base: number[];
  /** Backdrop ramp, cold to hot; null paints the website's gold silk. */
  heat: number[][] | null;
  /** [surface, near the top, bottom, light]; null keeps the score colours. */
  water: number[] | null;
  /** Light the tank's metal and glass mirror: [floor, sides]. */
  room: number[];
}

const PAINT: Record<Theme, Paint> = {
  gold: {
    base: [13, 11, 12],
    heat: null,
    water: null,
    room: [0.5, 0.36, 0.1, 1, 0.84, 0.52],
  },
  lava: {
    base: [13, 8, 7],
    heat: [[11, 5, 6], [74, 6, 10], [176, 14, 20], [234, 38, 36], [255, 132, 112]],
    water: null,
    room: [0.72, 0.06, 0.06, 1, 0.4, 0.35],
  },
  ice: {
    base: [7, 11, 15],
    heat: [[5, 9, 14], [10, 40, 70], [22, 104, 160], [88, 190, 232], [222, 246, 255]],
    water: [0.72, 0.96, 1, 0.1, 0.5, 0.78, 0.01, 0.12, 0.26, 0.45, 0.9, 1],
    room: [0.08, 0.34, 0.72, 0.4, 0.75, 1],
  },
  violet: {
    base: [11, 8, 15],
    heat: [[9, 6, 14], [44, 18, 74], [104, 48, 170], [176, 120, 240], [238, 222, 255]],
    water: [0.9, 0.82, 1, 0.42, 0.2, 0.78, 0.12, 0.03, 0.28, 0.78, 0.55, 1],
    room: [0.34, 0.12, 0.7, 0.72, 0.5, 1],
  },
  black: {
    base: [10, 10, 11],
    // Flat on purpose: no pattern behind the plain black theme.
    heat: Array(5).fill([10, 10, 11]),
    water: null,
    room: [0.3, 0.3, 0.32, 0.7, 0.7, 0.74],
  },
};

// Not "theme": older versions saved lava there, and this way everyone starts once in gold.
const KEY = "theme2";
const listeners = new Set<() => void>();
let theme: Theme = "gold";

export const getTheme = (): Theme => theme;
export const themePaint = (): Paint => PAINT[theme];

export function onThemeChange(cb: () => void): void {
  listeners.add(cb);
}

/** Before the first paint, so the window never opens in another colour. */
export function initTheme(): void {
  let saved: string | null = null;
  try {
    saved = localStorage.getItem(KEY);
  } catch {
    // Blocked storage: the default theme.
  }
  theme = THEMES.find((x) => x === saved) ?? "gold";
  document.documentElement.dataset.theme = theme;
}

export function setTheme(next: Theme): void {
  if (next === theme) return;
  theme = next;
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem(KEY, next);
  } catch {
    // The choice lasts until the program closes.
  }
  listeners.forEach((cb) => cb());
}
