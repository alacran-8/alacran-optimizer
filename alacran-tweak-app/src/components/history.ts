// Both scores over the past scans, one step per scan.
import { h } from "../dom";
import { t } from "../i18n";
import { scoreLine, type ScanHistoryEntry } from "../logic";

const SVG = "http://www.w3.org/2000/svg";
const SERIES = ["health", "power"] as const;

/** `history` is newest first, with at least two scans. */
export function scoreHistory(
  history: readonly ScanHistoryEntry[],
  formatDate: (iso: string) => string,
): HTMLElement {
  const scans = [...history].reverse();
  const last = scans.length - 1;
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 100 100");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");
  const cursor = h("span", "hist-cursor");
  const plot = h("div", "hist-plot", ...[100, 50, 0].map((v) => {
    const line = h("span", "hist-grid num", h("i", "", String(v)));
    line.style.top = `${100 - v}%`;
    return line;
  }), svg, cursor);

  const dot = (key: string, x: number, y: number) => {
    const el = h("span", `hist-dot ${key}`);
    el.style.left = `${x}%`;
    el.style.top = `${y}%`;
    return el;
  };
  for (const key of SERIES) {
    for (const part of scoreLine(scans.map((s) => s[key]))) {
      // A scan between two unmeasured ones has no line to sit on.
      if (part.length === 1) plot.append(dot(key, part[0].x, part[0].y));
      const line = document.createElementNS(SVG, "polyline");
      line.setAttribute("class", key);
      line.setAttribute("points", part.map((p) => `${p.x},${p.y}`).join(" "));
      svg.append(line);
    }
  }

  const read = h("p", "hist-read");
  let marks: HTMLElement[] = [];
  let at = last;
  const choose = (i: number) => {
    at = Math.max(0, Math.min(last, i));
    const scan = scans[at];
    const x = (at / last) * 100;
    const words = SERIES.map((key) => [t(`scan.${key}Label`), String(scan[key] ?? t("scan.unmeasured"))]);
    cursor.style.left = `${x}%`;
    marks.forEach((m) => m.remove());
    marks = SERIES.flatMap((key) => (scan[key] === null ? [] : [dot(key, x, 100 - scan[key])]));
    plot.append(...marks);
    read.replaceChildren(
      ...SERIES.map((key, n) =>
        h("span", "", h("i", `hist-key ${key}`), words[n][0], " ", h("b", "num", words[n][1])),
      ),
      h("span", "num", formatDate(scan.at)),
    );
    plot.setAttribute("aria-valuenow", String(at + 1));
    plot.setAttribute("aria-valuetext", `${formatDate(scan.at)}. ${words.map((w) => w.join(" ")).join(", ")}`);
  };

  // A slider: arrow keys walk through the scans and a screen reader says each one.
  plot.tabIndex = 0;
  plot.setAttribute("role", "slider");
  plot.setAttribute("aria-label", t("scan.historyHeading"));
  plot.setAttribute("aria-valuemin", "1");
  plot.setAttribute("aria-valuemax", String(scans.length));
  plot.addEventListener("keydown", (e) => {
    const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: last }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    choose(to);
  });
  plot.addEventListener("pointermove", (e) => {
    const box = plot.getBoundingClientRect();
    choose(Math.round(((e.clientX - box.left) / box.width) * last));
  });
  plot.addEventListener("pointerleave", () => choose(last));
  choose(last);

  return h(
    "section",
    "result-section",
    h("h3", "section-label", t("scan.historyHeading")),
    h("div", "hist", read, plot, h("div", "hist-ends num", h("span", "", formatDate(scans[0].at)), h("span", "", formatDate(scans[last].at)))),
  );
}
