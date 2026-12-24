// Shared screen helpers used by Home, Scan ("Bilgisayarım"), and Restore.
import {
  openFix,
  type CheckResult,
  type FixTarget,
  type ScanProgress,
  type ScanReport,
  type SystemInfo,
  type TweakView,
} from "../api";
import { errorText, runApply } from "../apply";
import { pcView } from "../components/pc";
import { openSheet } from "../components/sheet";
import { toast } from "../components/toast";
import { catalogViews, lockWhileBusy, restorePointStatus } from "../data";
import { button, h, ic, reducedMotion } from "../dom";
import { getLang, t, tx } from "../i18n";
import {
  oneClickTweaks,
  scanFill,
  scoreBand,
  toSelection,
  windowsLabel,
} from "../logic";
import * as router from "../router";

export function capitalize(s: string): string {
  return s ? s.charAt(0).toLocaleUpperCase() + s.slice(1) : s;
}

export function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(getLang() === "tr" ? "tr-TR" : "en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

/** Localised finding sentence for a check result using its measured `values`. */
export function checkFinding(c: CheckResult): string {
  const v = c.values;
  if (c.status === "unmeasured") return t(`scan.step.check.${c.id}`);
  switch (c.id) {
    case "disk_health": {
      const st = String(v.state ?? "healthy");
      const key =
        st === "unhealthy" || st === "warning" || st === "healthy"
          ? st
          : "healthy";
      return t(`scan.check.disk_health.${key}`, v);
    }
    case "gpu_driver": {
      const date = new Date(String(v.date)).toLocaleDateString(getLang() === "tr" ? "tr-TR" : "en-GB", {
        dateStyle: "medium",
      });
      return t(`scan.check.gpu_driver.${c.status === "ok" ? "ok" : "finding"}`, { ...v, date });
    }
    case "power_plan": {
      const plan = String(v.plan ?? "other");
      const key =
        plan === "power_saver" || plan === "balanced" || plan === "high"
          ? plan
          : "other";
      return t(`scan.check.power_plan.${key}`, v);
    }
    case "pending_reboot": {
      const isPending = Number(v.pending ?? 0) === 1 || c.status !== "ok";
      return t(
        isPending
          ? "scan.check.pending_reboot.pending"
          : "scan.check.pending_reboot.ok",
        v,
      );
    }
    default: {
      const variant = c.status === "ok" ? "ok" : "finding";
      return t(`scan.check.${c.id}.${variant}`, v);
    }
  }
}

/** Confirm sheet for one-click recommended tweaks. */
export function confirmOneClick(list: TweakView[], info: SystemInfo): void {
  const sheet = openSheet();
  // Without another browser there would be no way to get online after this.
  const lastBrowser = (v: TweakView) => v.id === "xos_edge_remove" && !info.other_browser;
  const picked = new Set(list.filter((v) => !lastBrowser(v)));
  const removes = (v: TweakView) => v.one_way && v.risk === "caution";
  const oneWay = list.filter(removes);
  const caution = list.filter((v) => !v.one_way && v.risk === "caution");
  const safe = list.filter((v) => v.risk !== "caution");
  const boxes = new Map<TweakView, HTMLInputElement>();
  const start = button("btn btn-primary", "", () => {
    void runApply(
      sheet,
      list.filter((v) => picked.has(v)).map((v) => toSelection(v, info)),
    );
  });
  const quick = button("link", "", () => {
    const only = risky();
    for (const [v, box] of boxes) {
      box.checked = !only || v.risk !== "caution";
      if (box.checked) picked.add(v);
      else picked.delete(v);
    }
    update();
  });
  const risky = () => [...picked].some((v) => v.risk === "caution");
  const update = () => {
    start.replaceChildren(ic("check"), t("apply.startCount", { count: picked.size }));
    start.disabled = !picked.size;
    quick.textContent = t(risky() ? "apply.onlySafe" : "apply.selectAll");
  };
  const row = (v: TweakView) => {
    const box = h("input", "");
    box.type = "checkbox";
    box.checked = picked.has(v);
    box.addEventListener("change", () => {
      if (box.checked) picked.add(v);
      else picked.delete(v);
      update();
    });
    boxes.set(v, box);
    const note = v.risk === "caution" && v.caution_note ? h("small", "", tx(v.caution_note)) : null;
    const only = lastBrowser(v) ? h("small", "oc-stop", t("apply.lastBrowser")) : null;
    return h("li", "", h("label", "oc-row", box, h("span", "oc-title", tx(v.title), only, note)));
  };
  const group = (key: string, rows: TweakView[], open: boolean) => {
    if (!rows.length) return null;
    const details = h(
      "details",
      "oc-details",
      h("summary", "", ic("chevron", "ic chev"), t(key, { count: rows.length })),
      h("ul", "oc-list", ...rows.map(row)),
    );
    details.open = open;
    return details;
  };
  const cancel = button("btn btn-ghost", t("common.cancel"), () => sheet.close());
  // Enter must not remove apps by accident.
  (oneWay.length ? cancel : start).dataset.autofocus = "";
  const risks = oneWay.length + caution.length;
  sheet.show(
    h(
      "div",
      "stage",
      h("h3", "stage-title", t("apply.confirmTitle")),
      h("p", "stage-sub", t("apply.confirmBody")),
      risks ? h("p", "result-note reboot", ic("warn"), h("span", "", t("apply.riskNote"))) : null,
      group("apply.groupOneWay", oneWay, true),
      group("apply.groupCaution", caution, !oneWay.length),
      group("apply.groupSafe", safe, !risks),
      h("div", "stage-actions", risks ? quick : null, cancel, start),
    ),
  );
  update();
}

const unapplied = (views: TweakView[], info: SystemInfo) =>
  oneClickTweaks(views, info).filter((v) => v.state !== "applied");

/** Null when every recommended setting is already on. */
export function recommendedButton(
  views: TweakView[],
  info: SystemInfo,
  cls = "btn btn-ghost",
): HTMLButtonElement | null {
  const count = unapplied(views, info).length;
  if (!count) return null;
  return lockWhileBusy(
    button(cls, t("home.applyRecommended", { count }), async () => {
      const list = unapplied(await catalogViews(), info);
      if (!list.length) {
        toast(t("home.nothing"), "err");
        return;
      }
      confirmOneClick(list, info);
    }),
  );
}

/** The count beside it says the same in words. */
export function meter(on: number, total: number): HTMLElement {
  const fill = h("i", "");
  fill.style.width = `${total ? (100 * on) / total : 0}%`;
  const el = h("span", "on-meter", fill);
  el.setAttribute("aria-hidden", "true");
  return el;
}

export function hardwareMeta(info: SystemInfo): HTMLElement {
  const rp = restorePointStatus();
  const gpuLabel = info.gpu_vendors.length
    ? info.gpu_vendors.map((v) => t(`category.vendor.${v}`)).join(" / ")
    : null;
  const parts: HTMLElement[] = [
    h(
      "span",
      "meta-chip",
      `${windowsLabel(info)} (${t("home.build", { build: info.build })})`,
    ),
    h("span", "meta-chip num", t("home.ram", { gb: info.ram_gb })),
    h(
      "span",
      "meta-chip",
      t(info.is_laptop ? "home.deviceLaptop" : "home.deviceDesktop"),
    ),
  ];
  if (gpuLabel) {
    parts.push(h("span", "meta-chip", gpuLabel));
  }
  parts.push(
    h(
      "span",
      "meta-chip",
      `${t("home.rpLabel")}: `,
      h("b", `rp-${rp}`, t(`home.rp.${rp}`)),
    ),
  );
  return h("div", "meta-row", ...parts);
}

/**
 * The PC with the Health score on its screen. With `from`, water and number
 * start at that older score and move to the new one.
 */
export function healthPc(
  info: SystemInfo,
  health: number | null,
  size = "",
  from: number | null = null,
): HTMLElement {
  const num = h("span", "pc-num num", String(health));
  const pc = pcView(
    info.is_laptop,
    health === null
      ? h("div", "", h("span", "pc-na", t("scan.unmeasured")))
      : h("div", "", num, h("span", "pc-name", t("scan.healthLabel"))),
    size,
  );
  const tone = health === null ? "ember" : scoreBand(health);
  // Without focus nothing is drawn, so the old number would stay on the screen.
  if (health === null || from === null || reducedMotion() || !document.hasFocus()) {
    pc.set(health ?? 0, tone);
    return pc.el;
  }
  const start = performance.now();
  pc.set(() => {
    const k = Math.min(1, Math.max(0, (performance.now() - start - 900) / 2000));
    const value = from + (health - from) * k * k * (3 - 2 * k);
    num.textContent = String(Math.round(value));
    return value;
  }, tone);
  return pc.el;
}

/** Opens the page that solves a finding: one of ours if there is one, else Windows' own. */
export function fixButton(c: CheckResult): HTMLButtonElement | null {
  if (!c.fix) return null;
  const own = c.id === "startup_apps" ? "startup" : c.id === "disk_free" ? "disk" : null;
  return own
    ? button("btn btn-ghost btn-sm", t(`scan.fix.own_${own}`), () => void router.go(own))
    : button("btn btn-ghost btn-sm", [ic("external"), t(`scan.fix.${c.fix}`)], () =>
        openWindows(c.fix!),
      );
}

export function openWindows(target: FixTarget): void {
  openFix(target).catch((e) => toast(errorText(e), "err"));
}

// Shared by the home and scan pages, so changing page does not restart the step.
let stepDone = -1;
let stepAt = 0;

/** The PC filling up steadily while the scan runs. */
export function progressPc(
  info: SystemInfo,
  size = "",
): { el: HTMLElement; update: (p: ScanProgress | null) => void } {
  const text = h("span", "pc-num num");
  const pc = pcView(info.is_laptop, h("div", "", text), size);
  const level = () => {
    const percent = Math.min(99, scanFill(stepDone, (performance.now() - stepAt) / 1000) * 100);
    const label = getLang() === "tr" ? `%${Math.floor(percent)}` : `${Math.floor(percent)}%`;
    if (text.textContent !== label) text.textContent = label;
    return percent;
  };
  return {
    el: pc.el,
    update(p) {
      if (!p || p.done !== stepDone) {
        stepDone = p?.done ?? 0;
        stepAt = performance.now();
      }
      pc.set(level, "ember", true);
    },
  };
}

/** Hardware speed as a tube of liquid. */
export function powerMeter(report: ScanReport, delta: number | null): HTMLElement {
  const { power } = report;
  const fill = h("span", "tube-fill");
  fill.style.width = `${power ?? 0}%`;
  const note = power === null ? null : powerNote(report, delta);
  return h(
    "div",
    "power-meter",
    h("b", "", t("scan.powerLabel")),
    h("span", "power-what", t("scan.powerWhat")),
    h("span", "power-num num", power === null ? t("scan.unmeasured") : `${power} / 100`),
    h("span", "tube", fill),
    note ? h("span", "power-note num", note) : null,
  );
}

/** Repeat scans of an unchanged PC moved the power score by up to 8 points. */
export const POWER_NOISE = 8;

export function scanDeltaText(delta: number | null, noise = 0): string | null {
  if (delta === null) return null;
  if (delta === 0) return t("scan.deltaSame");
  if (Math.abs(delta) <= noise) return t("scan.deltaNear");
  if (delta > 0) return t("scan.deltaUp", { delta });
  return t("scan.deltaDown", { delta });
}

/** Line under the power score: a disturbed test says so instead of reporting a drop. */
function powerNote(
  report: Pick<ScanReport, "busy" | "on_battery">,
  delta: number | null,
): string | null {
  if (report.busy) return t("scan.powerBusy");
  if (report.on_battery) return t("scan.powerBattery");
  return capitalize(scanDeltaText(delta, POWER_NOISE) ?? "") || null;
}

export function scanStaleNotice(): HTMLElement {
  return h("div", "notice warn", ic("warn"), h("span", "", t("scan.staleNotice")));
}

export function scanErrorNotice(raw: string): HTMLElement {
  return h(
    "div",
    "notice err scan-err",
    ic("warn"),
    h(
      "div",
      "scan-err-body",
      h("p", "scan-err-msg", t("scan.errorSimple")),
      h(
        "details",
        "scan-err-details",
        h("summary", "", ic("chevron", "ic chev"), t("scan.errorDetails")),
        h("pre", "scan-err-raw selectable", raw),
      ),
    ),
  );
}
