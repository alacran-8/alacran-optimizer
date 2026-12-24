// Category detail: tweak rows with tags, state, toggle/option, footer actions.
import { revertCategory, revertTweak, type SystemInfo, type TweakView, type Vendor } from "../api";
import { runApply, runRevert } from "../apply";
import { glass } from "../components/glass";
import { modal } from "../components/modal";
import { openSheet } from "../components/sheet";
import { toast } from "../components/toast";
import { toggle, type Toggle } from "../components/toggle";
import { catalogViews, lockWhileBusy, systemInfo } from "../data";
import { button, h, ic } from "../dom";
import { t, tx } from "../i18n";
import {
  categoriesWithTweaks,
  chosenOptionId,
  groupOf,
  isCategoryId,
  isExtra,
  isGone,
  partialInfo,
  pendingSelections,
  tagsFor,
  turnOnWarning,
  visibleTweaks,
  type RowChoice,
} from "../logic";
import * as router from "../router";
import { summaryOf } from "../summaries";
import { pageHead, slideTab, withSidebar } from "./layout";
import { meter } from "./shared";

const VENDORS: (Vendor | null)[] = ["nvidia", "amd", "intel", null];

/** A one-time job such as emptying a folder: it is never "on" and cannot be undone. */
const isAction = (v: TweakView) => v.one_way && v.state === "unknown";

const ONLY_KEY = "alacran.onlyRecommended";

/** Choices not applied yet, so leaving a page or changing the language does not lose them. */
const kept = new Map<string, RowChoice>();

function stateBadge(v: TweakView): HTMLElement | null {
  if (!v.available) return h("span", "state state-na", t("category.unavailable"));
  if (isAction(v)) return null;
  if (isGone(v)) return h("span", "state state-na", t("category.notInstalled"));
  const part = partialInfo(v);
  if (part) {
    const hint = t("category.partialHint", part);
    const el = h("span", "state state-partial", h("i", ""), t("category.partialCount", part));
    el.title = hint;
    el.tabIndex = 0; // keyboard users reach the explanation too
    el.setAttribute("aria-label", `${t("category.partialCount", part)}. ${hint}`);
    return el;
  }
  // On and off are already plain from the switch.
  return v.state === "unknown"
    ? h("span", "state state-unknown", h("i", ""), t("category.state.unknown"))
    : null;
}

/** Was on before this program came, so there is nothing to switch; pressing it says why. */
function onMark(name: string): HTMLElement {
  const hint = t("category.alreadyOn");
  const s = button("on-mark", ic("check"), () => toast(hint, "err"));
  s.setAttribute("aria-label", `${name}: ${t("category.state.applied")}. ${hint}`);
  s.title = hint;
  return s;
}

/** A switch that cannot move; pressing it says why. */
function staticSwitch(name: string, hint: string): HTMLElement {
  const s = button("tg off locked", null, () => toast(hint, "err"));
  s.setAttribute("aria-label", name);
  s.setAttribute("role", "switch");
  s.setAttribute("aria-checked", "false");
  s.setAttribute("aria-disabled", "true");
  s.title = hint;
  return s;
}

