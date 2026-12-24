// Profiller: one-click power profiles, and the game mode that switches by itself.
import {
  getGameMode,
  getProfile,
  getSettings,
  isCommandError,
  listRunningApps,
  setGameMode,
  setProfile,
  setSettings,
  type GameConfig,
  type GameStatus,
  type Profile,
  type RunningApp,
} from "../api";
import { errorText } from "../apply";
import { openSheet } from "../components/sheet";
import { toast } from "../components/toast";
import { toggle } from "../components/toggle";
import { catalogViews, isBusy, isDryRunMode, setBusy } from "../data";
import { button, h, ic } from "../dom";
import { t } from "../i18n";
import { pageHead, withSidebar } from "./layout";

type Choice = Profile | "normal";
const CHOICES: [Choice, string][] = [
  ["game", "game"],
  ["battery", "battery"],
  ["quiet", "quiet"],
  ["normal", "restore"],
];

/** Dry run writes nothing, so the last choice is only kept for the screen. */
let dryChoice: Choice | null = null;

const baseName = (path: string) => path.split("\\").pop() ?? path;

function profileList(active: Choice): HTMLElement {
  const list = h("div", "tool-list");
  list.setAttribute("role", "radiogroup");
  list.setAttribute("aria-label", t("profiles.title"));
  const rows = CHOICES.map(([id, iconName]) => {
    const row = button(
      "tool choice",
      [
        h("span", "tool-ic", ic(iconName)),
        h("span", "tool-tx", h("b", "", t(`profiles.${id}.name`)), h("p", "", t(`profiles.${id}.desc`))),
        h("span", "choice-on", ic("check"), t("profiles.active")),
      ],
      () => void pick(id),
    );
    row.setAttribute("role", "radio");
    return row;
  });
  const paint = () =>
    rows.forEach((r, i) => r.setAttribute("aria-checked", String(CHOICES[i][0] === active)));
  const pick = async (id: Choice) => {
    if (id === active || isBusy()) return;
    setBusy(true);
    try {
      await setProfile(id === "normal" ? null : id);
      active = id;
      if (isDryRunMode()) dryChoice = id;
      paint();
      toast(t("profiles.done", { name: t(`profiles.${id}.name`) }));
    } catch (e) {
      const unsupported = isCommandError(e) && e.code === "profile_unsupported";
      toast(unsupported ? t("profiles.unsupported") : errorText(e), "err");
    } finally {
      setBusy(false);
    }
  };
  paint();
  list.append(...rows);
  return list;
}

/** Sheet with the running programs; a click adds one and closes it. */
async function pickApp(title: string, list: (apps: RunningApp[]) => RunningApp[]): Promise<RunningApp | null> {
  let apps: RunningApp[];
  try {
    apps = list(await listRunningApps());
  } catch (e) {
    toast(errorText(e), "err");
    return null;
  }
  const sheet = openSheet();
  let chosen: RunningApp | null = null;
  sheet.show(
    h(
      "div",
      "stage",
      h("h3", "stage-title", title),
      h("p", "stage-sub", t(apps.length ? "gamemode.pickHint" : "gamemode.pickEmpty")),
      h(
        "div",
        "pick-list",
        ...apps.map((a) => {
          const b = button(
            "pick",
            [h("span", "", a.name), h("span", "num", t("gamemode.ram", { mb: a.ram_mb }))],
            () => {
              chosen = a;
              sheet.close();
            },
          );
          b.title = a.path;
          return b;
        }),
      ),
      h("div", "stage-actions", button("btn btn-ghost", t("common.cancel"), () => sheet.close())),
    ),
  );
  await sheet.closed;
  return chosen;
}

