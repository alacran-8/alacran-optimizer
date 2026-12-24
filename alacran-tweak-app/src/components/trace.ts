// Processor speed second by second during the load test.
import { h } from "../dom";
import { t } from "../i18n";
import { relativeSpeed } from "../logic";

const SVG = "http://www.w3.org/2000/svg";

export interface Trace {
  el: HTMLElement;
  add(second: number, work: number): void;
}

/** Redraws once per sample and never animates: the test must not measure its own chart. */
export function speedTrace(total: number): Trace {
  const seconds: number[] = [];
  const work: number[] = [];
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 100 100");
  svg.setAttribute("preserveAspectRatio", "none");
  const line = document.createElementNS(SVG, "polyline");
  svg.append(line);
  const grid = [100, 50, 0].map((v) => {
    const mark = h("span", "hist-grid num", h("i", "", t("common.percent", { n: v })));
    mark.style.top = `${100 - v}%`;
    return mark;
  });
  const plot = h("div", "hist-plot trace-plot", ...grid, svg);
  // The sentence beside it says the same in words.
  plot.setAttribute("aria-hidden", "true");
  const el = h(
    "div",
    "hist trace",
    h("b", "", t("thermal.traceTitle")),
    plot,
    h(
      "div",
      "hist-ends num",
      h("span", "", t("thermal.seconds", { n: 0 })),
      h("span", "", t("thermal.seconds", { n: total })),
    ),
  );
  return {
    el,
    add(second, done) {
      seconds.push(second);
      work.push(done);
      const points = relativeSpeed(work).map((y, i) => `${(seconds[i] / total) * 100},${100 - y}`);
      line.setAttribute("points", points.join(" "));
    },
  };
}