function row(v: TweakView, info: SystemInfo, choice: RowChoice, changed: () => void) {
  const tags = tagsFor(v, info.is_laptop)
    // Already on: there is nothing left to restart for.
    .filter((tag) => tag !== "reboot" || !choice.initialOn)
    .map((tag) => h("span", `tag ${tag}`, t(`category.tag.${tag}`)));
  const title = h("div", "row-title", h("b", "", tx(v.title)), ...tags);
  const summary = tx(summaryOf(v.id, v.description));
  const desc = h("p", "row-desc");
  const body = h("div", "tx", title, desc);
  const el = h("div", v.available ? "row" : "row dim", body);
  el.dataset.tweak = v.id;
  const mark = () => {
    el.classList.toggle("pending", pendingSelections([choice]).length > 0);
    changed();
  };

  if (v.options.length) {
    const sel = h("select", "opt-select");
    sel.setAttribute("aria-label", t("category.option"));
    v.options.forEach((o) => {
      const opt = h("option", "", tx(o.label));
      opt.value = o.id;
      sel.append(opt);
    });
    sel.value = choice.opt ?? "";
    sel.disabled = !v.available;
    sel.addEventListener("change", () => {
      choice.opt = sel.value;
      mark();
    });
    const optRow = h("div", "row-opt", sel);
    if (v.auto_option === "ram_gb" && choice.initialOpt === chosenOptionId(v, info))
      optRow.append(h("span", "auto-hint", ic("check"), t("category.autoRam", { gb: info.ram_gb })));
    body.append(optRow);
  }

  if (summary !== tx(v.description)) {
    const full = h("p", "row-desc row-full", tx(v.description));
    full.hidden = true;
    const more = button("row-more", t("category.more"), () => {
      full.hidden = !full.hidden;
      more.textContent = t(full.hidden ? "category.more" : "category.less");
      more.setAttribute("aria-expanded", String(!full.hidden));
    });
    more.setAttribute("aria-expanded", "false");
    // The last word stays with the button, so the button never sits alone on a line.
    const cut = summary.lastIndexOf(" ") + 1;
    desc.append(summary.slice(0, cut), h("span", "nowrap", summary.slice(cut), " ", more));
    desc.after(full);
  } else {
    desc.append(summary);
  }

  const side = h("div", "row-side", stateBadge(v));
  if (!v.available) {
    side.append(staticSwitch(tx(v.title), t("category.unavailable")));
  } else if (isGone(v)) {
    // The badge says it all: no switch, because there is nothing to remove.
  } else if (choice.initialOn && !v.undoable) {
    side.append(onMark(tx(v.title)));
  } else if (choice.initialOn) {
    const sw = h("div", "");
    sw.setAttribute("aria-label", tx(v.title));
    const tg = toggle(sw, true, async () => {
      const ok = await modal.confirm({
        title: t("category.undoTitle", { title: tx(v.title) }),
        body: t("category.undoBody"),
        confirmText: t("category.undoConfirm"),
      });
      if (ok) {
        kept.delete(v.id);
        await runRevert(openSheet(), revertTweak(v.id));
      }
      tg.set(true); // after an undo the page is drawn again with the real state
    });
    side.append(sw);
  } else {
    const sw = h("div", "");
    sw.setAttribute("aria-label", tx(v.title));
    const tg = toggle(sw, choice.on, async (on) => {
      const warn = on ? turnOnWarning(v) : null;
      if (warn) {
        const body: string[] = [];
        if (warn.caution) body.push(v.caution_note ? tx(v.caution_note) : t("category.cautionDefault"));
        if (warn.oneWay) body.push(t("category.oneWayBody"));
        const key = warn.caution ? "caution" : "oneWay";
        const ok = await modal.confirm({
          title: t(`category.${key}Title`, { title: tx(v.title) }),
          body: body.join(" "),
          confirmText: t(`category.${key}Confirm`),
          danger: true,
        });
        if (!ok) {
          tg.set(false);
          return;
        }
      }
      choice.on = on;
      mark();
    });
    side.append(sw);
  }
  el.append(side);
  el.classList.toggle("pending", pendingSelections([choice]).length > 0);
  return el;
}

