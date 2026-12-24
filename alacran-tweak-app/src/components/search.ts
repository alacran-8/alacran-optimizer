// Ctrl+K: finds a setting or page by plain words.
import { catalogViews, isBusy, systemInfo } from "../data";
import { h } from "../dom";
import { t, tx } from "../i18n";
import { isGone, rankMatches, visibleTweaks, type CategoryId } from "../logic";
import { go, type Route } from "../router";
import { summaryOf } from "../summaries";
import { openSheet } from "./sheet";

/** Words people type for a category that its texts may not contain. */
const WORDS: Record<CategoryId, string> = {
  network: "internet ağ ping gecikme lag wifi network latency",
  power: "güç pil şarj elektrik batarya power battery",
  cpu: "işlemci cpu processor",
  gpu: "ekran kartı gpu nvidia amd fps graphics",
  game: "oyun fps kasma takılma game stutter",
  input: "fare mouse klavye tuş imleç keyboard input",
  visual: "görünüm animasyon efekt saydamlık visual animation",
  performance: "hız yavaş kasma performans speed slow",
  storage: "disk ssd depolama storage",
  usb: "usb kulaklık headset",
  services: "servis hizmet arka plan service background",
  privacy: "gizlilik reklam izleme telemetri privacy ads tracking telemetry",
  cleanup: "temizlik çöp yer açma silme uygulama cleanup junk space",
};

const PAGES: [Route, title: string, words: string][] = [
  ["scan", "nav.scan", "tarama puan sağlık hız testi scan score"],
  ["profiles", "nav.profiles", "profil oyun modu profile game mode"],
  ["startup", "startup.title", "açılış başlangıç programları startup"],
  ["internet", "internet.title", "internet ping hız testi speed test"],
  ["disk", "disk.title", "disk yer dolu dosya klasör space full"],
  ["thermal", "thermal.title", "sıcaklık ısınma derece fan temperature heat"],
  ["battery", "battery.title", "pil batarya şarj sağlık battery wear charge"],
  ["crashes", "crashes.title", "mavi ekran çökme donma kapanma hata blue screen crash bsod hang"],
  ["restore", "nav.restore", "geri al yedek restore undo backup"],
];

interface Hit {
  fields: string[];
  title: string;
  text: string;
  open(): Promise<void>;
}

async function openTweak(category: string, id: string): Promise<void> {
  await go(`category/${category}`);
  const row = document.querySelector<HTMLElement>(`[data-tweak="${CSS.escape(id)}"]`);
  if (!row) return;
  // The page may be hiding this one behind "Yalnız önerilenler".
  if (row.hidden) row.dispatchEvent(new Event("reveal", { bubbles: true }));
  row.scrollIntoView({ block: "center" });
  row.classList.add("found");
  row.tabIndex = -1;
  row.focus({ preventScroll: true });
}

let open = false;

export async function openSearch(): Promise<void> {
  // Never on top of another dialog or a running change.
  if (open || isBusy() || document.querySelector(".sheet-overlay, .modal-overlay")) return;
  open = true;
  try {
    const [views, info] = await Promise.all([catalogViews(), systemInfo()]);
    const hits: Hit[] = [
      ...PAGES.map(([route, title, words]) => ({
        fields: [t(title), words],
        title: t(title),
        text: t("search.page"),
        open: () => go(route),
      })),
      ...(Object.keys(WORDS) as CategoryId[]).flatMap((category) =>
        visibleTweaks(views, category, info).map((v) => {
          const title = tx(v.title);
          const summary = tx(summaryOf(v.id, v.description));
          return {
            fields: [title, summary, WORDS[category], tx(v.description)],
            title,
            text: `${t(`cat.${category}`)}${isGone(v) ? `, ${t("search.gone")}` : v.state === "applied" ? `, ${t("search.on")}` : ""}. ${summary}`,
            open: () => openTweak(category, v.id),
          };
        }),
      ),
    ];

    const sheet = openSheet(true);
    const input = h("input", "find-input");
    input.type = "text";
    input.placeholder = t("search.placeholder");
    input.spellcheck = false;
    input.dataset.autofocus = "";
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-label", t("search.title"));
    input.setAttribute("aria-controls", "find-list");
    input.setAttribute("aria-expanded", "true");
    input.setAttribute("aria-autocomplete", "list");
    const list = h("div", "find-list");
    list.id = "find-list";
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-label", t("search.title"));

    let shown: Hit[] = [];
    let at = 0;
    const pick = (hit: Hit | undefined) => {
      if (!hit) return;
      sheet.close();
      void hit.open();
    };
    const mark = () => {
      [...list.children].forEach((el, i) => el.setAttribute("aria-selected", String(i === at)));
      if (shown.length) {
        input.setAttribute("aria-activedescendant", `find-${at}`);
        list.children[at].scrollIntoView({ block: "nearest" });
      } else input.removeAttribute("aria-activedescendant");
    };
    const paint = () => {
      const query = input.value.trim();
      shown = query ? rankMatches(hits, query).slice(0, 30) : hits.slice(0, PAGES.length);
      at = 0;
      if (!shown.length) {
        const none = h("p", "fine", t("search.none"));
        none.setAttribute("role", "status");
        list.replaceChildren(none);
        input.removeAttribute("aria-activedescendant");
        return;
      }
      list.replaceChildren(
        ...shown.map((hit, i) => {
          const el = h("button", "find-item", h("b", "", hit.title), query ? h("span", "", hit.text) : null);
          el.type = "button";
          el.id = `find-${i}`;
          el.tabIndex = -1; // arrow keys move the choice; focus stays in the box
          el.setAttribute("role", "option");
          el.addEventListener("click", () => pick(hit));
          return el;
        }),
      );
      mark();
    };
    input.addEventListener("input", paint);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        pick(shown[at]);
      } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && shown.length) {
        e.preventDefault();
        at = (at + (e.key === "ArrowDown" ? 1 : shown.length - 1)) % shown.length;
        mark();
      }
    });
    sheet.show(input, list);
    paint();
    await sheet.closed;
  } finally {
    open = false;
  }
}

export function mountSearch(): void {
  document.addEventListener("keydown", (e) => {
    if (!e.ctrlKey || e.altKey || e.shiftKey || e.key.toLowerCase() !== "k") return;
    e.preventDefault();
    void openSearch();
  });
}
