// Apply / revert flows shared by Home, Category and Restore: linear progress,
// restore point recovery dialogs, result summary. Runs inside a Sheet so the
// page behind can refresh (and the user cannot start a second operation).
import {
  applyTweaks,
  enableProtection,
  isCommandError,
  type ApplyProgress,
  type ApplyReport,
  type Revert,
  type RevertReport,
  type Selection,
  type TweakView,
} from "./api";
import { modal } from "./components/modal";
import { progressBar } from "./components/progress";
import type { Sheet } from "./components/sheet";
import {
  catalogViews,
  hasScan,
  isDryRunMode,
  markScanStale,
  restorePointStatus,
  setBusy,
  setRestorePointStatus,
  startScan,
} from "./data";
import { button, h, ic } from "./dom";
import { t, tx } from "./i18n";
import { errorKind, formatMB } from "./logic";
import * as router from "./router";
import { RETIRED } from "./retired";

export function errorText(e: unknown): string {
  const text = isCommandError(e) || e instanceof Error ? e.message : String(e);
  const kind = errorKind(text);
  return kind ? t(`apply.why.${kind}`) : text;
}

/**
 * applyTweaks with the restore point recovery dialogs:
 * protection off -> offer to enable it and retry; restore point failed ->
 * offer to continue without one. Resolves null when the user declines.
 */
export async function applyWithRecovery(
  sel: Selection[],
  onProgress: (p: ApplyProgress) => void,
): Promise<ApplyReport | null> {
  let force = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      if (!force && restorePointStatus() !== "created") setRestorePointStatus("creating");
      const rep = await applyTweaks(sel, force, onProgress);
      if (!force) setRestorePointStatus("created");
      return rep;
    } catch (e) {
      if (!isCommandError(e)) throw e;
      if (e.code === "system_protection_off") {
        setRestorePointStatus("failed");
        const ok = await modal.confirm({
          title: t("apply.protectionOffTitle"),
          body: t("apply.protectionOff"),
          confirmText: t("apply.protectionOn"),
        });
        if (!ok) return null;
        await enableProtection();
        continue;
      }
      if (e.code === "restore_point_failed") {
        setRestorePointStatus("failed");
        const ok = await modal.confirm({
          title: t("apply.rpFailedTitle"),
          body: t("apply.rpFailed"),
          confirmText: t("apply.continue"),
          danger: true,
        });
        if (!ok) return null;
        force = true;
        continue;
      }
      throw e;
    }
  }
  throw new Error(t("apply.giveUp"));
}

/** Re-read tweak states and repaint the current page (after the lock is released). */
async function afterChange(): Promise<void> {
  try {
    await catalogViews(true);
  } catch (e) {
    console.warn("[apply] catalog refresh failed", e);
  }
  await router.refresh();
}

function progressStage(title: string, sub: string) {
  const barHost = h("div", "bar-host");
  const bar = progressBar(barHost, title);
  const step = h("p", "stage-step");
  const node = h(
    "div",
    "stage",
    h("h3", "stage-title", title),
    h("p", "stage-sub", sub),
    barHost,
    step,
  );
  return { node, bar, step };
}

/** `main` takes over as the main button; Close then steps back. */
function closeRow(
  sheet: Sheet,
  extra?: HTMLButtonElement,
  main?: HTMLButtonElement | null,
): HTMLElement {
  const close = button(main ? "btn btn-ghost" : "btn btn-primary", t("common.close"), () =>
    sheet.close(),
  );
  (main ?? close).dataset.autofocus = "";
  return h("div", "stage-actions", extra ?? null, close, main ?? null);
}

/** Scans again and shows the result next to the last scan on the home page. */
function compareButton(sheet: Sheet): HTMLButtonElement {
  return button("btn btn-primary", [ic("scan"), t("apply.compare")], () => {
    sheet.close();
    void startScan(true);
    void router.go("home");
  });
}

