// The four colour themes. CSS colours are in app.css under [data-theme];
// the numbers here are for the two painted pictures: backdrop and water.
export const THEMES = ["lava", "ice", "violet", "black"] as const;
export type Theme = (typeof THEMES)[number];

interface Paint {
  /** Same colour as --base. */
  base: number[];
  /** Backdrop ramp, cold to hot. */
  heat: number[][];
  /** [surface, near the top, bottom, light]; null keeps the score colours. */
  water: number[] | null;
  /** Light the tank's metal and glass mirror: [floor, sides]. */
  room: number[];
}

const PAINT: Record<Theme, Paint> = {
  lava: {
    base: [13, 8, 7],
    heat: [[11, 6, 6], [74, 12, 11], [178, 38, 20], [246, 128, 38], [255, 224, 150]],
    water: null,
    room: [0.75, 0.24, 0.08, 1, 0.6, 0.35],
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
    heat: [[8, 8, 9], [26, 26, 28], [66, 66, 70], [138, 138, 144], [235, 235, 238]],
    water: [0.95, 0.96, 1, 0.42, 0.44, 0.48, 0.1, 0.1, 0.12, 0.85, 0.87, 0.92],
    room: [0.3, 0.3, 0.32, 0.7, 0.7, 0.74],
  },
};

const KEY = "theme";
const listeners = new Set<() => void>();
let theme: Theme = "lava";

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
  theme = THEMES.find((x) => x === saved) ?? "lava";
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
