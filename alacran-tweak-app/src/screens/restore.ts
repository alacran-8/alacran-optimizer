// Geri Al: recorded sessions, per-session / all revert, Windows System Restore.
import {
  listSessions,
  revertAll,
  revertSession,
  runTool,
  type SessionList,
  type SessionSummary,
  type TweakView,
} from "../api";
import { changeName, errorText, runRevert } from "../apply";
import { modal } from "../components/modal";
import { openSheet } from "../components/sheet";
import { toast } from "../components/toast";
import { catalogViews, lockWhileBusy, setBlocked } from "../data";
import { button, h, ic } from "../dom";
import { t } from "../i18n";
import { pageHead, withSidebar } from "./layout";
import { formatDate } from "./shared";

/** Names of the settings in a session; old sessions may hold settings that no longer exist. */
function sessionText(s: SessionSummary, views: TweakView[]): string {
  if (s.internal) return t("restore.internalSession");
  const names = [
    ...new Set(
      s.tweaks.flatMap((id) => {
        const name = changeName(id, views);
        return name ? [name] : [];
      }),
    ),
  ];
  if (!names.length) return t("restore.changes", { count: s.count });
  const shown = names.slice(0, 3).join(", ");
  return names.length > 3 ? t("drift.more", { names: shown, count: names.length - 3 }) : shown;
}

function sessionCard(s: SessionSummary, views: TweakView[]): HTMLElement {
  const date = formatDate(s.created);
  const revert = lockWhileBusy(
    button("btn btn-ghost btn-sm", t("restore.revert"), async () => {
      const ok = await modal.confirm({
        title: t("restore.sessionTitle"),
        body: t("restore.sessionBody", { date, count: s.count }),
        confirmText: t("restore.revert"),
        danger: true,
      });
      if (ok) void runRevert(openSheet(), revertSession(s.id));
    }),
  );
  const el = h(
    "div",
    s.reverted ? "session reverted" : "session",
    h(
      "div",
      "session-tx",
      h("b", "", date),
      h("span", "", sessionText(s, views)),
    ),
    s.reverted ? h("span", "session-done", ic("check"), t("restore.reverted")) : revert,
  );
  return el;
}

export async function renderRestore(el: HTMLElement): Promise<void> {
  const views = await catalogViews();
  const main = withSidebar(el, views, "restore");
  let data: SessionList | null = null;
  let loadError = "";
  try {
    data = await listSessions();
  } catch (e) {
    loadError = errorText(e);
  }
  const sessions = [...(data?.sessions ?? [])].sort((a, b) => b.id.localeCompare(a.id));
  const pending = sessions.some((s) => !s.reverted);

  const all = lockWhileBusy(
    button("btn btn-danger-soft", [ic("restore"), t("restore.revertAll")], async () => {
      const ok = await modal.confirm({
        title: t("restore.revertAllTitle"),
        body: t("restore.revertAllBody"),
        confirmText: t("restore.revertAll"),
        danger: true,
      });
      if (ok) void runRevert(openSheet(), revertAll);
    }),
  );
  setBlocked(all, !pending);

  const rstrui = lockWhileBusy(
    button("btn btn-ghost", [ic("external"), t("restore.openRstrui")], () => {
      runTool("system_restore_gui").catch((e) => toast(errorText(e), "err"));
    }),
  );

  main.append(
    pageHead(t("restore.title"), t("restore.subtitle")),
    h("div", "toolbar", all, rstrui),
  );

  if (loadError) main.append(h("div", "notice err", ic("warn"), h("span", "selectable", loadError)));

  const broken = data?.broken ?? [];
  if (broken.length) {
    const ul = h("ul", "");
    broken.forEach(([file, err]) => ul.append(h("li", "selectable", `${file}: ${err}`)));
    main.append(
      h(
        "div",
        "notice warn",
        ic("warn"),
        h("div", "", h("b", "", t("restore.broken")), h("p", "", t("restore.brokenHint")), ul),
      ),
    );
  }

  if (!sessions.length && !loadError) {
    main.append(h("div", "empty", ic("restore", "ic empty-ic"), h("p", "", t("restore.empty"))));
    return;
  }
  const list = (items: SessionSummary[]) =>
    h("div", "rows", ...items.map((s) => sessionCard(s, views)));
  const own = sessions.filter((s) => s.internal);
  const changes = sessions.filter((s) => !s.internal);
  if (changes.length) main.append(list(changes));
  // The program's own bookkeeping: out of the way, but still revertable.
  if (own.length)
    main.append(
      h(
        "details",
        "own-sessions",
        h("summary", "", ic("chevron", "ic chev"), t("restore.internalGroup", { count: own.length })),
        list(own),
      ),
    );
}
