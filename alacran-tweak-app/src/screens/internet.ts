// İnternet testi: latency, jitter, packet loss and DNS speed. Starts only on a click.
import { runNetTest, type NetReport, type PingStats } from "../api";
import { errorText } from "../apply";
import { progressBar } from "../components/progress";
import { toast } from "../components/toast";
import { catalogViews, lockWhileBusy, pageJob, stopJob } from "../data";
import { button, h, ic } from "../dom";
import { t } from "../i18n";
import { dnsAdvice, netVerdict } from "../logic";
import { pageHead, withSidebar } from "./layout";
import { openWindows } from "./shared";

let last: NetReport | null = null;

const ms = (v: number | null) => (v === null ? t("internet.noAnswer") : t("internet.ms", { n: Math.round(v) }));

function copy(text: string): void {
  navigator.clipboard.writeText(text).then(
    () => toast(t("internet.copied", { address: text })),
    (e) => toast(errorText(e), "err"),
  );
}

function report(r: NetReport): HTMLElement[] {
  const verdict = netVerdict(r);
  const { note, server: best } = dnsAdvice(r.dns);
  const stats = (name: string, s: PingStats) =>
    h(
      "tr",
      "",
      h("th", "", name),
      h("td", "", ms(s.ms)),
      h("td", "", s.jitter === null ? "" : ms(s.jitter)),
      h("td", "", t("common.percent", { n: Math.round(s.loss) })),
    );
  const wifi = r.connection?.wifi ?? false;
  const slowest = Math.max(1, ...r.dns.map((d) => d.ms ?? 0));
  const speedBar = (v: number) => {
    const fill = h("span", "tube-fill");
    fill.style.width = `${(v / slowest) * 100}%`;
    return h("span", "tube", fill);
  };
  return [
    h(
      "div",
      "answer",
      h("h3", "", t(`internet.verdict.${verdict}`)),
      h("p", "", t(verdict === "router" && !wifi ? "internet.advice.routerCable" : `internet.advice.${verdict}`)),
    ),
    h(
      "table",
      "compare net",
      h(
        "thead",
        "",
        h(
          "tr",
          "",
          h("td"),
          ...["latency", "jitter", "loss"].map((k) => h("th", "", t(`internet.${k}`))),
        ),
      ),
      h(
        "tbody",
        "num",
        stats(t("internet.line"), r.internet),
        // A router that ignores ping would read as 100% loss.
        r.router && r.router.ms !== null
          ? stats(t(wifi ? "internet.routerWifi" : "internet.routerCable"), r.router)
          : null,
      ),
    ),
    h("h3", "section-label", t("internet.dnsHeading")),
    h("p", "fine", t("internet.dnsWhat")),
    h(
      "div",
      "tool-list",
      ...[...r.dns]
        .sort((a, b) => (a.ms ?? Infinity) - (b.ms ?? Infinity))
        .map((d) =>
          h(
            "div",
            "tool",
            h(
              "div",
              "tool-tx",
              h(
                "div",
                "tool-head",
                h("b", "", d.name || t("internet.yourServer")),
                d.current ? h("span", "tag ok", t("internet.current")) : null,
              ),
              h("p", "num selectable", d.address),
              d.ms === null ? null : speedBar(d.ms),
            ),
            h("span", "reading num", ms(d.ms)),
          ),
        ),
    ),
    best
      ? h(
          "div",
          "job",
          h("p", "", t(`internet.${note}`, { name: best.name, address: best.address })),
          h(
            "div",
            "job-act",
            button("btn btn-primary", [ic("copy"), t("internet.copy")], () => copy(best.address)),
            button("btn btn-ghost", [ic("external"), t("internet.settings")], () =>
              openWindows("network"),
            ),
          ),
        )
      : h("p", "fine", t(`internet.${note}`)),
  ];
}

export async function renderInternet(el: HTMLElement): Promise<void> {
  const main = withSidebar(el, await catalogViews(), "tools");
  const body = h("div", "job-page");

  const show = (error: string | null = null) =>
    body.replaceChildren(
      ...(error ? [h("p", "job-err", error)] : last ? report(last) : []),
      h(
        "div",
        "job",
        lockWhileBusy(
          button(last ? "btn btn-ghost" : "btn btn-primary btn-lg", t(last ? "internet.again" : "internet.start"), () =>
            void run(),
          ),
        ),
        h("p", "fine", t("internet.servers")),
      ),
    );

  const run = async () => {
    const barHost = h("div", "bar-host");
    const bar = progressBar(barHost, t("internet.testing"));
    body.replaceChildren(
      h(
        "div",
        "job",
        h("p", "", t("internet.testing")),
        barHost,
        button("btn btn-ghost", [ic("stop"), t("scan.stop")], () => void stopJob()),
      ),
    );
    try {
      last = (await pageJob<number, NetReport>(body, runNetTest, bar.set)) ?? last;
      show();
    } catch (e) {
      show(errorText(e));
    }
  };

  show();
  main.append(pageHead(t("internet.title"), t("internet.subtitle")), body);
}
