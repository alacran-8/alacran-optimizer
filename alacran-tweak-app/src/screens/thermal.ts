// Sıcaklık: live readings, and a 45 s full load that shows whether heat slows the PC.
import { readThermal, runLoadTest, type LoadResult, type LoadSample, type Thermal } from "../api";
import { errorText } from "../apply";
import { progressBar } from "../components/progress";
import { speedTrace, type Trace } from "../components/trace";
import { catalogViews, lockWhileBusy, pageJob, stopJob } from "../data";
import { button, h, ic } from "../dom";
import { t } from "../i18n";
import { dropBand, loadAdvice, tempBand } from "../logic";
import { pageHead, withSidebar } from "./layout";

const deg = (c: number | null) => (c === null ? t("thermal.unknown") : `${Math.round(c)} °C`);

const meaning = (c: number) => t(`thermal.band.${tempBand(c)}`);

/** 0 to 100 °C; the note above it names the same band in words. */
function heatBar(c: number): HTMLElement {
  const fill = h("span", `tube-fill heat-${tempBand(c)}`);
  fill.style.width = `${Math.max(0, Math.min(100, c))}%`;
  return h("span", "tube", fill);
}

function readings(r: Thermal): HTMLElement[] {
  const row = (name: string, value: string, note: string, c: number | null = null) =>
    h(
      "div",
      "tool",
      h("div", "tool-tx", h("b", "", name), h("p", "", note), c === null ? null : heatBar(c)),
      h("span", "reading num", value),
    );
  return [
    row(t("thermal.cpu"), deg(r.cpu_c), r.cpu_c === null ? t("thermal.cpuMissing") : `${meaning(r.cpu_c)} ${t("thermal.cpuNote")}`, r.cpu_c),
    ...r.gpus.map((g) => row(g.name, deg(g.celsius), meaning(g.celsius), g.celsius)),
    ...(r.cpu_speed === null
      ? []
      : [
          row(
            t("thermal.speed"),
            t("common.percent", { n: r.cpu_speed }),
            t(r.limited ? "thermal.limited" : "thermal.speedNote"),
          ),
        ]),
  ];
}

function result(r: LoadResult): HTMLElement {
  const heat =
    r.start_c !== null && r.max_c !== null
      ? t("thermal.heat", { from: Math.round(r.start_c), to: Math.round(r.max_c) })
      : "";
  return h(
    "div",
    "answer",
    h("h3", "", t(`thermal.result.${dropBand(r.drop)}`)),
    h("p", "num", `${t("thermal.drop", { drop: Math.round(r.drop) })} ${heat}`),
    h("p", "", t(`thermal.advice.${loadAdvice(r)}`)),
  );
}

export async function renderThermal(el: HTMLElement): Promise<void> {
  const main = withSidebar(el, await catalogViews(), "tools");
  const live = h("div", "tool-list", h("div", "tool", h("p", "", t("thermal.reading"))));
  const test = h("div", "job");

  const idle = (...top: HTMLElement[]) =>
    test.replaceChildren(
      ...top,
      h("p", "", t("thermal.testIntro")),
      lockWhileBusy(button("btn btn-primary", t("thermal.testStart"), () => void run())),
    );

  const run = async () => {
    const barHost = h("div", "bar-host");
    const bar = progressBar(barHost, t("thermal.testing"));
    const now = h("p", "num", t("thermal.testing"));
    let trace: Trace | null = null;
    test.replaceChildren(
      now,
      barHost,
      button("btn btn-ghost", [ic("stop"), t("scan.stop")], () => void stopJob()),
    );
    try {
      const res = await pageJob<LoadSample, LoadResult>(test, runLoadTest, (s) => {
        bar.set((s.second / s.total) * 100);
        if (!trace) {
          trace = speedTrace(s.total);
          test.append(trace.el); // below the stop button, which must stay in view
        }
        trace.add(s.second, s.work);
        now.textContent =
          t("thermal.sample", { speed: Math.round(s.speed) }) +
          (s.cpu_c === null ? "" : `, ${deg(s.cpu_c)}`);
      });
      idle(...(res ? [result(res)] : []), ...(res && trace ? [(trace as Trace).el] : []));
    } catch (e) {
      idle(h("p", "job-err", errorText(e)));
    }
  };

  idle();
  main.append(
    pageHead(t("thermal.title"), t("thermal.subtitle")),
    live,
    h("h3", "section-label", t("thermal.testTitle")),
    test,
  );

  // One reading after the other, only while the page is open and visible.
  const poll = async () => {
    if (!live.isConnected) return;
    if (!document.hidden) {
      try {
        live.replaceChildren(...readings(await readThermal()));
      } catch (e) {
        console.warn("[thermal] read failed", e);
      }
    }
    window.setTimeout(() => void poll(), 2000);
  };
  window.setTimeout(() => void poll(), 0); // the first reading can take seconds; the page is attached by then
}
