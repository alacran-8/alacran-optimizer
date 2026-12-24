// Flat horizontal progress bar (no circular progress ring).
import { t } from "../i18n";

export interface ProgressBar {
  el: HTMLElement;
  set(pct: number): void;
  /** Creep towards `to` (92%) while the backend works without step events. */
  creep(to?: number): void;
  /** Jump to 100% and resolve shortly after the transition finishes. */
  finish(): Promise<void>;
  /** Stop creeping (error / declined paths that never reach finish). */
  stop(): void;
}

export function progressBar(parent: HTMLElement, label = ""): ProgressBar {
  const el = document.createElement("div");
  el.className = "progress-wrap";

  const track = document.createElement("div");
  track.className = "progress";
  track.setAttribute("role", "progressbar");
  track.setAttribute("aria-valuemin", "0");
  track.setAttribute("aria-valuemax", "100");
  if (label) track.setAttribute("aria-label", label);

  const bar = document.createElement("div");
  bar.className = "progress-bar";
  track.append(bar);

  const pctEl = document.createElement("span");
  pctEl.className = "progress-pct num";
  pctEl.textContent = t("common.percent", { n: 0 });

  el.append(track, pctEl);
  parent.appendChild(el);

  let value = 0;
  let timer = 0;

  const set = (pct: number) => {
    value = Math.max(0, Math.min(100, pct));
    bar.style.width = `${value}%`;
    const rounded = Math.round(value);
    pctEl.textContent = t("common.percent", { n: rounded });
    track.setAttribute("aria-valuenow", String(rounded));
  };

  return {
    el,
    set,
    creep(to = 92) {
      window.clearInterval(timer);
      timer = window.setInterval(() => set(value + (to - value) * 0.08), 140);
    },
    finish() {
      window.clearInterval(timer);
      set(100);
      return new Promise((r) => window.setTimeout(r, 200));
    },
    stop() {
      window.clearInterval(timer);
    },
  };
}
