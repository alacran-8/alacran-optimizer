import { getCurrentWindow } from "@tauri-apps/api/window";
import { ic } from "../dom";
import { getTheme, setTheme, THEMES } from "../theme";
import { openSearch } from "./search";
import { getLang, setLang, t } from "../i18n";

const SWATCH = { gold: "#d9a52e", lava: "#d81f26", ice: "#3fa4dc", violet: "#8a4fd8", black: "#1b1b1d" };

const inTauri = () => "__TAURI_INTERNALS__" in window;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls: string,
  drag = false,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (drag) e.setAttribute("data-tauri-drag-region", "");
  return e;
}

export interface Titlebar {
  render(): void;
}

export function mountTitlebar(host: HTMLElement, dryRun: boolean): Titlebar {
  function render() {
    const marks: (() => void)[] = [];
    const bar = el("div", "titlebar", true);
    const logo = el("span", "logo", true);
    const title = el("b", "tb-title", true);
    title.textContent = t("titlebar.title");
    const spacer = el("div", "tb-spacer", true);
    bar.append(logo, title, spacer);

    if (dryRun) {
      const pill = el("span", "pill pill-warn", true);
      pill.textContent = t("titlebar.dryRun");
      pill.title = t("titlebar.dryRunHint");
      bar.append(pill);
    }

    const search = el("button", "tb-search");
    search.type = "button";
    search.setAttribute("aria-keyshortcuts", "Control+K");
    const keys = el("kbd", "");
    keys.textContent = "Ctrl K";
    search.append(ic("search"), t("titlebar.search"), keys);
    search.addEventListener("click", () => void openSearch());
    bar.append(search);

    const themes = el("div", "themes");
    themes.setAttribute("role", "group");
    themes.setAttribute("aria-label", t("titlebar.theme"));
    THEMES.forEach((name) => {
      const b = el("button", "theme-btn");
      b.type = "button";
      b.title = t(`titlebar.themes.${name}`);
      b.setAttribute("aria-label", b.title);
      b.style.setProperty("--swatch", SWATCH[name]);
      const mark = () => {
        b.classList.toggle("on", name === getTheme());
        b.setAttribute("aria-pressed", String(name === getTheme()));
      };
      mark();
      marks.push(mark);
      b.addEventListener("click", () => {
        setTheme(name);
        marks.forEach((m) => m());
      });
      themes.append(b);
    });
    bar.append(themes);

    const langBox = el("div", "lang");
    langBox.setAttribute("role", "group");
    langBox.setAttribute("aria-label", t("titlebar.language"));
    (["tr", "en"] as const).forEach((l) => {
      const b = el("button", l === getLang() ? "lang-btn on" : "lang-btn");
      b.type = "button";
      b.setAttribute("aria-pressed", String(l === getLang()));
      b.textContent = l.toUpperCase();
      b.addEventListener("click", () => void setLang(l));
      langBox.append(b);
    });
    bar.append(langBox);

    const min = el("button", "win-btn");
    min.type = "button";
    min.append(ic("minimize", "ic win-ic"));
    min.title = t("titlebar.minimize");
    min.setAttribute("aria-label", t("titlebar.minimize"));
    min.addEventListener("click", () => {
      if (!inTauri()) return;
      void getCurrentWindow().minimize();
    });

    const close = el("button", "win-btn win-close");
    close.type = "button";
    close.append(ic("close", "ic win-ic"));
    close.title = t("titlebar.close");
    close.setAttribute("aria-label", t("titlebar.close"));
    close.addEventListener("click", () => {
      if (inTauri()) void getCurrentWindow().close();
    });
    bar.append(min, close);

    host.replaceChildren(bar);
  }
  render();
  return { render };
}