export async function renderCategory(el: HTMLElement, id = ""): Promise<void> {
  const [info, views] = await Promise.all([systemInfo(), catalogViews()]);
  const main = withSidebar(el, views, `category/${id}`);
  const name = isCategoryId(id) ? t(`cat.${id}`) : id;
  const group = groupOf(id);
  const present = categoriesWithTweaks(views);
  const members = group?.members.filter((c) => c === id || present.includes(c)) ?? [];
  const list = visibleTweaks(views, id, info);
  const usable = list.filter((v) => v.available && !isGone(v));
  const onCount = usable.filter((v) => v.state === "applied").length;

  const revertBtn = lockWhileBusy(
    button("btn btn-ghost btn-sm", [ic("restore"), t("category.revertPage")], async () => {
      const ok = await modal.confirm({
        title: t("category.revertPageTitle", { name }),
        body: t("category.revertPageBody"),
        confirmText: t("category.revertPage"),
        danger: true,
      });
      if (ok) void runRevert(openSheet(), revertCategory(id));
    }),
  );

  main.append(
    pageHead(
      group ? t(`group.${group.id}`) : name,
      undefined,
      list.every(isAction)
        ? undefined
        : h(
            "div",
            "head-act",
            h("span", "num", t("category.countOn", { on: onCount, total: usable.length })),
            meter(onCount, usable.length),
            revertBtn,
          ),
    ),
  );

  const bar = h("div", "cat-bar");
  if (members.length > 1) {
    const tabs = h(
      "nav",
      "tabs",
      ...members.map((c) => {
        const b = button(c === id ? "tab on" : "tab", t(`cat.${c}`), () => {
          if (c !== id) void router.go(`category/${c}`);
        });
        if (c === id) b.setAttribute("aria-current", "page");
        return b;
      }),
    );
    tabs.setAttribute("aria-label", t(`group.${group!.id}`));
    slideTab(tabs, group!.id);
    bar.append(tabs);
  }

  if (!list.length) {
    if (bar.childElementCount) main.append(bar);
    main.append(h("div", "empty", ic(id, "ic empty-ic"), h("p", "", t("category.empty"))));
    return;
  }

  const choices: RowChoice[] = [];
  const applyBtn = lockWhileBusy(
    button("btn btn-primary btn-grow", [ic("check"), h("span", "")], () => {
      const sel = pendingSelections(choices);
      if (!sel.length) return;
      sel.forEach((s) => kept.delete(s.tweak_id));
      void runApply(openSheet(), sel);
    }),
  );
  const foot = glass(h("footer", "foot", applyBtn));
  const applyLabel = applyBtn.querySelector("span:last-child")!;
  const changed = () => {
    let n = 0;
    for (const c of choices) {
      if (pendingSelections([c]).length) {
        kept.set(c.id, c);
        n++;
      } else {
        kept.delete(c.id);
      }
    }
    applyLabel.textContent = t("category.applyCount", { count: n });
    // The bar is there only while there is something to apply.
    foot.hidden = !n;
  };

  // "Yalnız önerilenler": the rest is one press away, and what is on or chosen always shows.
  const blocks: { parts: HTMLElement[]; rows: HTMLElement[] }[] = [];
  const extras = new Set(
    list.filter((v) => isExtra(v, info.is_laptop) && !kept.get(v.id)?.on).map((v) => v.id),
  );
  const rest = h("p", "fine");
  let only: Toggle | null = null;
  const filter = (only: boolean) => {
    for (const b of blocks) {
      b.rows.forEach((r) => (r.hidden = only && extras.has(r.dataset.tweak!)));
      const empty = b.rows.every((r) => r.hidden);
      b.parts.forEach((p) => (p.hidden = empty));
    }
    rest.hidden = !only;
  };

  const addRows = (items: TweakView[], head?: HTMLElement) => {
    const rows = h("div", "rows");
    if (head) main.append(head);
    const block = { parts: head ? [head, rows] : [rows], rows: [] as HTMLElement[] };
    blocks.push(block);
    items.forEach((v) => {
      const opt = v.active_option ?? chosenOptionId(v, info);
      const initialOn = v.available && v.state === "applied";
      const old = v.available ? kept.get(v.id) : undefined;
      const c: RowChoice = {
        id: v.id,
        initialOn,
        on: initialOn || !!old?.on,
        initialOpt: opt,
        opt: old?.opt ?? opt,
      };
      choices.push(c);
      const el = row(v, info, c, changed);
      block.rows.push(el);
      rows.append(el);
    });
    main.append(rows);
  };

  if (extras.size && extras.size < list.length) {
    const sw = h("div");
    sw.setAttribute("aria-label", t("category.only"));
    const tg = toggle(sw, localStorage.getItem(ONLY_KEY) !== "0", (on) => {
      localStorage.setItem(ONLY_KEY, on ? "1" : "0");
      filter(on);
    });
    only = tg;
    bar.append(h("div", "only", h("span", "", t("category.only")), sw));
    const showAll = button("row-more", t("category.showAll"), () => sw.click());
    rest.append(t("category.hiddenCount", { count: extras.size }), " ", showAll);
    // Search opens a hidden setting: show all here, keep the saved choice.
    main.addEventListener("reveal", () => {
      tg.set(false);
      filter(false);
    });
  } else rest.hidden = true;
  if (bar.childElementCount) main.append(bar);

  if (id === "gpu") {
    for (const vendor of VENDORS) {
      const group = list.filter((v) => v.vendor === vendor);
      if (!group.length) continue;
      addRows(group, h("h4", "group-head", t(`category.vendor.${vendor ?? "general"}`)));
    }
  } else {
    // What can still be done comes first.
    const none = (v: TweakView) => !v.available || isGone(v);
    const groups = {
      todo: list.filter((v) => !none(v) && v.state !== "applied"),
      on: list.filter((v) => !none(v) && v.state === "applied"),
      none: list.filter(none),
    };
    const several = Object.values(groups).filter((g) => g.length).length > 1;
    for (const [key, items] of Object.entries(groups))
      if (items.length)
        addRows(items, several ? h("h4", "group-head", t(`category.group.${key}`)) : undefined);
  }
  if (only) filter(only.get());
  main.append(rest, foot);
  changed();
}
