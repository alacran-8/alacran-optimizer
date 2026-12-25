// Hakkında: version, no-download statement, licences, GitHub, developer link.
import { openLink } from "../api";
import { errorText } from "../apply";
import { toast } from "../components/toast";
import { catalogViews } from "../data";
import { button, h, ic } from "../dom";
import { t } from "../i18n";
import { pageHead, withSidebar } from "./layout";

export const VERSION = "3.0.1";
const GITHUB = "https://github.com/alacran-8/alacran-tweaking-tool";
const RELEASES = "https://github.com/alacran-8/alacran-tweaking-tool/releases";
const PORTFOLIO = "https://dilsadseker.dev";

/** Bundled third-party code and its licence. */
const LICENCES: [name: string, licence: string, roleKey: string][] = [
  ["Tauri", "MIT / Apache-2.0", "about.lic.tauri"],
  ["Figtree", "SIL OFL 1.1", "about.lic.font"],
];

function link(url: string, iconName: string, label: string): HTMLButtonElement {
  return button("btn btn-ghost", [ic(iconName), label], () => {
    openLink(url).catch((e) => toast(errorText(e), "err"));
  });
}

export async function renderAbout(el: HTMLElement): Promise<void> {
  const main = withSidebar(el, await catalogViews(), "about");

  const lic = h("div", "lic");
  LICENCES.forEach(([name, licence, role]) =>
    lic.append(
      h(
        "div",
        "lic-row",
        h("b", "", name),
        h("span", "lic-role", t(role)),
        h("span", "tag lic-tag", licence),
      ),
    ),
  );

  main.append(
    pageHead(t("about.title")),
    h(
      "div",
      "about-hero",
      h("div", "about-logo"),
      h(
        "div",
        "",
        h("h3", "", t("titlebar.title")),
        h("span", "about-version num", t("about.version", { v: VERSION })),
      ),
      h(
        "div",
        "about-links",
        link(GITHUB, "github", t("about.github")),
        link(RELEASES, "external", t("about.releases")),
        link(PORTFOLIO, "globe", t("about.developer")),
      ),
    ),
    h("div", "notice ok", ic("shieldCheck"), h("span", "", t("about.noDownload"))),
    h("h4", "section-label", t("about.licences")),
    lic,
  );
}
