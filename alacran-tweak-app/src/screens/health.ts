// Pil and Çökmeler: two short read-only pages under Araçlar.
import { readBattery, readCrashes, type AppCrash, type Stop } from "../api";
import { errorText } from "../apply";
import { catalogViews } from "../data";
import { h } from "../dom";
import { getLang, t } from "../i18n";
import { batteryBand, batteryLeft, stopDays, stopKind } from "../logic";
import { pageHead, withSidebar } from "./layout";
import { formatDate } from "./shared";

const row = (title: string, note: string, value: string | null = null, ...more: HTMLElement[]) =>
  h(
    "div",
    "tool",
    h("div", "tool-tx", h("b", "selectable", title), h("p", "", note), ...more),
    value === null ? null : h("span", "reading num", value),
  );

export async function renderBattery(el: HTMLElement): Promise<void> {
  const [views, b] = await Promise.all([catalogViews(), readBattery()]);
  const main = withSidebar(el, views, "tools");
  main.append(pageHead(t("battery.title"), t("battery.subtitle")));
  if (!b) {
    main.append(h("p", "", t("battery.none")));
    return;
  }
  const left = batteryLeft(b);
  const wh = (mwh: number) =>
    `${(mwh / 1000).toLocaleString(getLang() === "tr" ? "tr-TR" : "en-GB", { maximumFractionDigits: 1 })} Wh`;
  const fill = h("span", "tube-fill");
  fill.style.width = `${left}%`;
  main.append(
    h(
      "div",
      "tool-list",
      row(
        t("battery.left"),
        t("battery.detail", { full: wh(b.full), design: wh(b.design) }),
        t("common.percent", { n: left }),
        h("span", "tube", fill),
      ),
    ),
    h(
      "div",
      "answer",
      h("h3", "", t(`battery.result.${batteryBand(left)}`)),
      h("p", "", t(`battery.advice.${batteryBand(left)}`)),
    ),
  );
}

const stopRow = (s: Stop) => {
  const kind = stopKind(s.code);
  const code = `0x${s.code.toString(16).toUpperCase()}`;
  return row(
    kind === "power" ? t("crashes.power") : t("crashes.blue", { code }),
    `${formatDate(s.at)}. ${t(`crashes.kind.${kind}`)}`,
  );
};

const appRow = (a: AppCrash) =>
  row(
    a.name,
    [
      a.crashes ? t("crashes.closed", { count: a.crashes }) : "",
      a.hangs ? t("crashes.hung", { count: a.hangs }) : "",
      t("crashes.last", { date: formatDate(a.last) }),
    ]
      .filter(Boolean)
      .join(", "),
  );

/** The last 30 days at a glance; the list below names each day. */
function monthStrip(stops: Stop[]): HTMLElement {
  const days = stopDays(stops.map((s) => s.at), new Date());
  const strip = h("div", "days", ...days.map((hit) => h("i", hit ? "hit" : "")));
  strip.setAttribute("aria-hidden", "true");
  return h(
    "div",
    "month",
    strip,
    h("div", "days-ends", h("span", "", t("crashes.monthAgo")), h("span", "", t("crashes.today"))),
  );
}

export async function renderCrashes(el: HTMLElement): Promise<void> {
  const main = withSidebar(el, await catalogViews(), "tools");
  main.append(pageHead(t("crashes.title"), t("crashes.subtitle")));
  try {
    const { stops, apps } = await readCrashes();
    const section = (title: string, rows: HTMLElement[], none: string, top: HTMLElement | null = null) => [
      h("h3", "section-label", title),
      ...(top ? [top] : []),
      rows.length ? h("div", "tool-list", ...rows) : h("p", "", none),
    ];
    main.append(
      ...section(t("crashes.stops"), stops.map(stopRow), t("crashes.noStops"), stops.length ? monthStrip(stops) : null),
      ...section(t("crashes.apps"), apps.map(appRow), t("crashes.noApps")),
      ...(apps.length ? [h("p", "fine", t("crashes.advice"))] : []),
    );
  } catch (e) {
    main.append(h("p", "job-err", errorText(e)));
  }
}
