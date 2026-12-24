// Sidebar + content layout shared by every screen (including Home).
import type { TweakView } from "../api";
import { glass } from "../components/glass";
import { button, h, ic, reducedMotion } from "../dom";
import { t } from "../i18n";
import { categoriesWithTweaks, CATEGORY_GROUPS } from "../logic";
import * as router from "../router";

function navItem(route: router.Route, iconName: string, label: string, active: boolean) {
  const b = h("button", active ? "nav on" : "nav", ic(iconName), h("span", "", label));
  b.type = "button";
  if (active) b.setAttribute("aria-current", "page");
  b.addEventListener("click", () => {
    // "Araçlar" stays marked on its sub-pages, and there it must lead back.
    if (router.current() !== route) void router.go(route);
  });
  return b;
}

let pillTop: number | null = null;

/** One glass pill marks the active item and slides over from the last page's. */
function slidePill(side: HTMLElement): HTMLElement {
  const pill = h("span", "nav-pill");
  const place = () => {
    const on = side.querySelector<HTMLElement>(".nav.on");
    if (!on || !side.isConnected) return;
    const top = on.offsetTop;
    pill.style.top = `${top}px`;
    pill.style.height = `${on.offsetHeight}px`;
    if (pillTop !== null && pillTop !== top && !reducedMotion()) {
      pill.animate(
        [{ transform: `translateY(${pillTop - top}px)` }, { transform: "none" }],
        { duration: 340, easing: "cubic-bezier(0.3, 1.35, 0.5, 1)" },
      );
    }
    pillTop = top;
  };
  new ResizeObserver(place).observe(side); // first call: once the page is attached
  return pill;
}

let lastTab: { group: string; left: number; width: number } | null = null;

/** The line under the open tab slides over from the tab that was open before. */
export function slideTab(tabs: HTMLElement, group: string): void {
  const line = h("span", "tab-line");
  const place = () => {
    const on = tabs.querySelector<HTMLElement>(".tab.on");
    if (!on || !tabs.isConnected) return;
    const { offsetLeft: left, offsetWidth: width } = on;
    line.style.left = `${left}px`;
    line.style.top = `${on.offsetTop + on.offsetHeight - 2}px`;
    line.style.width = `${width}px`;
    if (lastTab?.group === group && lastTab.left !== left && !reducedMotion()) {
      line.animate(
        [
          { transform: `translateX(${lastTab.left - left}px) scaleX(${lastTab.width / width})` },
          { transform: "none" },
        ],
        { duration: 260, easing: "cubic-bezier(0.2, 0.9, 0.3, 1)" },
      );
    }
    lastTab = { group, left, width };
  };
  tabs.append(line);
  new ResizeObserver(place).observe(tabs); // first call: once the page is attached
}

/**
 * Renders the sidebar into `el` and returns the content panel.
 * `active` is a route ("home", "restore", "category/network", ...).
 */
export function withSidebar(el: HTMLElement, views: TweakView[], active: string): HTMLElement {
  const cats = categoriesWithTweaks(views);
  const activeCat = active.startsWith("category/") ? active.slice(9) : "";
  const top = h(
    "nav",
    "side-group",
    navItem("home", "home", t("nav.home"), active === "home"),
    navItem("scan", "pc", t("nav.scan"), active === "scan"),
    navItem("profiles", "sliders", t("nav.profiles"), active === "profiles"),
    h("span", "nav-label", t("home.settingsHeading")),
    ...CATEGORY_GROUPS.flatMap((g) => {
      const on = g.members.some((c) => c === activeCat);
      const first = g.members.find((c) => cats.includes(c));
      if (!first && !on) return [];
      return [navItem(`category/${on ? activeCat : first}`, g.members[0], t(`group.${g.id}`), on)];
    }),
  );
  const bottom = h(
    "div",
    "side-group side-bottom",
    navItem("tools", "tools", t("nav.tools"), active === "tools"),
    navItem("restore", "restore", t("nav.restore"), active === "restore"),
    navItem("contact", "contact", t("nav.contact"), active === "contact"),
    navItem("about", "about", t("nav.about"), active === "about"),
  );
  const side = glass(h("aside", "side", top, bottom));
  side.prepend(slidePill(side));
  side.setAttribute("aria-label", t("nav.label"));
  const main = h("section", "main");
  // A page inside "Araçlar" or another section: show the way back to it.
  if (active === "tools" && router.current() !== "tools") {
    main.append(
      button("back", [ic("chevron"), t("nav.tools")], () => void router.go("tools")),
    );
  }
  el.classList.add("with-side");
  el.append(side, main);
  return main;
}

/** Page heading with an optional element on the right. */
export function pageHead(title: string, sub?: string, right?: Node): HTMLElement {
  return h(
    "header",
    "page-head",
    h("div", "head-tx", h("h2", "", title), sub ? h("p", "", sub) : null),
    right ?? null,
  );
}
