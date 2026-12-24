// Araçlar: one row per ToolId; OneDrive uninstall needs a confirm.
import { listDrives, listStartup, readBattery, readCrashes, runTool, type ToolId } from "../api";
import { errorText } from "../apply";
import { modal } from "../components/modal";
import { toast } from "../components/toast";
import { catalogViews, lockWhileBusy, systemInfo } from "../data";
import { button, h, ic } from "../dom";
import { getLang, t } from "../i18n";
import { batteryLeft, formatSize } from "../logic";
import * as router from "../router";
import { pageHead, withSidebar } from "./layout";

/** Pages of this app, shown above the Windows tools. */
const PAGES = [
  ["startup", "performance"],
  ["disk", "storage"],
  ["internet", "globe"],
  ["thermal", "thermo"],
  ["battery", "power"],
  ["crashes", "warn"],
] as const;

/** What a page would show, in a word or two. Filled in after the list is on screen. */
const NOW: Partial<Record<(typeof PAGES)[number][0], () => Promise<string>>> = {
  startup: async () => {
    const items = await listStartup();
    return t("tools.now.startup", { on: items.filter((i) => i.enabled).length, total: items.length });
  },
  disk: async () => {
    // The first drive is nearly always the Windows one.
    const [d] = await listDrives();
    return d ? t("tools.now.disk", { letter: d.letter, free: formatSize(d.free, getLang()) }) : "";
  },
  battery: async () => {
    const b = await readBattery();
    return b ? t("common.percent", { n: batteryLeft(b) }) : "";
  },
  crashes: async () => {
    const { stops, apps } = await readCrashes();
    const count = stops.length + apps.reduce((n, a) => n + a.crashes + a.hangs, 0);
    return t(count ? "tools.now.crashes" : "tools.now.noCrashes", { count });
  },
};

/** The whole row opens the page. */
function pageRow([route, iconName]: (typeof PAGES)[number]): HTMLElement {
  const now = h("span", "tool-now num");
  NOW[route]?.().then(
    (text) => (now.textContent = text),
    (e) => console.warn(`[tools] ${route}`, e),
  );
  return button(
    "tool",
    [
      h("span", "tool-ic", ic(iconName)),
      h("span", "tool-tx", h("b", "", t(`${route}.title`)), h("span", "tool-sub", t(`${route}.short`))),
      now,
      ic("chevron"),
    ],
    () => void router.go(route),
  );
}

/** [id, icon, opens a console window] — every ToolId, in display order. */
const TOOLS: [ToolId, string, boolean][] = [
  ["sfc", "privacy", true],
  ["dism", "services", true],
  ["dns_flush", "network", false],
  ["winsock_reset", "network", true],
  ["perf_counters", "performance", true],
  ["defrag_gui", "storage", false],
  ["perf_options_gui", "visual", false],
  ["mouse_cpl", "input", false],
  ["keyboard_cpl", "keyboard", false],
  ["system_restore_gui", "restore", false],
  ["one_drive_uninstall", "warn", false],
];

async function run(id: ToolId): Promise<void> {
  const name = t(`tools.${id}.name`);
  if (id === "one_drive_uninstall") {
    const ok = await modal.confirm({
      title: name,
      body: t("tools.oneDriveConfirm"),
      confirmText: t("tools.run"),
      danger: true,
    });
    if (!ok) return;
  }
  try {
    await runTool(id);
    toast(t("tools.started", { name }));
  } catch (e) {
    toast(errorText(e), "err");
  }
}

export async function renderTools(el: HTMLElement): Promise<void> {
  const [views, info] = await Promise.all([catalogViews(), systemInfo()]);
  const main = withSidebar(el, views, "tools");
  const list = h("div", "tool-list");
  TOOLS.forEach(([id, iconName, console]) => {
    const caution = id === "one_drive_uninstall";
    const row = h(
      "div",
      caution ? "tool caution" : "tool",
      h("div", "tool-ic", ic(iconName)),
      h(
        "div",
        "tool-tx",
        h(
          "div",
          "tool-head",
          h("b", "", t(`tools.${id}.name`)),
          caution ? h("span", "tag caution", t("category.tag.caution")) : null,
          console ? h("span", "tool-meta", ic("terminal"), t("tools.console")) : null,
        ),
        h("p", "", t(`tools.${id}.desc`)),
      ),
      lockWhileBusy(button("btn btn-ghost btn-sm", t("tools.run"), () => void run(id))),
    );
    list.append(row);
  });
  const pages = h(
    "div",
    "tool-list",
    ...PAGES.filter(([route]) => route !== "battery" || info.is_laptop).map(pageRow),
  );
  main.append(
    pageHead(t("tools.title"), t("tools.subtitle")),
    pages,
    h("h3", "section-label", t("tools.windowsHeading")),
    list,
  );
}
