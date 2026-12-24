// Home notice: settings this program turned on that something, usually a
// Windows update, turned off again. Checked when Home opens, never in the background.
import { checkDrift, type Selection, type SystemInfo, type TweakView } from "../api";
import { runApply } from "../apply";
import { openSheet } from "../components/sheet";
import { lockWhileBusy } from "../data";
import { button, h } from "../dom";
import { t, tx } from "../i18n";
import { go } from "../router";

const BUILD_KEY = "windows-build";
const KEPT_KEY = "drift-kept";

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Asked again next time.
  }
}

/** Windows version when the settings were last known to be fine. */
const versionOf = (info: SystemInfo) => `${info.build}.${info.revision}`;

export function driftNotice(views: TweakView[], info: SystemInfo): HTMLElement {
  const host = h("div", "");
  host.hidden = true;
  void checkDrift().then(
    (all) => paint(host, all, views, info),
    (e) => console.error("[drift] check failed", e),
  );
  return host;
}

function paint(host: HTMLElement, all: Selection[], views: TweakView[], info: SystemInfo): void {
  const before = read(BUILD_KEY);
  const now = versionOf(info);
  // "Leave it" holds for a setting until it is on again.
  const kept = (read(KEPT_KEY) ?? "").split(",").filter((id) => all.some((s) => s.tweak_id === id));
  write(KEPT_KEY, kept.join(","));
  const drifted = all.filter((s) => !kept.includes(s.tweak_id));
  const names = drifted.flatMap((s) => {
    const v = views.find((x) => x.id === s.tweak_id);
    return v ? [tx(v.title)] : [];
  });
  if (!names.length) {
    write(BUILD_KEY, now);
    return;
  }
  const close = () => {
    host.hidden = true;
    write(BUILD_KEY, now);
  };
  const shown = names.slice(0, 3).join(", ");
  host.className = "drift";
  host.title = names.join(", ");
  host.setAttribute("role", "status");
  host.replaceChildren(
    h(
      "div",
      "drift-tx",
      h("b", "", t(before !== null && before !== now ? "drift.updated" : "drift.changed")),
      h("p", "", names.length > 3 ? t("drift.more", { names: shown, count: names.length - 3 }) : shown),
    ),
    h(
      "div",
      "drift-act",
      button("link", t("drift.keep"), () => {
        write(KEPT_KEY, [...kept, ...drifted.map((s) => s.tweak_id)].join(","));
        close();
      }),
      lockWhileBusy(
        button("btn btn-primary btn-sm", t("drift.apply"), async () => {
          const sheet = openSheet();
          const rep = await runApply(sheet, drifted);
          await sheet.closed;
          if (rep) void go("home");
        }),
      ),
    ),
  );
  host.hidden = false;
}