function gameMode(status: GameStatus): HTMLElement {
  let config: GameConfig = status.config;
  const body = h("div", "tool-list");
  const live = h("p", "", "");

  const paintLive = (s: GameStatus) => {
    live.textContent = !config.enabled
      ? t("gamemode.off")
      : s.playing
        ? s.closed.length
          ? t("gamemode.playingClosed", { game: baseName(s.playing), apps: s.closed.map(baseName).join(", ") })
          : t("gamemode.playing", { game: baseName(s.playing) })
        : t("gamemode.waiting");
  };

  const save = async (next: GameConfig): Promise<boolean> => {
    try {
      await setGameMode(next);
      config = next;
      paint();
      return true;
    } catch (e) {
      toast(errorText(e), "err");
      return false;
    }
  };

  const listRow = (key: "close" | "games", add: () => void) =>
    h(
      "div",
      "tool",
      h(
        "div",
        "tool-tx",
        h("b", "", t(`gamemode.${key}.name`)),
        h("p", "", t(`gamemode.${key}.desc`)),
        config[key].length
          ? h(
              "ul",
              "name-list",
              ...config[key].map((entry) => {
                const remove = button("icon-btn", ic("close"), () =>
                  void save({ ...config, [key]: config[key].filter((x) => x !== entry) }),
                );
                remove.setAttribute("aria-label", t("gamemode.remove", { name: baseName(entry) }));
                const name = h("span", "", baseName(entry));
                name.title = entry;
                return h("li", "", name, remove);
              }),
            )
          : null,
      ),
      button("btn btn-ghost btn-sm", t("gamemode.add"), add),
    );

  const addTo = async (key: "close" | "games") => {
    const has = (v: string) => config[key].some((x) => x.toLowerCase() === v.toLowerCase());
    const valueOf = (a: RunningApp) => (key === "close" ? baseName(a.path) : a.path);
    const app = await pickApp(t(`gamemode.${key}.pick`), (apps) =>
      apps.filter((a) => (key === "close" ? a.closable : a.has_window) && !has(valueOf(a))),
    );
    if (app) await save({ ...config, [key]: [...config[key], valueOf(app)] });
  };

  const paint = () => {
    const sw = h("div");
    sw.setAttribute("aria-label", t("gamemode.switch"));
    const control = toggle(sw, config.enabled, (on) => {
      void save({ ...config, enabled: on }).then((ok) => {
        if (!ok) control.set(!on);
      });
    });
    body.replaceChildren(
      h("div", "tool", h("div", "tool-tx", h("b", "", t("gamemode.switch")), live), sw),
      ...(config.enabled
        ? [listRow("close", () => void addTo("close")), listRow("games", () => void addTo("games"))]
        : []),
    );
    paintLive(status);
  };
  paint();

  const poll = window.setInterval(() => {
    if (!body.isConnected) {
      window.clearInterval(poll);
      return;
    }
    if (document.hidden || !config.enabled) return;
    getGameMode().then(
      (s) => {
        status = s;
        paintLive(s);
      },
      () => {},
    );
  }, 3000);
  return body;
}

/** Keeps the program next to the clock when the window is closed. */
async function trayRow(): Promise<HTMLElement> {
  const settings = await getSettings();
  const sw = h("div");
  sw.setAttribute("aria-label", t("gamemode.tray.name"));
  const control = toggle(sw, settings.tray, (tray) => {
    // Read again: the language may have changed since the page was drawn.
    getSettings()
      .then((s) => setSettings({ ...s, tray }))
      .catch((e) => {
        control.set(!tray);
        toast(errorText(e), "err");
      });
  });
  const text = h("div", "tool-tx", h("b", "", t("gamemode.tray.name")), h("p", "", t("gamemode.tray.desc")));
  return h("div", "tool-list", h("div", "tool", text, sw));
}

export async function renderProfiles(el: HTMLElement): Promise<void> {
  const [views, profile, status, tray] = await Promise.all([
    catalogViews(),
    getProfile(),
    getGameMode(),
    trayRow(),
  ]);
  const main = withSidebar(el, views, "profiles");
  main.append(
    pageHead(t("profiles.title"), t("profiles.subtitle")),
    profileList(dryChoice ?? profile ?? "normal"),
    h("h3", "section-label", t("gamemode.title")),
    gameMode(status),
    tray,
    ...(isDryRunMode() ? [h("p", "fine", t("common.dryNote"))] : []),
  );
}