/** Name of a change as the user knows it; null for ids nothing is known about. */
export function changeName(id: string, views: TweakView[]): string | null {
  const v = views.find((x) => x.id === id);
  if (v) return tx(v.title);
  if (RETIRED[id]) return tx(RETIRED[id]);
  if (id.startsWith("startup_"))
    return t("restore.startupItem", { name: id.slice(id.indexOf("|") + 1) });
  if (id === "internal_restore_frequency") return t("restore.internalSession");
  return id.startsWith("profile_") ? t("restore.profileChange") : null;
}

/** One row per setting and reason, with the technical text small below it. */
async function problems(
  rows: { id?: string; why?: string; raw: string }[],
): Promise<HTMLElement[]> {
  const views = await catalogViews().catch(() => []);
  const groups = new Map<string, string[]>();
  for (const { id, why, raw } of rows) {
    const name = (id && changeName(id, views)) || t("apply.unknownChange");
    const line = why ? `${name}: ${why}` : name;
    groups.set(line, [...(groups.get(line) ?? []), raw]);
  }
  return [...groups].map(([line, raws]) =>
    h("div", "", h("b", "", line), ...raws.map((r) => h("small", "", r))),
  );
}

const reason = (err: string): string => t(`apply.why.${errorKind(err) ?? "other"}`);

function detailsList(
  summary: string,
  items: (string | HTMLElement)[],
  cls = "",
): HTMLElement | null {
  if (!items.length) return null;
  const d = h(
    "details",
    `result-list ${cls}`.trim(),
    h("summary", "", ic("chevron", "ic chev"), summary),
  );
  d.open = cls === "err";
  const ul = h("ul", "");
  items.forEach((i) => ul.append(h("li", "", i)));
  d.append(ul);
  return d;
}

function errorStage(sheet: Sheet, message: string): HTMLElement {
  return h(
    "div",
    "stage",
    h("div", "result-head", h("div", "result-icon err", ic("warn")), h("h3", "stage-title", t("apply.errorTitle"))),
    h("p", "stage-sub selectable", message),
    closeRow(sheet),
  );
}

async function applyResult(sheet: Sheet, rep: ApplyReport): Promise<HTMLElement> {
  const ok = rep.failed.length === 0;
  const failed = await problems(rep.failed.map(([id, raw]) => ({ id, why: reason(raw), raw })));
  const lines: (HTMLElement | null)[] = [
    h(
      "p",
      "result-summary num",
      [
        t("apply.summary", { applied: rep.applied }),
        rep.skipped ? t("apply.skippedCount", { count: rep.skipped }) : "",
        failed.length ? t("apply.failedCount", { count: failed.length }) : "",
      ]
        .filter(Boolean)
        .join(", "),
    ),
  ];
  if (rep.reboot !== "none")
    lines.push(
      h(
        "p",
        "result-note reboot",
        ic("restore"),
        t(rep.reboot === "required" ? "apply.rebootRequired" : "apply.rebootRecommended"),
      ),
    );
  if (rep.bytes_freed > 0)
    lines.push(
      h("p", "result-note num", ic("cleanup"), t("apply.freed", { mb: formatMB(rep.bytes_freed) })),
    );
  if (rep.one_way > 0)
    lines.push(h("p", "result-note num", ic("warn"), t("apply.oneWay", { count: rep.one_way })));
  if (isDryRunMode()) lines.push(h("p", "result-note dry", t("apply.dryRunNote")));
  lines.push(detailsList(t("apply.failedList", { count: failed.length }), failed, "err"));
  const blocked = await problems(
    rep.blocked.map(([id, target]) => ({ id, raw: target.replace(/^task:/, "") })),
  );
  lines.push(detailsList(t("apply.blockedList", { count: blocked.length }), blocked, "warn"));
  const toRestore = button("btn btn-ghost", t("apply.openRestore"), () => {
    sheet.close();
    void router.go("restore");
  });
  return h(
    "div",
    "stage",
    h(
      "div",
      "result-head",
      h("div", ok ? "result-icon ok" : "result-icon warn", ic(ok ? "check" : "warn")),
      h("h3", "stage-title", t(ok ? "apply.resultTitle" : "apply.resultTitleErr")),
    ),
    ...lines,
    closeRow(sheet, toRestore, rep.applied > 0 && hasScan() ? compareButton(sheet) : null),
  );
}

