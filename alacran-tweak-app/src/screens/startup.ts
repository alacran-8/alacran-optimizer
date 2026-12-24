// Açılış programları: what starts with Windows, one switch per program.
import { listStartup, setStartup, type StartupItem } from "../api";
import { errorText } from "../apply";
import { toast } from "../components/toast";
import { toggle } from "../components/toggle";
import { catalogViews, isBusy, isDryRunMode, markScanStale, setBusy } from "../data";
import { button, h, ic } from "../dom";
import { t } from "../i18n";
import { pageHead, withSidebar } from "./layout";
import { openWindows } from "./shared";

export async function renderStartup(el: HTMLElement): Promise<void> {
  const [views, items] = await Promise.all([catalogViews(), listStartup()]);
  // What starts comes first; the order stays put while switches change.
  items.sort((a, b) => Number(b.enabled) - Number(a.enabled));
  const main = withSidebar(el, views, "tools");
  const count = h("p", "count-line num");
  const paintCount = () => {
    count.textContent = t("startup.count", {
      on: items.filter((i) => i.enabled).length,
      total: items.length,
    });
  };

  const row = (item: StartupItem): HTMLElement => {
    const sw = h("div", item.locked ? "locked" : "");
    sw.setAttribute("aria-label", item.label);
    if (item.locked) {
      sw.classList.add("tg");
      sw.classList.toggle("off", !item.enabled);
      sw.setAttribute("role", "switch");
      sw.setAttribute("aria-checked", String(item.enabled));
      sw.setAttribute("aria-disabled", "true");
    } else {
      const control = toggle(sw, item.enabled, (on) => void change(on));
      const change = async (on: boolean) => {
        if (isBusy()) {
          control.set(!on);
          return;
        }
        setBusy(true);
        try {
          const rep = await setStartup(item.id, on);
          if (rep.failed.length) throw new Error(rep.failed[0][1]);
          item.enabled = on;
          paintCount();
          markScanStale();
          toast(t(on ? "startup.turnedOn" : "startup.turnedOff", { name: item.label }));
        } catch (e) {
          control.set(!on);
          toast(errorText(e), "err");
        } finally {
          setBusy(false);
        }
      };
    }
    const command = h("p", "path selectable", item.publisher ?? item.command.replace(/"/g, ""));
    command.title = item.command;
    return h(
      "div",
      "tool",
      h(
        "div",
        "tool-tx",
        h("b", "", item.label),
        item.locked ? h("p", "", t("startup.locked")) : command,
      ),
      sw,
    );
  };

  paintCount();
  main.append(
    pageHead(
      t("startup.title"),
      t("startup.subtitle"),
      button("btn btn-ghost btn-sm", [ic("external"), t("startup.windowsList")], () =>
        openWindows("startup_apps"),
      ),
    ),
    ...(items.length
      ? [count, h("div", "tool-list", ...items.map(row))]
      : [h("p", "count-line", t("startup.empty"))]),
    h("p", "fine", t("startup.note")),
    ...(isDryRunMode() ? [h("p", "fine", t("common.dryNote"))] : []),
  );
}
