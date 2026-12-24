import "@fontsource/figtree/400.css";
import "@fontsource/figtree/600.css";
import "@fontsource/figtree/800.css";
import "@fontsource/figtree/900.css";
import "./styles/app.css";
import { getSettings, isDryRun, type Settings } from "./api";
import { initLang, onLangChange } from "./i18n";
import { setDryRun, whenIdle } from "./data";
import { renderHome } from "./screens/home";
import { renderScan } from "./screens/scan";
import { renderCategory } from "./screens/category";
import { renderRestore } from "./screens/restore";
import { renderContact } from "./screens/contact";
import { renderAbout } from "./screens/about";
import { renderTools } from "./screens/tools";
import { renderProfiles } from "./screens/profiles";
import { renderStartup } from "./screens/startup";
import { renderDisk } from "./screens/diskmap";
import { renderInternet } from "./screens/internet";
import { renderBattery, renderCrashes } from "./screens/health";
import { renderThermal } from "./screens/thermal";
import * as router from "./router";
import { mountBackdrop } from "./components/backdrop";
import { mountTitlebar } from "./components/titlebar";
import { mountSearch } from "./components/search";
import { initTheme } from "./theme";

const DEFAULT_SETTINGS: Settings = { lang: "tr", tray: false };

async function safe<T>(p: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await p();
  } catch (e) {
    console.warn("[main] backend call failed (no Tauri?)", e);
    return fallback;
  }
}

router.register("home", renderHome);
router.register("scan", renderScan);
router.register("category", renderCategory);
router.register("restore", renderRestore);
router.register("contact", renderContact);
router.register("about", renderAbout);
router.register("tools", renderTools);
router.register("profiles", renderProfiles);
router.register("startup", renderStartup);
router.register("disk", renderDisk);
router.register("internet", renderInternet);
router.register("thermal", renderThermal);
router.register("battery", renderBattery);
router.register("crashes", renderCrashes);

async function main() {
  initTheme();
  // Browser preview without Tauri (npm run dev): fake backend. Dead code in
  // production builds, so the mock module is never bundled.
  if (import.meta.env.DEV && !("__TAURI_INTERNALS__" in window)) {
    await import("./dev/mock").then((m) => m.installMock());
  }
  const [settings, dryRun] = await Promise.all([
    safe(getSettings, DEFAULT_SETTINGS),
    safe(isDryRun, false),
  ]);
  initLang(settings.lang);
  setDryRun(dryRun);

  const app = document.querySelector<HTMLDivElement>("#app")!;
  app.innerHTML =
    '<div id="titlebar-host"></div>' +
    '<main id="view"></main>';

  mountBackdrop();
  mountSearch();
  // The melt is lively on Home and dark behind the text of every other page.
  router.onRouteChange((r) => document.documentElement.classList.toggle("calm", r !== "home"));
  const titlebar = mountTitlebar(
    app.querySelector<HTMLElement>("#titlebar-host")!,
    dryRun,
  );
  router.mount(app.querySelector<HTMLElement>("#view")!);

  onLangChange(() => {
    titlebar.render();
    // Never repaint a page while an apply/revert is running.
    whenIdle(() => void router.refresh());
  });

  // DEV preview only: ?route=restore opens a screen directly (screenshots).
  const start = import.meta.env.DEV
    ? new URLSearchParams(location.search).get("route")
    : null;
  await router.go((start ?? "home") as router.Route);
}

void main();