const PREPARE_PCT = 15;

/** Linear progress -> apply (with recovery dialogs) -> result summary. */
export async function runApply(sheet: Sheet, sel: Selection[]): Promise<ApplyReport | null> {
  sheet.setDismissable(false);
  const stage = progressStage(t("apply.running"), t("apply.runningSub"));
  sheet.show(stage.node);
  // The restore point and the backup come first and report no steps.
  stage.step.textContent = t("apply.preparing");
  stage.bar.creep(PREPARE_PCT);
  const views = await catalogViews();
  setBusy(true);
  let rep: ApplyReport | null = null;
  let error: string | null = null;
  try {
    rep = await applyWithRecovery(sel, (p) => {
      stage.bar.stop();
      stage.bar.set(PREPARE_PCT + ((100 - PREPARE_PCT) * p.done) / p.total);
      stage.step.textContent = changeName(p.tweak_id, views) ?? "";
    });
  } catch (e) {
    error = errorText(e);
  } finally {
    setBusy(false);
    stage.bar.stop();
  }
  sheet.setDismissable(true);
  if (error !== null) {
    sheet.show(errorStage(sheet, error));
  } else if (rep === null) {
    sheet.close();
  } else {
    if (rep.applied > 0) markScanStale();
    await stage.bar.finish();
    const node = await applyResult(sheet, rep);
    sheet.show(node);
  }
  await afterChange();
  return rep;
}

/** Linear progress -> revert -> result with skipped_newer and failures. */
export async function runRevert(
  sheet: Sheet,
  revert: Revert,
): Promise<RevertReport | null> {
  sheet.setDismissable(false);
  const stage = progressStage(t("revert.running"), t("apply.runningSub"));
  sheet.show(stage.node);
  const views = await catalogViews();
  setBusy(true);
  let rep: RevertReport | null = null;
  let error: string | null = null;
  try {
    rep = await revert((p) => {
      stage.bar.set((100 * p.done) / p.total);
      stage.step.textContent = changeName(p.tweak_id, views) ?? "";
    });
  } catch (e) {
    error = errorText(e);
  } finally {
    setBusy(false);
    stage.bar.stop();
  }
  sheet.setDismissable(true);
  if (rep === null) {
    sheet.show(errorStage(sheet, error ?? ""));
  } else {
    if (rep.reverted > 0) markScanStale();
    await stage.bar.finish();
    const ok = rep.failed.length === 0;
    const skipped = await problems(
      rep.skipped_newer.map((raw) => ({ id: rep?.tweaks[raw], raw })),
    );
    const failed = await problems(
      rep.failed.map(([target, err]) => ({
        id: rep?.tweaks[target],
        why: reason(err),
        raw: `${target}: ${err}`,
      })),
    );
    const nothing = rep.reverted === 0 && ok && rep.skipped_newer.length === 0;
    const node = h(
      "div",
      "stage",
      h(
        "div",
        "result-head",
        h("div", ok ? "result-icon ok" : "result-icon warn", ic(ok ? "check" : "warn")),
        h("h3", "stage-title", t(ok ? "revert.doneTitle" : "revert.doneTitleErr")),
      ),
      h(
        "p",
        "result-summary num",
        nothing ? t("revert.nothing") : t("revert.summary", { reverted: rep.reverted }),
      ),
      isDryRunMode() ? h("p", "result-note dry", t("apply.dryRunNote")) : null,
      detailsList(t("revert.skippedNewer", { count: skipped.length }), skipped, "warn"),
      skipped.length ? h("p", "stage-sub", t("revert.skippedHint")) : null,
      detailsList(t("revert.failed", { count: failed.length }), failed, "err"),
      closeRow(sheet),
    );
    // These lists matter after a revert: show them without an extra click.
    node.querySelectorAll("details").forEach((d) => (d.open = true));
    sheet.show(node);
  }
  await afterChange();
  return rep;
}
